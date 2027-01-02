import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import type { ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CACHE_TTL_1H_SEC,
  type ClaudeHookPayload,
  type CreateSessionResponse,
  type HealthResponse,
  type InsightsToday,
  type NeedsYouItem,
  type NeedsYouListResponse,
  type RunnerAdapter,
  type Session,
  type SessionDiffResponse,
  type SseEnvelope,
} from '@relay/shared';
import { createRelayApp, type RelayAppHandle } from '../app.js';
import { RelayDatabase } from '../db/database.js';
import { MockRunner } from '../runners/mock.js';
import { hasValidApiSdkCredentials, RunnerRegistry } from '../runners/registry.js';
import { SseHub } from '../sse.js';

const tempDirs: string[] = [];
const activeHandles: RelayAppHandle[] = [];

function makeTempDir(prefix = 'relay-lane1a-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function waitFor<T>(
  check: () => Promise<T | null | undefined | false> | T | null | undefined | false,
  timeoutMs = 3000,
  intervalMs = 20,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await check();
    if (val) return val;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

afterEach(async () => {
  while (activeHandles.length > 0) {
    const h = activeHandles.pop()!;
    await h.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Lane 1A: SQLite WAL, Startup Reconciliation, & Insights', () => {
  it('initializes all tables in WAL mode and supports full CRUD', () => {
    const tmpDir = makeTempDir();
    const dbPath = path.join(tmpDir, 'nested', 'relay.sqlite');
    const db = new RelayDatabase(dbPath);
    try {
      const modeRow = db.db.prepare('PRAGMA journal_mode').get() as { journal_mode: string };
      expect(modeRow.journal_mode.toLowerCase()).toBe('wal');

      const tables = (
        db.db
          .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
          .all() as Array<{ name: string }>
      )
        .map((r) => r.name)
        .sort();
      expect(tables).toEqual([
        'adopted_definitions',
        'agent_limits',
        'artifact_files',
        'artifacts',
        'departure_runs',
        'departures',
        'events',
        'item_log',
        'items',
        'needs_you',
        'outbox',
        'pipeline_plans',
        'pipelines',
        'project_state',
        'projects',
        'pull_requests',
        'remote_hosts',
        'runs',
        'schedules',
        'sessions',
        'tasks',
        'trains',
      ]);

      // Project CRUD
      const project = db.createProject({ name: 'Demo', cwd: tmpDir });
      expect(db.getProject(project.id)?.name).toBe('Demo');
      const updatedProj = db.updateProject(project.id, {
        workflow_template: 'direct_pr',
        config: { dailyBudgetUsd: 20 },
      });
      expect(updatedProj?.workflow_template).toBe('direct_pr');
      expect(updatedProj?.config.dailyBudgetUsd).toBe(20);

      // Train CRUD
      const train = db.createTrain({
        project_id: project.id,
        name: 'Train #1',
        base_branch: 'main',
        branch_name: 'train/2026-12-30-01',
      });
      expect(db.listTrains(project.id)).toHaveLength(1);
      expect(db.updateTrain(train.id, { status: 'pr_open', pr_url: 'https://example/pr/1' })?.status).toBe('pr_open');

      // Session + Event + Artifact + NeedsYou CRUD
      const session = db.createSession({
        project_id: project.id,
        runner_mode: 'native',
        title: 'Test Session',
        cwd: tmpDir,
      });
      const ev = db.appendEvent({
        session_id: session.id,
        kind: 'user',
        payload: { text: 'hello' },
      });
      expect(db.listEvents(session.id)).toHaveLength(1);
      expect(db.listEvents(session.id, { afterId: ev.id })).toHaveLength(0);

      const art = db.createArtifact({
        session_id: session.id,
        kind: 'file_edit',
        path_or_ref: 'src/a.ts',
        summary: 'updated a.ts',
      });
      expect(db.listArtifacts(session.id)[0]?.id).toBe(art.id);

      const ny = db.createNeedsYou({
        session_id: session.id,
        kind: 'question',
        title: 'Confirm?',
        payload: { options: ['A', 'B'] },
      });
      expect(db.countPendingNeedsYou()).toBe(1);
      db.resolveNeedsYou(ny.id, { decision: 'answer', answer: 'A' });
      expect(db.countPendingNeedsYou()).toBe(0);

      // Task & Schedule CRUD
      const task = db.createTask({
        project_id: project.id,
        train_id: train.id,
        title: 'Build feature',
        description: 'Details',
        acceptance: ['tests pass'],
      });
      expect(db.getTask(task.id)?.acceptance).toEqual(['tests pass']);

      const schedule = db.createSchedule({
        project_id: project.id,
        name: 'Nightly',
        cron_expr: '0 2 * * *',
      });
      expect(db.listSchedules(project.id)).toHaveLength(1);
      expect(db.updateSchedule(schedule.id, { enabled: false })?.enabled).toBe(false);
    } finally {
      db.close();
    }
  });

  it('reconciles running sessions and active tasks to interrupted on startup without auto-rerunning', async () => {
    const tmpDir = makeTempDir();
    const dbPath = path.join(tmpDir, 'reconcile.sqlite');

    // Simulate pre-crash state
    const seedDb = new RelayDatabase(dbPath);
    const project = seedDb.createProject({ name: 'P', cwd: tmpDir });
    const runningSession = seedDb.createSession({
      project_id: project.id,
      runner_mode: 'native',
      title: 'Was Running',
      cwd: tmpDir,
      status: 'running',
    });
    const idleSession = seedDb.createSession({
      project_id: project.id,
      runner_mode: 'native',
      title: 'Was Idle',
      cwd: tmpDir,
      status: 'idle',
    });
    const tRun = seedDb.createTask({
      project_id: project.id,
      title: 'Task Running',
      description: 'd',
      status: 'running',
    });
    const tRep = seedDb.createTask({
      project_id: project.id,
      title: 'Task Repairing',
      description: 'd',
      status: 'repairing',
    });
    const tVer = seedDb.createTask({
      project_id: project.id,
      title: 'Task Verifying',
      description: 'd',
      status: 'verifying',
    });
    const tReady = seedDb.createTask({
      project_id: project.id,
      title: 'Task Ready',
      description: 'd',
      status: 'ready',
    });
    seedDb.close();

    // Restart server against same DB
    const handle = await createRelayApp({ dbPath, seedDefaultProject: false });
    activeHandles.push(handle);

    expect(handle.reconcileResult.interruptedSessions.map((s) => s.id)).toEqual([runningSession.id]);
    expect(handle.reconcileResult.interruptedTasks.map((t) => t.id).sort()).toEqual(
      [tRun.id, tRep.id, tVer.id].sort(),
    );

    expect(handle.db.getSession(runningSession.id)?.status).toBe('interrupted');
    expect(handle.db.getSession(idleSession.id)?.status).toBe('idle');
    expect(handle.db.getTask(tRun.id)?.status).toBe('interrupted');
    expect(handle.db.getTask(tRep.id)?.status).toBe('interrupted');
    expect(handle.db.getTask(tVer.id)?.status).toBe('interrupted');
    expect(handle.db.getTask(tReady.id)?.status).toBe('ready');

    // System event logged on interrupted session
    const events = handle.db.listEvents(runningSession.id);
    expect(events.some((e) => e.kind === 'system')).toBe(true);
    // Recovery needs_you items created for interrupted tasks
    const pendingNeedsYou = handle.db.listNeedsYou({ status: 'pending', kind: 'blocked' });
    expect(pendingNeedsYou.length).toBe(3);
  });
});

describe('Lane 1A: Security, Compliance Lock, & Cold-Cache Fork Guard', () => {
  it('enforces Host and Origin security headers and Hook Token authentication', async () => {
    const handle = await createRelayApp({
      dbPath: ':memory:',
      hookToken: 'secret-hook-token-123',
      seedDefaultProject: false,
      env: {},
    });
    activeHandles.push(handle);

    // Allowed host + no origin
    const okRes = await handle.app.inject({
      method: 'GET',
      url: '/api/health',
      headers: { host: '127.0.0.1:48740' },
    });
    expect(okRes.statusCode).toBe(200);
    const health = okRes.json<HealthResponse>();
    expect(health.ok).toBe(true);
    expect(health.runners.find((r) => r.mode === 'api_sdk')?.available).toBe(false);

    // Disallowed Host
    const badHost = await handle.app.inject({
      method: 'GET',
      url: '/api/health',
      headers: { host: 'evil.example.com:48740' },
    });
    expect(badHost.statusCode).toBe(403);

    // Allowed Origin
    const okOrigin = await handle.app.inject({
      method: 'GET',
      url: '/api/health',
      headers: { host: 'localhost:48740', origin: 'http://localhost:5173' },
    });
    expect(okOrigin.statusCode).toBe(200);

    // Disallowed Origin
    const badOrigin = await handle.app.inject({
      method: 'GET',
      url: '/api/health',
      headers: { host: 'localhost:48740', origin: 'https://attacker.evil' },
    });
    expect(badOrigin.statusCode).toBe(403);

    // Hook token mismatch -> 401
    const hookNoToken = await handle.app.inject({
      method: 'POST',
      url: '/api/hooks/claude',
      headers: { host: '127.0.0.1:48740' },
      payload: { hook_event_name: 'Stop', session_id: 'abc' },
    });
    expect(hookNoToken.statusCode).toBe(401);

    const hookBadToken = await handle.app.inject({
      method: 'POST',
      url: '/api/hooks/claude',
      headers: { host: '127.0.0.1:48740', 'x-relay-hook-token': 'wrong' },
      payload: { hook_event_name: 'Stop', session_id: 'abc' },
    });
    expect(hookBadToken.statusCode).toBe(401);

    // Hook non-loopback IP -> 403
    const hookRemote = await handle.app.inject({
      method: 'POST',
      url: '/api/hooks/claude',
      remoteAddress: '10.0.0.99',
      headers: { host: '127.0.0.1:48740', 'x-relay-hook-token': 'secret-hook-token-123' },
      payload: { hook_event_name: 'Stop', session_id: 'abc' },
    });
    expect(hookRemote.statusCode).toBe(403);

    // Hook valid token + loopback -> 200
    const hookValid = await handle.app.inject({
      method: 'POST',
      url: '/api/hooks/claude',
      headers: { host: '127.0.0.1:48740', 'x-relay-hook-token': 'secret-hook-token-123' },
      payload: { hook_event_name: 'Stop', session_id: 'unknown-sid' },
    });
    expect(hookValid.statusCode).toBe(200);
    expect(hookValid.json()).toEqual({ ok: true, matched: false });
  });

  it('enforces Red Line 1 compliance lock on api_sdk and POST /api/schedules', async () => {
    expect(hasValidApiSdkCredentials({})).toBe(false);
    expect(hasValidApiSdkCredentials({ CLAUDE_CODE_OAUTH_TOKEN: 'oauth-should-not-unlock' })).toBe(
      false,
    );
    expect(hasValidApiSdkCredentials({ ANTHROPIC_API_KEY: 'sk-ant-test' })).toBe(true);
    expect(hasValidApiSdkCredentials({ CLAUDE_CODE_USE_BEDROCK: '1' })).toBe(true);
    expect(hasValidApiSdkCredentials({ CLAUDE_CODE_USE_VERTEX: '1' })).toBe(true);

    const tmpDir = makeTempDir();

    // Without API key -> rejected
    const noKeyHandle = await createRelayApp({
      dbPath: ':memory:',
      seedDefaultProject: false,
      env: { CLAUDE_CODE_OAUTH_TOKEN: 'oauth-only' },
    });
    activeHandles.push(noKeyHandle);
    const proj1 = noKeyHandle.db.createProject({ name: 'P1', cwd: tmpDir });

    const schedDenied = await noKeyHandle.app.inject({
      method: 'POST',
      url: '/api/schedules',
      payload: { project_id: proj1.id, name: 'Auto', cron_expr: '0 3 * * *' },
    });
    expect(schedDenied.statusCode).toBe(403);
    expect(schedDenied.json().code).toBe('COMPLIANCE_API_KEY_REQUIRED');

    const apiSessionDenied = await noKeyHandle.app.inject({
      method: 'POST',
      url: '/api/sessions',
      payload: { project_id: proj1.id, runner_mode: 'api_sdk', prompt: 'hi' },
    });
    expect(apiSessionDenied.statusCode).toBe(403);

    // With ANTHROPIC_API_KEY -> schedule creation succeeds
    const withKeyHandle = await createRelayApp({
      dbPath: ':memory:',
      seedDefaultProject: false,
      env: { ANTHROPIC_API_KEY: 'sk-ant-valid' },
    });
    activeHandles.push(withKeyHandle);
    const proj2 = withKeyHandle.db.createProject({ name: 'P2', cwd: tmpDir });

    const schedAllowed = await withKeyHandle.app.inject({
      method: 'POST',
      url: '/api/schedules',
      payload: { project_id: proj2.id, name: 'Auto', cron_expr: '0 3 * * *' },
    });
    expect(schedAllowed.statusCode).toBe(201);
    expect(schedAllowed.json().name).toBe('Auto');
  });

  it('guards cold-cache Forks and derives 0-Token session titles', async () => {
    const tmpDir = makeTempDir();
    const handle = await createRelayApp({
      dbPath: ':memory:',
      seedDefaultProject: false,
      runners: { native: new MockRunner({ stepDelayMs: 5 }) },
    });
    activeHandles.push(handle);

    const project = handle.db.createProject({ name: 'Demo', cwd: tmpDir });

    // Create a parent session whose cache is cold (last_active_at 2 hours ago, TTL 300s)
    const coldParent = handle.db.createSession({
      project_id: project.id,
      runner_mode: 'native',
      claude_session_id: 'claude-cold-1',
      title: 'Cold Parent',
      cwd: tmpDir,
      cache_ttl_sec: 300,
    });
    handle.db.updateSession(coldParent.id, {
      last_active_at: Date.now() - 7200 * 1000,
    });

    // Attempting to fork without confirmColdFork returns warning and does NOT create a session
    const warnRes = await handle.app.inject({
      method: 'POST',
      url: '/api/sessions',
      payload: {
        project_id: project.id,
        parent_session_id: coldParent.id,
        prompt: '继续刚才的改动\n第二行细节',
      },
    });
    expect(warnRes.statusCode).toBe(200);
    const warnBody = warnRes.json<CreateSessionResponse>();
    expect(warnBody.cacheExpiredWarning).toBe(true);
    expect(warnBody.session).toBeUndefined();
    expect(handle.db.listSessions()).toHaveLength(1);

    // Confirming cold fork creates the session with 0-Token derived title
    const okRes = await handle.app.inject({
      method: 'POST',
      url: '/api/sessions',
      payload: {
        project_id: project.id,
        parent_session_id: coldParent.id,
        confirmColdFork: true,
        prompt: '继续刚才的改动\n第二行细节',
      },
    });
    expect(okRes.statusCode).toBe(201);
    const okBody = okRes.json<CreateSessionResponse>();
    expect(okBody.session?.title).toBe('继续刚才的改动');
    expect(okBody.session?.parent_session_id).toBe(coldParent.id);
  });
});

describe('Lane 1A: MockRunner E2E, NeedsYou Wakeup, Hooks, SSE, Diff, & File Traversal', () => {
  it('runs full MockRunner lifecycle with subagent sidechain, artifacts, permission wakeup, and 0-Token insights', async () => {
    const tmpDir = makeTempDir();
    const handle = await createRelayApp({
      dbPath: ':memory:',
      seedDefaultProject: false,
      runners: { native: new MockRunner({ stepDelayMs: 5 }) },
    });
    activeHandles.push(handle);

    const project = handle.db.createProject({ name: 'Workbench', cwd: tmpDir });

    // Create session
    const createRes = await handle.app.inject({
      method: 'POST',
      url: '/api/sessions',
      payload: {
        project_id: project.id,
        title: 'E2E Mock',
      },
    });
    expect(createRes.statusCode).toBe(201);
    const session = createRes.json<CreateSessionResponse>().session as Session;
    expect(session.claude_session_id).toBeTruthy();

    // Send a normal message -> triggers thinking, Agent subagent sidechain, Edit artifact, assistant reply, usage
    const msgRes = await handle.app.inject({
      method: 'POST',
      url: `/api/sessions/${session.id}/messages`,
      payload: { text: '请帮我检查项目结构并更新 demo' },
    });
    expect(msgRes.statusCode).toBe(200);
    fs.writeFileSync(path.join(tmpDir, 'relay-demo.md'), '# Demo deliverable');

    // Wait for assistant reply & idle status
    await waitFor(() => {
      const s = handle.db.getSession(session.id);
      const evs = handle.db.listEvents(session.id);
      return s?.status === 'idle' && evs.some((e) => e.kind === 'assistant');
    });

    const events = handle.db.listEvents(session.id);
    expect(events.some((e) => e.kind === 'thinking')).toBe(true);
    expect(events.some((e) => e.kind === 'tool_use' && e.payload.name === 'Agent')).toBe(true);
    expect(events.some((e) => e.parent_tool_use_id != null)).toBe(true);
    expect(events.some((e) => e.kind === 'assistant')).toBe(true);

    // Artifacts discovered from actual output (code edits stay in diff)
    const artRes = await handle.app.inject({
      method: 'GET',
      url: `/api/sessions/${session.id}/artifacts`,
    });
    expect(artRes.statusCode).toBe(200);
    expect(artRes.json().artifacts.length).toBeGreaterThanOrEqual(1);
    expect(artRes.json().artifacts.map((a: { path_or_ref: string }) => a.path_or_ref)).toEqual(['relay-demo.md']);

    // Session cache TTL upgraded to 1h via ephemeral1hTokens and high hit rate recorded
    const afterNormal = handle.db.getSession(session.id)!;
    expect(afterNormal.cache_ttl_sec).toBe(CACHE_TTL_1H_SEC);
    expect(afterNormal.last_cache_hit_rate).toBeGreaterThan(0.8);

    // Trigger permission flow with "deploy" keyword
    await handle.app.inject({
      method: 'POST',
      url: `/api/sessions/${session.id}/messages`,
      payload: { text: '请帮我 deploy 到测试环境（需要审批）' },
    });

    // Wait for pending needs_you card
    const pendingItem = await waitFor<NeedsYouItem>(() => {
      const items = handle.db.listNeedsYou({ status: 'pending', kind: 'permission' });
      return items[0] ?? null;
    });
    expect(handle.db.getSession(session.id)?.status).toBe('needs_you');

    const listNy = await handle.app.inject({ method: 'GET', url: '/api/needs-you' });
    expect(listNy.json<NeedsYouListResponse>().pendingCount).toBe(1);

    // Resolve the needs_you card -> wakes up suspended MockRunner Promise!
    const resolveRes = await handle.app.inject({
      method: 'POST',
      url: `/api/needs-you/${pendingItem.id}/resolve`,
      payload: { resolution: { decision: 'approve', note: 'Approved in test' } },
    });
    expect(resolveRes.statusCode).toBe(200);
    expect(resolveRes.json().status).toBe('resolved');

    // Wait for second assistant reply after approval
    await waitFor(() => {
      const s = handle.db.getSession(session.id);
      const assistantEvents = handle.db
        .listEvents(session.id)
        .filter((e) => e.kind === 'assistant');
      return s?.status === 'idle' && assistantEvents.length >= 2;
    });

    // Insights today aggregation
    const insightsRes = await handle.app.inject({
      method: 'GET',
      url: `/api/insights/today?projectId=${project.id}`,
    });
    expect(insightsRes.statusCode).toBe(200);
    const insights = insightsRes.json<InsightsToday>();
    expect(insights.breakdown.workbenchDispatchTokens).toBe(0);
    expect(insights.breakdown.mainSessionTokens).toBeGreaterThan(0);
    expect(insights.breakdown.subagentTokens).toBeGreaterThan(0);
    expect(insights.cacheHitRate).toBeGreaterThan(0.8);
    expect(insights.estimatedCostUsd).toBeGreaterThan(0);
  });

  it('handles Claude hooks (default & delegated) and updates session/needs_you state', async () => {
    const tmpDir = makeTempDir();
    const delegatedPayloads: ClaudeHookPayload[] = [];
    const customNative: RunnerAdapter = {
      mode: 'native',
      supportsUnattended: false,
      start: async () => ({ claudeSessionId: 'claude-delegated-1' }),
      sendMessage: async () => {},
      abort: async () => {},
      dispose: async () => {},
      handleHookEvent: (_sid, payload) => {
        delegatedPayloads.push(payload);
      },
    };

    // 1. Default handling (MockRunner does NOT implement handleHookEvent)
    const handle = await createRelayApp({
      dbPath: ':memory:',
      hookToken: 'tok-1',
      seedDefaultProject: false,
    });
    activeHandles.push(handle);
    const proj = handle.db.createProject({ name: 'H', cwd: tmpDir });
    const ses = handle.db.createSession({
      project_id: proj.id,
      runner_mode: 'native',
      claude_session_id: 'claude-hook-abc',
      title: 'Hook Session',
      cwd: tmpDir,
    });

    const subStart = await handle.app.inject({
      method: 'POST',
      url: '/api/hooks/claude',
      headers: { 'x-relay-hook-token': 'tok-1' },
      payload: {
        hook_event_name: 'SubagentStart',
        session_id: 'claude-hook-abc',
        agent_id: 'a1',
        agent_type: 'Explore',
      },
    });
    expect(subStart.statusCode).toBe(200);
    expect(handle.db.getSession(ses.id)?.active_subagents).toBe(1);

    await handle.app.inject({
      method: 'POST',
      url: '/api/hooks/claude',
      headers: { 'x-relay-hook-token': 'tok-1' },
      payload: {
        hook_event_name: 'PermissionRequest',
        session_id: 'claude-hook-abc',
        tool_name: 'Bash',
        message: 'Run npm test',
      },
    });
    expect(handle.db.getSession(ses.id)?.status).toBe('needs_you');
    expect(handle.db.countPendingNeedsYou(ses.id)).toBe(1);

    await handle.app.inject({
      method: 'POST',
      url: '/api/hooks/claude',
      headers: { 'x-relay-hook-token': 'tok-1' },
      payload: { hook_event_name: 'Stop', session_id: 'claude-hook-abc' },
    });
    expect(handle.db.getSession(ses.id)?.status).toBe('idle');
    expect(handle.db.getSession(ses.id)?.active_subagents).toBe(0);

    // 2. Delegated handling when Runner implements handleHookEvent
    const delegatedHandle = await createRelayApp({
      dbPath: ':memory:',
      hookToken: 'tok-2',
      seedDefaultProject: false,
      runners: { native: customNative },
    });
    activeHandles.push(delegatedHandle);
    const proj2 = delegatedHandle.db.createProject({ name: 'H2', cwd: tmpDir });
    delegatedHandle.db.createSession({
      project_id: proj2.id,
      runner_mode: 'native',
      claude_session_id: 'claude-delegated-1',
      title: 'Delegated',
      cwd: tmpDir,
    });

    const delRes = await delegatedHandle.app.inject({
      method: 'POST',
      url: '/api/hooks/claude',
      headers: { 'x-relay-hook-token': 'tok-2' },
      payload: { hook_event_name: 'Notification', session_id: 'claude-delegated-1' },
    });
    expect(delRes.json()).toEqual({ ok: true, matched: true, delegated: true });
    expect(delegatedPayloads).toHaveLength(1);
  });

  it('streams SSE envelopes over /api/stream and protects against slow-client backpressure', async () => {
    const handle = await createRelayApp({
      dbPath: ':memory:',
      seedDefaultProject: false,
      heartbeatMs: 60_000,
    });
    activeHandles.push(handle);

    const address = await handle.app.listen({ host: '127.0.0.1', port: 0 });
    const received: SseEnvelope[] = [];

    await new Promise<void>((resolve, reject) => {
      const req = http.get(`${address}/api/stream`, (res) => {
        expect(res.statusCode).toBe(200);
        expect(res.headers['content-type']).toContain('text/event-stream');

        let buffer = '';
        res.on('data', (chunk: Buffer) => {
          buffer += chunk.toString('utf8');
          const parts = buffer.split('\n\n');
          buffer = parts.pop() ?? '';
          for (const part of parts) {
            const dataLine = part
              .split('\n')
              .find((l) => l.startsWith('data: '));
            if (dataLine) {
              received.push(JSON.parse(dataLine.slice(6)) as SseEnvelope);
            }
          }
          if (received.length === 1) {
            // Received initial heartbeat; now broadcast a custom terminal envelope
            handle.sse.broadcast({
              type: 'terminal',
              data: { sessionId: 'ses_test', data: 'hello-pty', stream: 'pty' },
            });
          } else if (received.length >= 2) {
            req.destroy();
            resolve();
          }
        });
      });
      req.on('error', (err) => {
        if (received.length >= 2) resolve();
        else reject(err);
      });
    });

    expect(received[0]?.type).toBe('heartbeat');
    expect(received[1]).toEqual({
      type: 'terminal',
      data: { sessionId: 'ses_test', data: 'hello-pty', stream: 'pty' },
    });

    // Slow-client backpressure unit check on SseHub
    const hub = new SseHub({ heartbeatMs: 0, maxBufferBytes: 512 * 1024 });
    const fakeRes = Object.assign(new EventEmitter(), {
      writableEnded: false,
      destroyed: false,
      writableLength: 600 * 1024, // > 512 KiB
      writes: [] as string[],
      write(chunk: string) {
        this.writes.push(chunk);
        return true;
      },
      destroy() {
        this.destroyed = true;
      },
      end() {
        this.writableEnded = true;
      },
    });
    hub.attachRawClient(fakeRes as unknown as ServerResponse);
    hub.broadcast({ type: 'heartbeat', data: { ts: 1 } });
    expect(fakeRes.writes).toHaveLength(0);
    expect(hub.droppedFrames).toBe(1);
    hub.closeAll();
  });

  it('prevents path traversal and symlink escapes on /file and degrades /diff gracefully', async () => {
    const tmpDir = makeTempDir();
    const outsideDir = makeTempDir('relay-outside-');
    fs.writeFileSync(path.join(tmpDir, 'hello.txt'), 'safe content', 'utf8');
    const secretFile = path.join(outsideDir, 'secret.txt');
    fs.writeFileSync(secretFile, 'TOP SECRET', 'utf8');
    fs.symlinkSync(secretFile, path.join(tmpDir, 'escape-link.txt'));

    const handle = await createRelayApp({ dbPath: ':memory:', seedDefaultProject: false });
    activeHandles.push(handle);
    const project = handle.db.createProject({ name: 'Files', cwd: tmpDir });
    const session = handle.db.createSession({
      project_id: project.id,
      runner_mode: 'native',
      title: 'File test',
      cwd: tmpDir,
    });

    // Valid relative read
    const okRead = await handle.app.inject({
      method: 'GET',
      url: `/api/sessions/${session.id}/file?path=hello.txt`,
    });
    expect(okRead.statusCode).toBe(200);
    expect(okRead.json()).toEqual({ path: 'hello.txt', content: 'safe content' });

    // Path traversal via ../
    const traversalRes = await handle.app.inject({
      method: 'GET',
      url: `/api/sessions/${session.id}/file?path=../../etc/passwd`,
    });
    expect(traversalRes.statusCode).toBe(403);

    // Absolute path outside cwd
    const absRes = await handle.app.inject({
      method: 'GET',
      url: `/api/sessions/${session.id}/file?path=${encodeURIComponent(secretFile)}`,
    });
    expect(absRes.statusCode).toBe(403);

    // Symlink escape
    const symRes = await handle.app.inject({
      method: 'GET',
      url: `/api/sessions/${session.id}/file?path=escape-link.txt`,
    });
    expect(symRes.statusCode).toBe(403);

    // Non-git directory diff gracefully returns empty list
    const nonGitDiff = await handle.app.inject({
      method: 'GET',
      url: `/api/sessions/${session.id}/diff`,
    });
    expect(nonGitDiff.statusCode).toBe(200);
    expect(nonGitDiff.json<SessionDiffResponse>().files).toEqual([]);

    // Real git repo diff
    execFileSync('git', ['init', '-b', 'main'], { cwd: tmpDir });
    execFileSync('git', ['config', 'user.email', 'test@relay.local'], { cwd: tmpDir });
    execFileSync('git', ['config', 'user.name', 'Saidone Test'], { cwd: tmpDir });
    execFileSync('git', ['add', 'hello.txt'], { cwd: tmpDir });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: tmpDir });
    fs.writeFileSync(path.join(tmpDir, 'hello.txt'), 'safe content\nadded line\n', 'utf8');

    const gitDiffRes = await handle.app.inject({
      method: 'GET',
      url: `/api/sessions/${session.id}/diff`,
    });
    expect(gitDiffRes.statusCode).toBe(200);
    const diffBody = gitDiffRes.json<SessionDiffResponse>();
    expect(diffBody.branch).toBe('main');
    expect(diffBody.files).toHaveLength(1);
    expect(diffBody.files[0]?.path).toBe('hello.txt');
    expect(diffBody.totalAdditions).toBeGreaterThanOrEqual(1);
  });

  it('supports terminal input/resize, abort, and tasks/trains endpoints', async () => {
    const tmpDir = makeTempDir();
    const handle = await createRelayApp({
      dbPath: ':memory:',
      seedDefaultProject: false,
      runners: { native: new MockRunner({ stepDelayMs: 50 }) },
    });
    activeHandles.push(handle);

    const project = handle.db.createProject({ name: 'T', cwd: tmpDir });
    const createRes = await handle.app.inject({
      method: 'POST',
      url: '/api/sessions',
      payload: { project_id: project.id, title: 'Term' },
    });
    const session = createRes.json<CreateSessionResponse>().session!;

    const termIn = await handle.app.inject({
      method: 'POST',
      url: `/api/sessions/${session.id}/terminal/input`,
      payload: { data: 'ls\n' },
    });
    expect(termIn.statusCode).toBe(200);

    const termResize = await handle.app.inject({
      method: 'POST',
      url: `/api/sessions/${session.id}/terminal/resize`,
      payload: { cols: 140, rows: 40 },
    });
    expect(termResize.statusCode).toBe(200);

    const abortRes = await handle.app.inject({
      method: 'POST',
      url: `/api/sessions/${session.id}/abort`,
    });
    expect(abortRes.statusCode).toBe(200);
    expect(abortRes.json().session.status).toBe('idle');

    // Tasks & Trains basic endpoints
    const trainRes = await handle.app.inject({
      method: 'POST',
      url: '/api/trains',
      payload: { project_id: project.id },
    });
    expect(trainRes.statusCode).toBe(201);
    const trainsList = await handle.app.inject({ method: 'GET', url: '/api/trains' });
    expect(trainsList.json().items).toHaveLength(1);

    const taskRes = await handle.app.inject({
      method: 'POST',
      url: '/api/tasks',
      payload: { project_id: project.id, title: 'Task 1', description: 'Desc' },
    });
    expect(taskRes.statusCode).toBe(201);
    const tasksList = await handle.app.inject({ method: 'GET', url: '/api/tasks' });
    expect(tasksList.json().items).toHaveLength(1);

    // RunnerRegistry unit check
    const reg = new RunnerRegistry({});
    expect(reg.getRunnerInfos().every((r) => !r.available)).toBe(true);
  });
});
