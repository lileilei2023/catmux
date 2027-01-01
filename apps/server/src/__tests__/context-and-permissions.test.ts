import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Options as SdkQueryOptions } from '@anthropic-ai/claude-agent-sdk';
import { AGENT_MODEL_CATALOG } from '@relay/shared';
import type {
  Artifact,
  CreateSessionResponse,
  PermissionMode,
  RemoteHost,
  RevertFileResponse,
  RollbackSessionResponse,
  RunnerAdapter,
  RunnerCallbacks,
  Session,
  SseEnvelope,
  StartSessionInput,
  Task,
} from '@relay/shared';
import { replied, said, transcriptFile, writeTranscript } from './helpers/transcript.js';
import { createRelayApp, type RelayAppHandle } from '../app.js';
import {
  ApiSdkComplianceError,
  ApiSdkRunner,
  type ApiSdkQueryFn,
} from '../runners/api-sdk/index.js';
import { claudeSettingsArg } from '../runners/claude-settings.js';
import { buildNativeAgentInvocation } from '../runners/native/index.js';
import { buildRemoteAgentCliCommand } from '../runners/remote/index.js';

const tempDirs: string[] = [];
const handles: RelayAppHandle[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function initGitRepo(dir: string): void {
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@relay.local'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Saidone Test'], { cwd: dir, stdio: 'ignore' });
  fs.writeFileSync(path.join(dir, 'README.md'), '# Initial\nline 2\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'app.ts'), 'export const v = 1;\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
}

function makeHost(overrides: Partial<RemoteHost> = {}): RemoteHost {
  const now = Date.now();
  return {
    id: 'host-perm-01',
    name: 'Remote Perm Box',
    host: '10.40.0.12',
    port: 2222,
    username: 'dev',
    identity_file: '/tmp/id_ed25519',
    proxy_jump: null,
    default_cwd: '/srv/workspace/app',
    claude_bin: '/usr/local/bin/claude',
    codex_bin: '/usr/local/bin/codex',
    agy_bin: '/usr/local/bin/agy',
    default_agent: 'claude',
    lease_generation: 1,
    status: 'online',
    last_seen_at: now,
    last_error: null,
    created_at: now,
    updated_at: now,
    ...overrides,
  };
}

interface StubRunnerTracker {
  starts: StartSessionInput[];
  aborts: string[];
  disposes: string[];
  messages: Array<{ sessionId: string; text: string }>;
  runner: RunnerAdapter;
}

function createStubRunner(): StubRunnerTracker {
  const starts: StartSessionInput[] = [];
  const aborts: string[] = [];
  const disposes: string[] = [];
  const messages: Array<{ sessionId: string; text: string }> = [];

  const runner: RunnerAdapter = {
    mode: 'native',
    supportsUnattended: false,
    async start(input, cb) {
      starts.push(input);
      cb.onStatus('running');
      return {
        claudeSessionId:
          input.claudeSessionId ?? `claude-ses-${starts.length}`,
      };
    },
    async sendMessage(sessionId, text) {
      messages.push({ sessionId, text });
    },
    async abort(sessionId) {
      aborts.push(sessionId);
    },
    async dispose(sessionId) {
      disposes.push(sessionId);
    },
  };

  return { starts, aborts, disposes, messages, runner };
}

function captureSseBroadcasts(handle: RelayAppHandle): SseEnvelope[] {
  const captured: SseEnvelope[] = [];
  const orig = handle.sse.broadcast.bind(handle.sse);
  handle.sse.broadcast = (envelope: SseEnvelope) => {
    captured.push(envelope);
    orig(envelope);
  };
  return captured;
}

