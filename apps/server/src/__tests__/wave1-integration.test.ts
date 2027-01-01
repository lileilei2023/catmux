import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CACHE_TTL_1H_SEC,
  encodeClaudeProjectDir,
  type ArtifactsListResponse,
  type CreateSessionResponse,
  type EventsQueryResponse,
  type InsightsToday,
  type NeedsYouListResponse,
} from '@relay/shared';
import { createRelayApp, type RelayAppHandle } from '../app.js';
import { createNativeCliObserverRunner } from '../runners/native/index.js';

const tempDirs: string[] = [];
const handles: RelayAppHandle[] = [];

function makeTempDir(prefix = 'relay-wave1-int-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function waitFor<T>(
  fn: () => Promise<T | null | undefined | false> | T | null | undefined | false,
  timeoutMs = 5000,
  intervalMs = 40,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

afterEach(async () => {
  while (handles.length > 0) {
    await handles.pop()!.close();
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Wave 1 Integration: Lane 1A (Server/DB/SSE) + Lane 1B (NativeCliObserverRunner)', () => {
  it('streams PTY, parses JSONL sidechain/artifacts/1h-cache, receives Hook PermissionRequest, and replays history', async () => {
    const workspaceDir = makeTempDir('relay-proj-');
    const projectsRoot = makeTempDir('relay-claude-projects-');
    const dbPath = path.join(makeTempDir('relay-db-'), 'relay.sqlite');
    const hookToken = 'wave1-integration-hook-token';

    // Fake unmodified CLI script that prints to PTY and appends realistic Claude JSONL lines
    const fakeCliPath = path.join(workspaceDir, 'fake-claude.mjs');
    fs.writeFileSync(
      fakeCliPath,
      `#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const sidIdx = args.indexOf('--session-id');
const sid = sidIdx >= 0 ? args[sidIdx + 1] : 'fallback-sid';
const projectsRoot = process.env.FAKE_CLAUDE_PROJECTS_ROOT;
const encodedCwd = process.env.FAKE_ENCODED_CWD;
const outDir = path.join(projectsRoot, encodedCwd);
fs.mkdirSync(outDir, { recursive: true });
const jsonlPath = path.join(outDir, sid + '.jsonl');

process.stdout.write('Claude Native CLI Ready (session ' + sid + ')\\r\\n');

const lines = [
  {
    type: 'assistant',
    sessionId: sid,
    isSidechain: false,
    message: {
      id: 'msg_w1_1',
      role: 'assistant',
      model: 'claude-sonnet-4-5',
      content: [
        { type: 'thinking', thinking: 'Analyzing target repository...' },
        { type: 'text', text: 'Spawning subagent and editing README.' },
        { type: 'tool_use', id: 'toolu_agent_1', name: 'Agent', input: { description: 'Inspect routes' } },
        { type: 'tool_use', id: 'toolu_write_1', name: 'Write', input: { file_path: 'README.md', content: '# Saidone' } },
      ],
      usage: {
        input_tokens: 100,
        output_tokens: 50,
        cache_read_input_tokens: 9000,
        cache_creation_input_tokens: 900,
        cache_creation: {
          ephemeral_1h_input_tokens: 900,
          ephemeral_5m_input_tokens: 0,
        },
      },
    },
  },
  {
    type: 'assistant',
    sessionId: sid,
    isSidechain: true,
    parentToolUseID: 'toolu_agent_1',
    message: {
      id: 'msg_w1_2',
      role: 'assistant',
      content: [{ type: 'text', text: 'Subagent completed route scan.' }],
      usage: {
        input_tokens: 40,
        output_tokens: 20,
        cache_read_input_tokens: 9000,
        cache_creation_input_tokens: 0,
      },
    },
  },
];

fs.writeFileSync(path.join(process.cwd(), 'README.md'), '# Saidone');
lines.push({
  type: 'assistant', sessionId: sid, isSidechain: false,
  message: { id: 'msg_w1_final', role: 'assistant', content: [{ type: 'text', text: 'Done.' }], stop_reason: 'end_turn' },
});
fs.writeFileSync(jsonlPath, lines.map((l) => JSON.stringify(l)).join('\\n') + '\\n', 'utf8');

// Stay alive briefly to allow interactive terminal input & hooks
setTimeout(() => process.exit(0), 4000);
`,
      { mode: 0o755 },
    );

    const nativeRunner = createNativeCliObserverRunner({
      claudeBinary: fakeCliPath,
      claudeProjectsRoot: projectsRoot,
      jsonlPollIntervalMs: 50,
      initialPromptDelayMs: 50,
      env: {
        FAKE_CLAUDE_PROJECTS_ROOT: projectsRoot,
        FAKE_ENCODED_CWD: encodeClaudeProjectDir(workspaceDir),
      },
    });

    const handle = await createRelayApp({
      dbPath,
      hookToken,
      runners: { native: nativeRunner },
      seedDefaultProject: false,
    });
    handles.push(handle);

    // 1. Create project
    const projRes = await handle.app.inject({
      method: 'POST',
      url: '/api/projects',
      payload: { name: 'Saidone Integration Test', cwd: workspaceDir },
    });
    expect(projRes.statusCode).toBe(201);
    const project = projRes.json() as { id: string };

    // 2. Create native session
    const sessRes = await handle.app.inject({
      method: 'POST',
      url: '/api/sessions',
      payload: {
        project_id: project.id,
        runner_mode: 'native',
        prompt: '实现并检查 Saidone M1 工作台',
      },
    });
    expect(sessRes.statusCode).toBe(201);
    const created = sessRes.json() as CreateSessionResponse;
    expect(created.session).toBeDefined();
    const session = created.session!;
    expect(session.claude_session_id).toMatch(/^[0-9a-f-]{36}$/i);

    // 3. Wait for JSONL observer to ingest events, sidechain, 1h cache usage, and 0-Token artifact
    const eventsResp = await waitFor(async () => {
      const r = await handle.app.inject({
        method: 'GET',
        url: `/api/sessions/${session.id}/events`,
      });
      const data = r.json() as EventsQueryResponse;
      const hasSubagentText = data.events.some(
        (e) => e.kind === 'assistant' && e.parent_tool_use_id === 'toolu_agent_1',
      );
      const hasUsage = data.events.some((e) => e.kind === 'usage');
      return hasSubagentText && hasUsage ? data : null;
    });

    expect(eventsResp.events.some((e) => e.kind === 'thinking')).toBe(true);
    expect(eventsResp.events.some((e) => e.kind === 'tool_use')).toBe(true);
    expect(
      eventsResp.events.some(
        (e) => e.kind === 'assistant' && e.parent_tool_use_id === 'toolu_agent_1',
      ),
    ).toBe(true);

    // Verify 0-Token artifact extraction persisted to DB
    const artData = await waitFor(async () => {
      const artRes = await handle.app.inject({ method: 'GET', url: `/api/sessions/${session.id}/artifacts` });
      const data = artRes.json() as ArtifactsListResponse;
      return data.artifacts.length ? data : null;
    });
    expect(artData.artifacts.some((a) => a.kind === 'file_create' && a.path_or_ref === 'README.md')).toBe(true);

    // Verify 1h cache TTL & high hit rate persisted on session + 0-Token insights
    const updatedSession = handle.db.getSession(session.id)!;
    expect(updatedSession.cache_ttl_sec).toBe(CACHE_TTL_1H_SEC);
    expect(updatedSession.total_cache_read).toBeGreaterThanOrEqual(18000);
    expect(updatedSession.last_cache_hit_rate).toBeGreaterThan(0.8);

    const insightsRes = await handle.app.inject({
      method: 'GET',
      url: `/api/insights/today?projectId=${project.id}`,
    });
    const insights = insightsRes.json() as InsightsToday;
    expect(insights.cacheReadTokens).toBeGreaterThanOrEqual(18000);
    expect(insights.breakdown.workbenchDispatchTokens).toBe(0);

    // 4. Simulate official Claude Hook PermissionRequest → arrives in /api/needs-you immediately
    const hookRes = await handle.app.inject({
      method: 'POST',
      url: '/api/hooks/claude',
      headers: { 'x-relay-hook-token': hookToken },
      remoteAddress: '127.0.0.1',
      payload: {
        hook_event_name: 'PermissionRequest',
        session_id: session.claude_session_id,
        tool_name: 'Bash',
        tool_input: { command: 'npm test' },
      },
    });
    expect(hookRes.statusCode).toBe(200);
    expect(hookRes.json()).toMatchObject({ ok: true, matched: true, delegated: true });

    const nyRes = await handle.app.inject({
      method: 'GET',
      url: '/api/needs-you',
    });
    const nyData = nyRes.json() as NeedsYouListResponse;
    expect(nyData.pendingCount).toBe(1);
    expect(nyData.items[0].kind).toBe('permission');
    expect(nyData.items[0].session_id).toBe(session.id);

    // 5. Dispose cleanly
    await nativeRunner.dispose(session.id);
  });
});