afterEach(async () => {
  while (handles.length > 0) {
    await handles.pop()!.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

// ============================================================================
// 1. Multi-Agent Permission Mode CLI & SDK Mapping
// ============================================================================

describe('BE-Core — 1: Multi-Agent Permission Mode CLI & ApiSdkRunner Mapping', () => {
  it('maps permissionMode accurately for claude, codex, agy, custom in buildNativeAgentInvocation', () => {
    const modes: PermissionMode[] = ['ask', 'accept_edits', 'auto', 'full_access'];

    // Claude
    const claudeExpected: Record<PermissionMode, string[]> = {
      ask: ['--session-id', 'sid-1', '--permission-mode', 'manual'],
      accept_edits: ['--session-id', 'sid-1', '--permission-mode', 'acceptEdits'],
      auto: ['--session-id', 'sid-1', '--permission-mode', 'auto'],
      full_access: ['--session-id', 'sid-1', '--dangerously-skip-permissions'],
    };
    for (const mode of modes) {
      const inv = buildNativeAgentInvocation(
        { sessionId: 's1', cwd: '/tmp/repo', agentCli: 'claude', permissionMode: mode },
        'sid-1',
      );
      expect(inv.args).toEqual(claudeExpected[mode]);
    }
    // Omitted permissionMode keeps backward-compatible args (no permission flags)
    expect(
      buildNativeAgentInvocation({ sessionId: 's1', cwd: '/tmp/repo', agentCli: 'claude' }, 'sid-1')
        .args,
    ).toEqual(['--session-id', 'sid-1']);

    // Codex
    const codexExpected: Record<PermissionMode, string[]> = {
      ask: ['-a', 'on-request', '-s', 'workspace-write'],
      accept_edits: ['-a', 'never', '-s', 'workspace-write'],
      auto: ['--approve-for-me'],
      full_access: ['--dangerously-bypass-approvals-and-sandbox'],
    };
    for (const mode of modes) {
      const inv = buildNativeAgentInvocation(
        { sessionId: 's2', cwd: '/tmp/repo', agentCli: 'codex', permissionMode: mode },
        '',
      );
      expect(inv.args).toEqual(codexExpected[mode]);
    }
    expect(
      buildNativeAgentInvocation({ sessionId: 's2', cwd: '/tmp/repo', agentCli: 'codex' }, '').args,
    ).toEqual([]);

    // Antigravity (agy)
    const agyExpected: Record<PermissionMode, string[]> = {
      ask: ['--sandbox'],
      accept_edits: ['--mode', 'accept-edits'],
      auto: ['--mode', 'auto'],
      full_access: ['--dangerously-skip-permissions'],
    };
    for (const mode of modes) {
      const inv = buildNativeAgentInvocation(
        { sessionId: 's3', cwd: '/tmp/repo', agentCli: 'agy', permissionMode: mode },
        '',
      );
      expect(inv.args).toEqual(agyExpected[mode]);
    }
    expect(
      buildNativeAgentInvocation({ sessionId: 's3', cwd: '/tmp/repo', agentCli: 'agy' }, '').args,
    ).toEqual([]);

    // Custom emits no extra flags for any permissionMode
    for (const mode of modes) {
      const inv = buildNativeAgentInvocation(
        { sessionId: 's4', cwd: '/tmp/repo', agentCli: 'custom', permissionMode: mode },
        '',
      );
      expect(inv.args).toEqual([]);
    }
  });

  it('maps permissionMode accurately for claude, codex, agy, custom in buildRemoteAgentCliCommand', () => {
    const host = makeHost();

    expect(
      buildRemoteAgentCliCommand(
        host,
        { sessionId: 'r1', cwd: '/srv/app', agentCli: 'claude', permissionMode: 'ask' },
        'cid-1',
      ),
    ).toBe(
      `cd '/srv/app' && exec '/usr/local/bin/claude' --session-id 'cid-1' --permission-mode 'manual'`,
    );
    expect(
      buildRemoteAgentCliCommand(
        host,
        { sessionId: 'r1', cwd: '/srv/app', agentCli: 'claude', permissionMode: 'accept_edits' },
        'cid-1',
      ),
    ).toBe(
      `cd '/srv/app' && exec '/usr/local/bin/claude' --session-id 'cid-1' --permission-mode 'acceptEdits'`,
    );
    expect(
      buildRemoteAgentCliCommand(
        host,
        { sessionId: 'r1', cwd: '/srv/app', agentCli: 'claude', permissionMode: 'auto' },
        'cid-1',
      ),
    ).toBe(
      `cd '/srv/app' && exec '/usr/local/bin/claude' --session-id 'cid-1' --permission-mode 'auto'`,
    );
    expect(
      buildRemoteAgentCliCommand(
        host,
        { sessionId: 'r1', cwd: '/srv/app', agentCli: 'claude', permissionMode: 'full_access' },
        'cid-1',
      ),
    ).toBe(
      `cd '/srv/app' && exec '/usr/local/bin/claude' --session-id 'cid-1' --dangerously-skip-permissions`,
    );

    // Codex
    expect(
      buildRemoteAgentCliCommand(
        host,
        { sessionId: 'r2', cwd: '/srv/app', agentCli: 'codex', permissionMode: 'ask' },
        '',
      ),
    ).toBe(
      `cd '/srv/app' && exec '/usr/local/bin/codex' -a 'on-request' -s 'workspace-write'`,
    );
    expect(
      buildRemoteAgentCliCommand(
        host,
        { sessionId: 'r2', cwd: '/srv/app', agentCli: 'codex', permissionMode: 'accept_edits' },
        '',
      ),
    ).toBe(`cd '/srv/app' && exec '/usr/local/bin/codex' -a 'never' -s 'workspace-write'`);
    expect(
      buildRemoteAgentCliCommand(
        host,
        { sessionId: 'r2', cwd: '/srv/app', agentCli: 'codex', permissionMode: 'auto' },
        '',
      ),
    ).toBe(`cd '/srv/app' && exec '/usr/local/bin/codex' --approve-for-me`);
    expect(
      buildRemoteAgentCliCommand(
        host,
        { sessionId: 'r2', cwd: '/srv/app', agentCli: 'codex', permissionMode: 'full_access' },
        '',
      ),
    ).toBe(
      `cd '/srv/app' && exec '/usr/local/bin/codex' --dangerously-bypass-approvals-and-sandbox`,
    );

    // Antigravity (agy)
    expect(
      buildRemoteAgentCliCommand(
        host,
        { sessionId: 'r3', cwd: '/srv/app', agentCli: 'agy', permissionMode: 'ask' },
        '',
      ),
    ).toBe(`cd '/srv/app' && exec '/usr/local/bin/agy' --sandbox`);
    expect(
      buildRemoteAgentCliCommand(
        host,
        { sessionId: 'r3', cwd: '/srv/app', agentCli: 'agy', permissionMode: 'accept_edits' },
        '',
      ),
    ).toBe(`cd '/srv/app' && exec '/usr/local/bin/agy' --mode 'accept-edits'`);
    expect(
      buildRemoteAgentCliCommand(
        host,
        { sessionId: 'r3', cwd: '/srv/app', agentCli: 'agy', permissionMode: 'auto' },
        '',
      ),
    ).toBe(`cd '/srv/app' && exec '/usr/local/bin/agy' --mode 'auto'`);
    expect(
      buildRemoteAgentCliCommand(
        host,
        { sessionId: 'r3', cwd: '/srv/app', agentCli: 'agy', permissionMode: 'full_access' },
        '',
      ),
    ).toBe(`cd '/srv/app' && exec '/usr/local/bin/agy' --dangerously-skip-permissions`);

    // Custom omits permission flags
    expect(
      buildRemoteAgentCliCommand(
        host,
        { sessionId: 'r4', cwd: '/srv/app', agentCli: 'custom', permissionMode: 'full_access' },
        '',
      ),
    ).toBe(`cd '/srv/app' && exec '/usr/local/bin/claude'`);
  });

  it('enforces ApiSdkRunner permissionMode (ask / accept_edits / auto / full_access) and preserves Red Line 1', async () => {
    const workDir = makeTempDir('relay-sdk-perm-');

    // Red Line 1 still applies even in full_access
    const noKeyRunner = new ApiSdkRunner({ env: {} });
    await expect(
      noKeyRunner.start(
        { sessionId: 'no-key', cwd: workDir, permissionMode: 'full_access' },
        {
          onEvent: () => {},
          onUsage: () => {},
          onNeedsYou: async () => ({ decision: 'approve' }),
          onStatus: () => {},
        },
      ),
    ).rejects.toThrow(ApiSdkComplianceError);

    const runWithMode = async (mode: PermissionMode) => {
      let capturedOptions: SdkQueryOptions | undefined;
      const needsYouCalls: string[] = [];

      const queryFn: ApiSdkQueryFn = ({ options }) => {
        capturedOptions = options;
        async function* gen() {
          yield {
            type: 'result' as const,
            subtype: 'success' as const,
            is_error: false,
            duration_ms: 5,
            duration_api_ms: 5,
            num_turns: 1,
            result: 'ok',
            total_cost_usd: 0,
            usage: { input_tokens: 1, output_tokens: 1 },
            modelUsage: {},
            permission_denials: [],
            uuid: '00000000-0000-4000-8000-000000000001' as const,
            session_id: 'sdk-sess',
          } as never;
        }
        return gen();
      };

      const runner = new ApiSdkRunner({
        env: { ANTHROPIC_API_KEY: 'sk-ant-test-key' },
        queryFn,
      });

      const cb: RunnerCallbacks = {
        onEvent: () => {},
        onUsage: () => {},
        onNeedsYou: async (item) => {
          needsYouCalls.push(item.title);
          return { decision: 'approve' };
        },
        onStatus: () => {},
      };

      await runner.start(
        {
          sessionId: `sdk-${mode}`,
          cwd: workDir,
          permissionMode: mode,
          prompt: 'hi',
        },
        cb,
      );
      await runner.waitForTurn(`sdk-${mode}`);

      return { capturedOptions: capturedOptions!, needsYouCalls, runner };
    };

    const dummySignal = new AbortController().signal;

    // 1. ask -> permissionMode: 'default', asks on Write without target and non-whitelisted Bash
    const askRes = await runWithMode('ask');
    expect(askRes.capturedOptions.permissionMode).toBe('default');
    expect(askRes.capturedOptions.allowDangerouslySkipPermissions).toBeUndefined();
    const askEdit = await askRes.capturedOptions.canUseTool!(
      'Edit',
      {},
      { signal: dummySignal, toolUseID: 'tu-1', requestId: 'req-1' },
    );
    expect(askEdit?.behavior).toBe('allow');
    expect(askRes.needsYouCalls).toHaveLength(1);

    // 2. accept_edits -> permissionMode: 'acceptEdits', auto-allows non-high-risk Edit without onNeedsYou,
    //    still prompts on high-risk .env write and non-whitelisted Bash
    const acceptRes = await runWithMode('accept_edits');
    expect(acceptRes.capturedOptions.permissionMode).toBe('acceptEdits');
    const acceptEdit = await acceptRes.capturedOptions.canUseTool!(
      'Edit',
      {},
      { signal: dummySignal, toolUseID: 'tu-2', requestId: 'req-2' },
    );
    expect(acceptEdit?.behavior).toBe('allow');
    expect(acceptRes.needsYouCalls).toHaveLength(0);

    // High-risk sensitive file write (.env) MUST still trigger onNeedsYou
    await acceptRes.capturedOptions.canUseTool!(
      'Write',
      { file_path: path.join(workDir, '.env') },
      { signal: dummySignal, toolUseID: 'tu-3', requestId: 'req-3' },
    );
    expect(acceptRes.needsYouCalls).toHaveLength(1);

    // Risky Bash still triggers onNeedsYou
    await acceptRes.capturedOptions.canUseTool!(
      'Bash',
      { command: 'rm -rf ./tmp' },
      { signal: dummySignal, toolUseID: 'tu-4', requestId: 'req-4' },
    );
    expect(acceptRes.needsYouCalls).toHaveLength(2);

    // 3. auto -> permissionMode: 'auto', auto-allows safe edits, still prompts on risky Bash
    const autoRes = await runWithMode('auto');
    expect(autoRes.capturedOptions.permissionMode).toBe('auto');
    await autoRes.capturedOptions.canUseTool!(
      'Write',
      {},
      { signal: dummySignal, toolUseID: 'tu-5', requestId: 'req-5' },
    );
    expect(autoRes.needsYouCalls).toHaveLength(0);
    await autoRes.capturedOptions.canUseTool!(
      'Bash',
      { command: 'rm -rf ./tmp' },
      { signal: dummySignal, toolUseID: 'tu-6', requestId: 'req-6' },
    );
    expect(autoRes.needsYouCalls).toHaveLength(1);

    // 4. full_access -> permissionMode: 'bypassPermissions' + allowDangerouslySkipPermissions: true,
    //    immediately allows even risky Bash without onNeedsYou, but still denies when aborted
    const fullRes = await runWithMode('full_access');
    expect(fullRes.capturedOptions.permissionMode).toBe('bypassPermissions');
    expect(fullRes.capturedOptions.allowDangerouslySkipPermissions).toBe(true);
    const fullBash = await fullRes.capturedOptions.canUseTool!(
      'Bash',
      { command: 'rm -rf ./anything' },
      { signal: dummySignal, toolUseID: 'tu-7', requestId: 'req-7' },
    );
    expect(fullBash?.behavior).toBe('allow');
    expect(fullRes.needsYouCalls).toHaveLength(0);

    const abortedCtrl = new AbortController();
    abortedCtrl.abort();
    const abortedRes = await fullRes.capturedOptions.canUseTool!(
      'Bash',
      { command: 'echo hi' },
      { signal: abortedCtrl.signal, toolUseID: 'tu-8', requestId: 'req-8' },
    );
    expect(abortedRes?.behavior).toBe('deny');
  });
});

// ============================================================================
// 2. Session CRUD, Group Rename, Fork, Rollback, Git File Revert & Artifacts
// ============================================================================

describe('BE-Core — 2: Session CRUD, Grouping, Fork, Rollback, Revert File & Artifact CRUD', () => {
  it('supports PATCH /api/sessions/:id, POST /api/sessions/groups/rename, and DELETE /api/sessions/:id cascade', async () => {
    const workDir = makeTempDir('relay-sess-crud-');
    const dbPath = path.join(makeTempDir('relay-sess-crud-db-'), 'relay.sqlite');
    const stub = createStubRunner();

    const handle = await createRelayApp({
      dbPath,
      runners: { native: stub.runner },
      seedDefaultProject: false,
    });
    handles.push(handle);
    const sseEvents = captureSseBroadcasts(handle);

    const projRes = await handle.app.inject({
      method: 'POST',
      url: '/api/projects',
      payload: { name: 'CRUD Project', cwd: workDir },
    });
    const project = projRes.json() as { id: string };

    // Create two sessions with permission_mode, group_name, pinned
    const s1Res = await handle.app.inject({
      method: 'POST',
      url: '/api/sessions',
      payload: {
        project_id: project.id,
        title: 'Session One',
        agent_cli: 'codex',
        permission_mode: 'accept_edits',
        group_name: 'Backend',
        pinned: true,
      },
    });
    expect(s1Res.statusCode).toBe(201);
    const s1 = (s1Res.json() as CreateSessionResponse).session!;
    expect(s1.permission_mode).toBe('accept_edits');
    expect(s1.group_name).toBe('Backend');
    expect(s1.pinned).toBe(true);
    expect(stub.starts[0]?.permissionMode).toBe('accept_edits');

    const s2Res = await handle.app.inject({
      method: 'POST',
      url: '/api/sessions',
      payload: {
        project_id: project.id,
        title: 'Session Two',
        group_name: 'Backend',
      },
    });
    expect(s2Res.statusCode).toBe(201);
    const s2 = (s2Res.json() as CreateSessionResponse).session!;

    // PATCH session: rename, pin, archive, permission_mode, and switch agent_cli -> custom normalizes permission_mode
    const patchRes = await handle.app.inject({
      method: 'PATCH',
      url: `/api/sessions/${s1.id}`,
      payload: {
        title: 'Renamed Session One',
        group_name: 'Backend',
        pinned: false,
        archived: true,
        permission_mode: 'auto',
      },
    });
    expect(patchRes.statusCode).toBe(200);
    const patched = patchRes.json() as Session;
    expect(patched).toMatchObject({
      id: s1.id,
      title: 'Renamed Session One',
      pinned: false,
      archived: true,
      permission_mode: 'auto',
    });

    // Switch agent_cli to 'custom' without explicit permission_mode -> normalizes 'auto' to 'ask'
    const switchAgentRes = await handle.app.inject({
      method: 'PATCH',
      url: `/api/sessions/${s1.id}`,
      payload: { agent_cli: 'custom' },
    });
    expect(switchAgentRes.statusCode).toBe(200);
    expect((switchAgentRes.json() as Session).permission_mode).toBe('ask');

    // Empty title rejected with 400
    const badPatch = await handle.app.inject({
      method: 'PATCH',
      url: `/api/sessions/${s1.id}`,
      payload: { title: '   ' },
    });
    expect(badPatch.statusCode).toBe(400);

    // Rename group across both sessions
    const renameGroupRes = await handle.app.inject({
      method: 'POST',
      url: '/api/sessions/groups/rename',
      payload: {
        project_id: project.id,
        old_group: 'Backend',
        new_group: 'Core API',
      },
    });
    expect(renameGroupRes.statusCode).toBe(200);
    const renameBody = renameGroupRes.json() as { ok: true; items: Session[] };
    expect(renameBody.ok).toBe(true);
    expect(renameBody.items).toHaveLength(2);
    expect(renameBody.items.every((s) => s.group_name === 'Core API')).toBe(true);

    // Ungroup with new_group: null
    const ungroupRes = await handle.app.inject({
      method: 'POST',
      url: '/api/sessions/groups/rename',
      payload: {
        project_id: project.id,
        old_group: 'Core API',
        new_group: null,
      },
    });
    expect(ungroupRes.statusCode).toBe(200);
    expect((ungroupRes.json() as { items: Session[] }).items.every((s) => s.group_name === null)).toBe(
      true,
    );

    // Attach event, artifact, needs_you to s1 then DELETE /api/sessions/:id
    handle.db.appendEvent({ session_id: s1.id, kind: 'user', payload: { text: 'hello' } });
    handle.db.createArtifact({
      session_id: s1.id,
      kind: 'doc',
      path_or_ref: 'README.md',
    });
    handle.db.createNeedsYou({
      session_id: s1.id,
      kind: 'question',
      title: 'Confirm?',
      payload: {},
    });

    const delRes = await handle.app.inject({
      method: 'DELETE',
      url: `/api/sessions/${s1.id}`,
    });
    expect(delRes.statusCode).toBe(200);
    expect(delRes.json()).toEqual({ ok: true, id: s1.id });
    expect(stub.disposes).toContain(s1.id);
    expect(handle.db.getSession(s1.id)).toBeNull();
    expect(handle.db.listEvents(s1.id)).toHaveLength(0);
    expect(handle.db.listArtifacts(s1.id)).toHaveLength(0);
    expect(handle.db.listNeedsYou({ sessionId: s1.id })).toHaveLength(0);
    expect(
      sseEvents.some((e) => e.type === 'session_deleted' && e.data.id === s1.id),
    ).toBe(true);

    // Deleting again returns 404
    const delMissing = await handle.app.inject({
      method: 'DELETE',
      url: `/api/sessions/${s1.id}`,
    });
    expect(delMissing.statusCode).toBe(404);
  });

  it('supports POST /api/sessions/:id/fork with cold-cache warning, confirmColdFork, and from_event_id checkpoint cloning', async () => {
    const workDir = makeTempDir('relay-fork-');
    const dbPath = path.join(makeTempDir('relay-fork-db-'), 'relay.sqlite');
    const stub = createStubRunner();

    const handle = await createRelayApp({
      dbPath,
      runners: { native: stub.runner },
      seedDefaultProject: false,
      claudeProjectsRoot: workDir,
    });
    handles.push(handle);

    const proj = handle.db.createProject({ name: 'Fork Proj', cwd: workDir });
    const createRes = await handle.app.inject({
      method: 'POST',
      url: '/api/sessions',
      payload: {
        project_id: proj.id,
        title: 'Main Thread',
        agent_cli: 'claude',
        model: 'sonnet',
        effort: 'high',
        permission_mode: 'accept_edits',
        group_name: 'Feature A',
      },
    });
    const parent = (createRes.json() as CreateSessionResponse).session!;

    // Add 4 events to parent
    const e1 = handle.db.appendEvent({
      session_id: parent.id,
      kind: 'user',
      payload: { text: 'turn 1' },
    });
    const e2 = handle.db.appendEvent({
      session_id: parent.id,
      kind: 'assistant',
      payload: { text: 'answer 1', messageId: 'msg_1' },
    });
    handle.db.appendEvent({
      session_id: parent.id,
      kind: 'user',
      payload: { text: 'turn 2' },
    });
    handle.db.appendEvent({
      session_id: parent.id,
      kind: 'assistant',
      payload: { text: 'answer 2' },
    });

    writeTranscript(workDir, workDir, parent.claude_session_id!, [
      said(parent.claude_session_id!, 'turn 1'), replied(parent.claude_session_id!, 'answer 1', 'msg_1'),
      said(parent.claude_session_id!, 'turn 2'), replied(parent.claude_session_id!, 'answer 2', 'msg_2'),
    ]);

    // Make parent cold (last_active_at long ago)
    handle.db.updateSession(parent.id, {
      last_active_at: Date.now() - 2 * 3600 * 1000,
    });

    // 1. Cold fork without confirmColdFork returns 200 cacheExpiredWarning
    const warnRes = await handle.app.inject({
      method: 'POST',
      url: `/api/sessions/${parent.id}/fork`,
      payload: {},
    });
    expect(warnRes.statusCode).toBe(200);
    const warnBody = warnRes.json() as CreateSessionResponse;
    expect(warnBody.cacheExpiredWarning).toBe(true);
    expect(warnBody.session).toBeUndefined();

    // 2. Cold fork with confirmColdFork: true + from_event_id checkpoint
    const forkRes = await handle.app.inject({
      method: 'POST',
      url: `/api/sessions/${parent.id}/fork`,
      payload: {
        confirmColdFork: true,
        from_event_id: e2.id,
        title: 'Main Thread Checkpoint',
      },
    });
    expect(forkRes.statusCode).toBe(201);
    const child = (forkRes.json() as CreateSessionResponse).session!;
    expect(child.parent_session_id).toBe(parent.id);
    expect(child.title).toBe('Main Thread Checkpoint');
    expect(child.group_name).toBe('Feature A');
    expect(child.model).toBe('sonnet');
    expect(child.effort).toBe('high');
    expect(child.permission_mode).toBe('accept_edits');

    // The CLI resumes a shortened copy of the parent's transcript
    const forkStartInput = stub.starts[stub.starts.length - 1]!;
    expect(forkStartInput.forkFromClaudeSessionId).toBeUndefined();
    expect(forkStartInput.claudeSessionId).toBe(child.claude_session_id);
    expect(child.claude_session_id).not.toBe(parent.claude_session_id);
    const copy = fs.readFileSync(transcriptFile(workDir, workDir, child.claude_session_id!), 'utf8');
    expect(copy).toContain('answer 1');
    expect(copy).not.toContain('turn 2');
    expect(forkStartInput.permissionMode).toBe('accept_edits');

    // Cloned events: e1, e2 + 1 system fork notice (turn 2 & answer 2 excluded)
    const childEvents = handle.db.listEvents(child.id);
    expect(childEvents).toHaveLength(3);
    expect(childEvents[0]!.kind).toBe('user');
    expect(childEvents[0]!.payload).toEqual(e1.payload);
    expect(childEvents[1]!.kind).toBe('assistant');
    expect(childEvents[1]!.payload).toEqual(e2.payload);
    expect(childEvents[2]!.kind).toBe('system');
    expect(String(childEvents[2]!.payload.message)).toContain('Main Thread');
  });

  it('supports POST /api/sessions/:id/rollback by steps and by to_event_id, and never reverts the main checkout', async () => {
    const repoDir = makeTempDir('relay-rollback-repo-');
    initGitRepo(repoDir);
    const dbPath = path.join(makeTempDir('relay-rollback-db-'), 'relay.sqlite');
    const stub = createStubRunner();

    const handle = await createRelayApp({
      dbPath,
      runners: { native: stub.runner },
      seedDefaultProject: false,
      claudeProjectsRoot: path.dirname(dbPath),
    });
    handles.push(handle);
    const sseEvents = captureSseBroadcasts(handle);

    const proj = handle.db.createProject({ name: 'Rollback Repo', cwd: repoDir });
    const createRes = await handle.app.inject({
      method: 'POST',
      url: '/api/sessions',
      payload: { project_id: proj.id, title: 'Rollback Session' },
    });
    const session = (createRes.json() as CreateSessionResponse).session!;

    const u1 = handle.db.appendEvent({
      session_id: session.id,
      kind: 'user',
      payload: { text: 'first prompt' },
    });
    const a1 = handle.db.appendEvent({
      session_id: session.id,
      kind: 'assistant',
      payload: { text: 'first reply', messageId: 'msg_1' },
    });
    const u2 = handle.db.appendEvent({
      session_id: session.id,
      kind: 'user',
      payload: { text: 'second prompt' },
    });
    handle.db.appendEvent({
      session_id: session.id,
      kind: 'assistant',
      payload: { text: 'second reply' },
    });

    const sid = session.claude_session_id!;
    writeTranscript(path.dirname(dbPath), repoDir, sid, [
      said(sid, 'first prompt'), replied(sid, 'first reply', 'msg_1'), said(sid, 'second prompt'), replied(sid, 'second reply', 'msg_2'),
    ]);

    // Dirty the working tree (modify tracked file + create untracked file)
    fs.writeFileSync(path.join(repoDir, 'app.ts'), 'export const v = 999;\n', 'utf8');
    fs.writeFileSync(path.join(repoDir, 'scratch.tmp'), 'temp\n', 'utf8');

    // 0. The main checkout may hold the user's own work: refused, and nothing changes
    const refused = await handle.app.inject({
      method: 'POST',
      url: `/api/sessions/${session.id}/rollback`,
      payload: { steps: 1, revert_git: true },
    });
    expect(refused.statusCode).toBe(409);
    expect(handle.db.listEvents(session.id)).toHaveLength(4);
    expect(stub.disposes).toEqual([]);

    // 1. Rollback last 1 step
    const rb1Res = await handle.app.inject({
      method: 'POST',
      url: `/api/sessions/${session.id}/rollback`,
      payload: { steps: 1 },
    });
    expect(rb1Res.statusCode).toBe(200);
    const rb1 = rb1Res.json() as RollbackSessionResponse;
    expect(rb1.ok).toBe(true);
    expect(rb1.removedEventsCount).toBe(2); // u2 + a2 removed
    expect(rb1.restoredPrompt).toBe('second prompt');
    expect(rb1.revertedGit).toBe(false);
    expect(rb1.session.status).toBe('idle');
    expect(rb1.session.claude_session_id).not.toBeNull();
    expect(stub.disposes).toContain(session.id);

    // The user's files are all still there
    expect(fs.readFileSync(path.join(repoDir, 'app.ts'), 'utf8')).toBe('export const v = 999;\n');
    expect(fs.existsSync(path.join(repoDir, 'scratch.tmp'))).toBe(true);

    // Remaining events: u1, a1, + system rollback summary
    expect(rb1.events).toHaveLength(3);
    expect(rb1.events[0]!.id).toBe(u1.id);
    expect(rb1.events[1]!.id).toBe(a1.id);
    expect(rb1.events[2]!.kind).toBe('system');
    expect(
      sseEvents.some(
        (e) => e.type === 'events_replaced' && e.data.sessionId === session.id,
      ),
    ).toBe(true);

    // 2. Rollback by to_event_id pointing at non-user event (keeps a1, removes rollback sys event)
    const rb2Res = await handle.app.inject({
      method: 'POST',
      url: `/api/sessions/${session.id}/rollback`,
      payload: { to_event_id: a1.id },
    });
    expect(rb2Res.statusCode).toBe(200);
    const rb2 = rb2Res.json() as RollbackSessionResponse;
    expect(rb2.removedEventsCount).toBe(1);
    expect(rb2.restoredPrompt).toBeNull();
    expect(rb2.events.map((e) => e.kind)).toEqual(['user', 'assistant', 'system']);

    // 3. Rollback by to_event_id pointing at user event u1 (removes u1..end and returns restoredPrompt)
    const rb3Res = await handle.app.inject({
      method: 'POST',
      url: `/api/sessions/${session.id}/rollback`,
      payload: { to_event_id: u1.id },
    });
    expect(rb3Res.statusCode).toBe(200);
    const rb3 = rb3Res.json() as RollbackSessionResponse;
    expect(rb3.removedEventsCount).toBe(3);
    expect(rb3.restoredPrompt).toBe('first prompt');
    expect(rb3.events).toHaveLength(1);
    expect(rb3.events[0]!.kind).toBe('system');
    expect(u2.id).toBeGreaterThan(a1.id);
  });

  it('supports POST /api/sessions/:id/git/revert-file for tracked & untracked files and rejects path traversal with 403', async () => {
    const repoDir = makeTempDir('relay-revert-file-');
    const outsideDir = makeTempDir('relay-outside-');
    initGitRepo(repoDir);
    const dbPath = path.join(makeTempDir('relay-revert-file-db-'), 'relay.sqlite');
    const stub = createStubRunner();

    const handle = await createRelayApp({
      dbPath,
      runners: { native: stub.runner },
      seedDefaultProject: false,
    });
    handles.push(handle);

    const proj = handle.db.createProject({ name: 'Revert Proj', cwd: repoDir });
    const session = handle.db.createSession({
      project_id: proj.id,
      runner_mode: 'native',
      title: 'Git Session',
      cwd: repoDir,
    });

    // Modify tracked file and add untracked file
    fs.writeFileSync(path.join(repoDir, 'app.ts'), 'export const v = 42;\n', 'utf8');
    fs.writeFileSync(path.join(repoDir, 'new-file.txt'), 'hello world\n', 'utf8');

    // Create escaping symlink pointing outside repo
    const outsideFile = path.join(outsideDir, 'secret.txt');
    fs.writeFileSync(outsideFile, 'top-secret\n', 'utf8');
    fs.symlinkSync(outsideFile, path.join(repoDir, 'escape-link.txt'));

    // Security rejections -> 403
    for (const badPath of [
      '../outside.txt',
      'a/../../etc/passwd',
      '/etc/passwd',
      '.git/config',
      'escape-link.txt',
    ]) {
      const badRes = await handle.app.inject({
        method: 'POST',
        url: `/api/sessions/${session.id}/git/revert-file`,
        payload: { path: badPath },
      });
      expect(badRes.statusCode, `expected 403 for ${badPath}`).toBe(403);
    }
    expect(fs.existsSync(outsideFile)).toBe(true);

    // 1. Revert tracked modified file
    const trackedRes = await handle.app.inject({
      method: 'POST',
      url: `/api/sessions/${session.id}/git/revert-file`,
      payload: { path: 'app.ts' },
    });
    expect(trackedRes.statusCode).toBe(200);
    const trackedBody = trackedRes.json() as RevertFileResponse;
    expect(trackedBody.ok).toBe(true);
    expect(trackedBody.path).toBe('app.ts');
    expect(fs.readFileSync(path.join(repoDir, 'app.ts'), 'utf8')).toBe('export const v = 1;\n');
    expect(trackedBody.diff.files.some((f) => f.path === 'app.ts')).toBe(false);
    expect(trackedBody.diff.files.some((f) => f.path === 'new-file.txt')).toBe(true);

    // 2. Revert untracked file (removes it)
    const untrackedRes = await handle.app.inject({
      method: 'POST',
      url: `/api/sessions/${session.id}/git/revert-file`,
      payload: { path: 'new-file.txt' },
    });
    expect(untrackedRes.statusCode).toBe(200);
    const untrackedBody = untrackedRes.json() as RevertFileResponse;
    expect(untrackedBody.ok).toBe(true);
    expect(fs.existsSync(path.join(repoDir, 'new-file.txt'))).toBe(false);
    expect(untrackedBody.diff.files.some((f) => f.path === 'new-file.txt')).toBe(false);
  });

  it('supports Artifact CRUD (POST /api/sessions/:id/artifacts, PATCH /api/artifacts/:id, DELETE /api/artifacts/:id)', async () => {
    const workDir = makeTempDir('relay-art-');
    const dbPath = path.join(makeTempDir('relay-art-db-'), 'relay.sqlite');
    const stub = createStubRunner();

    const handle = await createRelayApp({
      dbPath,
      runners: { native: stub.runner },
      seedDefaultProject: false,
    });
    handles.push(handle);
    const sseEvents = captureSseBroadcasts(handle);

    const proj = handle.db.createProject({ name: 'Art Proj', cwd: workDir });
    const session = handle.db.createSession({
      project_id: proj.id,
      runner_mode: 'native',
      title: 'Art Session',
      cwd: workDir,
    });

    // POST create
    const createRes = await handle.app.inject({
      method: 'POST',
      url: `/api/sessions/${session.id}/artifacts`,
      payload: {
        kind: 'plan',
        path_or_ref: 'docs/plan.md',
        summary: 'Initial architecture plan',
        meta: { version: 1 },
      },
    });
    expect(createRes.statusCode).toBe(201);
    const created = createRes.json() as Artifact;
    expect(created).toMatchObject({
      session_id: session.id,
      kind: 'plan',
      path_or_ref: 'docs/plan.md',
      summary: 'Initial architecture plan',
      meta: { version: 1 },
    });
    expect(
      sseEvents.some((e) => e.type === 'artifact' && e.data.id === created.id),
    ).toBe(true);

    // PATCH update
    const patchRes = await handle.app.inject({
      method: 'PATCH',
      url: `/api/artifacts/${created.id}`,
      payload: {
        summary: 'Revised architecture plan',
        meta: { version: 2, reviewed: true },
      },
    });
    expect(patchRes.statusCode).toBe(200);
    const patched = patchRes.json() as Artifact;
    expect(patched.summary).toBe('Revised architecture plan');
    expect(patched.meta).toEqual({ version: 2, reviewed: true });

    // Invalid numeric id -> 400; missing id -> 404
    expect(
      (await handle.app.inject({ method: 'PATCH', url: '/api/artifacts/not-a-num', payload: {} }))
        .statusCode,
    ).toBe(400);
    expect(
      (await handle.app.inject({ method: 'PATCH', url: '/api/artifacts/999999', payload: {} }))
        .statusCode,
    ).toBe(404);

    // DELETE
    const delRes = await handle.app.inject({
      method: 'DELETE',
      url: `/api/artifacts/${created.id}`,
    });
    expect(delRes.statusCode).toBe(200);
    expect(delRes.json()).toEqual({ ok: true, id: created.id });
    expect(handle.db.getArtifact(created.id)).toBeNull();
    expect(
      sseEvents.some(
        (e) =>
          e.type === 'artifact_deleted' &&
          e.data.id === created.id &&
          e.data.sessionId === session.id,
      ),
    ).toBe(true);

    // Second delete -> 404
    expect(
      (await handle.app.inject({ method: 'DELETE', url: `/api/artifacts/${created.id}` }))
        .statusCode,
    ).toBe(404);
  });
});

// ============================================================================
// 3. Project & Task Delete Routes
// ============================================================================

describe('BE-Core — 3: DELETE /api/projects/:id and DELETE /api/tasks/:id', () => {
  it('deletes a project with cascade cleanup, disposes active sessions, and deletes tasks', async () => {
    const workDir = makeTempDir('relay-del-proj-');
    const dbPath = path.join(makeTempDir('relay-del-proj-db-'), 'relay.sqlite');
    const stub = createStubRunner();

    const handle = await createRelayApp({
      dbPath,
      runners: { native: stub.runner },
      seedDefaultProject: false,
    });
    handles.push(handle);
    const sseEvents = captureSseBroadcasts(handle);

    const projRes = await handle.app.inject({
      method: 'POST',
      url: '/api/projects',
      payload: { name: 'Disposable Project', cwd: workDir },
    });
    const project = projRes.json() as { id: string };

    // Create task and delete it via DELETE /api/tasks/:id
    const taskRes = await handle.app.inject({
      method: 'POST',
      url: '/api/tasks',
      payload: {
        project_id: project.id,
        title: 'Task to delete',
        description: 'Temp task',
      },
    });
    expect(taskRes.statusCode).toBe(201);
    const task = taskRes.json() as Task;

    const delTaskRes = await handle.app.inject({
      method: 'DELETE',
      url: `/api/tasks/${task.id}`,
    });
    expect(delTaskRes.statusCode).toBe(200);
    expect(delTaskRes.json()).toEqual({ ok: true, id: task.id });
    expect(handle.db.getTask(task.id)).toBeNull();

    // Deleting missing task returns 404
    const delTaskAgain = await handle.app.inject({
      method: 'DELETE',
      url: `/api/tasks/${task.id}`,
    });
    expect(delTaskAgain.statusCode).toBe(404);

    // Start an active session and add another task under project, then DELETE /api/projects/:id
    const sessRes = await handle.app.inject({
      method: 'POST',
      url: '/api/sessions',
      payload: { project_id: project.id, title: 'Active Proj Session' },
    });
    const sess = (sessRes.json() as CreateSessionResponse).session!;

    const task2 = handle.db.createTask({
      project_id: project.id,
      title: 'Cascaded Task',
      description: 'Will be removed with project',
    });

    const delProjRes = await handle.app.inject({
      method: 'DELETE',
      url: `/api/projects/${project.id}`,
    });
    expect(delProjRes.statusCode).toBe(200);
    expect(delProjRes.json()).toEqual({
      ok: true,
      id: project.id,
      deletedSessionIds: [sess.id],
    });

    expect(stub.disposes).toContain(sess.id);
    expect(handle.db.getProject(project.id)).toBeNull();
    expect(handle.db.getSession(sess.id)).toBeNull();
    expect(handle.db.getTask(task2.id)).toBeNull();
    expect(
      sseEvents.some((e) => e.type === 'session_deleted' && e.data.id === sess.id),
    ).toBe(true);

    // Deleting missing project returns 404
    const delProjAgain = await handle.app.inject({
      method: 'DELETE',
      url: `/api/projects/${project.id}`,
    });
    expect(delProjAgain.statusCode).toBe(404);
  });
});

// ============================================================================
// 4. Models
// ============================================================================

describe('BE-Core — 4: Models', () => {
  it('starts a model from "more models" under its full id, and keeps the usual ones first', () => {
    const claude = AGENT_MODEL_CATALOG.filter((m) => m.agent === 'claude');
    expect(claude.filter((m) => !m.more).map((m) => m.id)).toEqual(['opus', 'fable', 'sonnet', 'haiku']);
    const picked = claude.find((m) => m.label === 'Opus 5.5')!;
    expect(picked.more).toBe(true);
    const { args } = buildNativeAgentInvocation(
      { sessionId: 's', cwd: '/w', agentCli: 'claude', model: picked.id }, 'new-id',
    );
    expect(args).toEqual(['--session-id', 'new-id', '--model', 'claude-opus-5-5']);

    const names = AGENT_MODEL_CATALOG.flatMap((m) => [m.id, ...(m.fullId ? [m.fullId] : [])]);
    expect(new Set(names).size).toBe(names.length);
    // A usual model after one of the others could take over as the default of its agent.
    for (const m of AGENT_MODEL_CATALOG) {
      expect(AGENT_MODEL_CATALOG.find((x) => x.agent === m.agent)!.more).toBeUndefined();
    }
  });

  async function openChat() {
    const stub = createStubRunner();
    const handle = await createRelayApp({
      dbPath: path.join(makeTempDir('relay-switch-db-'), 'relay.sqlite'),
      runners: { native: stub.runner },
      seedDefaultProject: false,
    });
    handles.push(handle);
    const project = handle.db.createProject({ name: 'Switch', cwd: makeTempDir('relay-switch-') });
    const res = await handle.app.inject({
      method: 'POST',
      url: '/api/sessions',
      payload: { project_id: project.id, agent_cli: 'claude', model: 'opus', effort: 'high', prompt: 'first' },
    });
    const { id, claude_session_id: claudeId } = (res.json() as CreateSessionResponse).session!;
    expect(claudeId).toBeTruthy();
    const call = (method: 'PATCH' | 'POST', payload: Record<string, unknown>) =>
      handle.app.inject({ method, url: `/api/sessions/${id}${method === 'POST' ? '/messages' : ''}`, payload });
    return {
      stub, id, claudeId: claudeId!, call,
      setStatus: (status: Session['status']) => handle.db.updateSession(id, { status }),
      chats: () => handle.db.listSessions({ projectId: project.id }),
    };
  }

  it('goes on in the same conversation with a model picked while the chat is idle', async () => {
    const { stub, id, claudeId, call, setStatus, chats } = await openChat();
    setStatus('idle');

    const patched = await call('PATCH', { model: 'claude-opus-5-5', effort: 'low', fast_mode: true });
    expect(patched.statusCode).toBe(200);
    expect(patched.json()).toMatchObject({ id, model: 'claude-opus-5-5', effort: 'low', fast_mode: true });
    expect(stub.disposes).toEqual([id]);
    expect(stub.starts).toHaveLength(1);

    expect((await call('POST', { text: 'second' })).statusCode).toBe(200);
    expect(stub.starts).toHaveLength(2);
    const next = stub.starts[1]!;
    expect(next).toMatchObject({
      sessionId: id, claudeSessionId: claudeId, model: 'claude-opus-5-5', effort: 'low', fastMode: true,
    });
    expect(buildNativeAgentInvocation(next, 'unused').args.slice(0, 6)).toEqual(
      ['--resume', claudeId, '--model', 'claude-opus-5-5', '--effort', 'low'],
    );
    expect(stub.messages).toEqual([{ sessionId: id, text: 'second' }]);
    expect(chats()).toHaveLength(1);
  });

  it('leaves the running turn alone and uses the last of several choices for the next one', async () => {
    const { stub, id, claudeId, call, setStatus } = await openChat();
    setStatus('running');
    await call('PATCH', { model: 'claude-opus-5-5' });
    await call('PATCH', { model: 'sonnet' });
    expect(stub.disposes).toEqual([]);
    expect(stub.aborts).toEqual([]);

    // Said into the running turn: it still goes to the CLI that is working.
    await call('POST', { text: 'also this' });
    expect(stub.starts).toHaveLength(1);
    expect(stub.disposes).toEqual([]);

    setStatus('idle');
    await call('POST', { text: 'next turn' });
    expect(stub.disposes).toEqual([id]);
    expect(stub.starts).toHaveLength(2);
    expect(stub.starts[1]).toMatchObject({ claudeSessionId: claudeId, model: 'sonnet', effort: 'high' });
    expect(stub.messages.map((m) => m.text)).toEqual(['also this', 'next turn']);
  });

  it('does not cut off a turn that waits for an answer', async () => {
    const { stub, id, claudeId, call, setStatus } = await openChat();
    setStatus('needs_you');
    expect((await call('PATCH', { model: 'sonnet' })).statusCode).toBe(200);
    expect(stub.disposes).toEqual([]);
    setStatus('idle');
    await call('POST', { text: 'next turn' });
    expect(stub.disposes).toEqual([id]);
    expect(stub.starts[1]).toMatchObject({ claudeSessionId: claudeId, model: 'sonnet' });
  });

  it('passes fast mode to Claude at start, on or off', () => {
    expect(JSON.parse(claudeSettingsArg({ fastMode: true })!)).toEqual({ fastMode: true });
    expect(JSON.parse(claudeSettingsArg({ fastMode: false, statusLine: true })!)).toMatchObject({ fastMode: false, statusLine: {} });
    expect(claudeSettingsArg({})).toBeNull();
  });

  it('changes nothing when a choice is refused', async () => {
    const { stub, id, call, setStatus, chats } = await openChat();
    setStatus('idle');
    expect((await call('PATCH', { model: 'sonnet', effort: 'enormous' })).statusCode).toBe(400);
    expect(chats().find((s) => s.id === id)).toMatchObject({ model: 'opus', effort: 'high' });
    expect(stub.disposes).toEqual([]);
  });
});
