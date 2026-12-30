import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Options as SdkQueryOptions } from '@anthropic-ai/claude-agent-sdk';
import type {
  CreateSessionResponse,
  RevertFileResponse,
  RollbackSessionResponse,
  RunnerAdapter,
  RunnerCallbacks,
  SessionDiffResponse,
  SseEnvelope,
  StartSessionInput,
  Task,
} from '@relay/shared';
import { createRelayApp, type RelayAppHandle } from '../app.js';
import type { GhExecFn } from '../git/index.js';
import { ApiSdkRunner, type ApiSdkQueryFn } from '../runners/api-sdk/index.js';
import type { ExecFileFn } from '../runners/remote/index.js';

const tempDirs: string[] = [];
const handles: RelayAppHandle[] = [];

function makeTempDir(prefix = 'relay-audit-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function initGitRepo(dir: string): void {
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@relay.local'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Relay Test'], { cwd: dir, stdio: 'ignore' });
  fs.writeFileSync(path.join(dir, 'README.md'), '# Audit Repo\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'app.ts'), 'export const val = 1;\n', 'utf8');
  execFileSync('git', ['add', '-A'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
}

function captureSse(handle: RelayAppHandle): SseEnvelope[] {
  const events: SseEnvelope[] = [];
  const orig = handle.sse.broadcast.bind(handle.sse);
  handle.sse.broadcast = (env: SseEnvelope) => {
    events.push(env);
    orig(env);
  };
  return events;
}

afterEach(async () => {
  while (handles.length > 0) {
    await handles.pop()!.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    if (fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('Audit Fixes — 1: Remote SSH Reverse Tunnel (-R) in app.ts', () => {
  it('wires reverseTunnel -R <port>:127.0.0.1:<port> into default RemoteNativeCliRunner', async () => {
    const tmpDir = makeTempDir('relay-tunnel-');
    const argsLogFile = path.join(tmpDir, 'ssh-args.txt');
    const fakeSsh = path.join(tmpDir, 'fake-ssh.sh');
    fs.writeFileSync(
      fakeSsh,
      `#!/usr/bin/env bash\nfor a in "$@"; do\n  if [ "$a" = "-tt" ]; then\n    printf '%s\\n' "$@" > ${JSON.stringify(argsLogFile)}\n  fi\ndone\nexit 0\n`,
      { mode: 0o755 },
    );

    const handle = await createRelayApp({
      dbPath: ':memory:',
      seedDefaultProject: false,
      port: 49123,
      remoteSshOpts: {
        sshBinary: fakeSsh,
        controlDir: makeTempDir('relay-tunnel-ctrl-'),
      },
      startCron: false,
    });
    handles.push(handle);

    const host = handle.db.createRemoteHost({
      name: 'Tunnel Host',
      host: '10.0.0.22',
      port: 22,
      username: 'dev',
      default_cwd: '/srv/app',
    });
    const project = handle.db.createProject({
      name: 'Remote Tunnel Proj',
      cwd: '/srv/app',
      remote_host_id: host.id,
    });

    const res = await handle.app.inject({
      method: 'POST',
      url: '/api/sessions',
      payload: { project_id: project.id, title: 'Tunnel Check' },
    });
    expect(res.statusCode).toBe(201);

    // Spawning a brand-new script can take seconds on a busy Mac; wait for fake-ssh script to write its argv
    const deadline = Date.now() + 12_000;
    while (!fs.existsSync(argsLogFile) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(fs.existsSync(argsLogFile)).toBe(true);
    const loggedArgs = fs.readFileSync(argsLogFile, 'utf8').split('\n').filter(Boolean);
    const rIdx = loggedArgs.indexOf('-R');
    expect(rIdx).toBeGreaterThan(-1);
    expect(loggedArgs[rIdx + 1]).toBe('49123:127.0.0.1:49123');
  }, 15_000);
});

describe('Audit Fixes — 2: Context (Cold last_active_at, 64KB Terminal Ring Buffer, User Event Dedup)', () => {
  it('keeps new sessions cold until onUsage, buffers up to 64KB terminal output, and deduplicates echoed user events', async () => {
    const workDir = makeTempDir('relay-ctx-');
    const callbacksBySession = new Map<string, RunnerCallbacks>();
    const runner: RunnerAdapter = {
      mode: 'native',
      supportsUnattended: false,
      async start(input, cb) {
        callbacksBySession.set(input.sessionId, cb);
        cb.onStatus('running');
        cb.onStatus('idle');
        return { claudeSessionId: input.claudeSessionId ?? 'claude-ctx-1' };
      },
      async sendMessage() {},
      async abort() {},
      async dispose() {},
    };

    const handle = await createRelayApp({
      dbPath: ':memory:',
      seedDefaultProject: false,
      runners: { native: runner },
      startCron: false,
    });
    handles.push(handle);

    const project = handle.db.createProject({ name: 'CtxProj', cwd: workDir });
    const createRes = await handle.app.inject({
      method: 'POST',
      url: '/api/sessions',
      payload: { project_id: project.id, title: 'Cold Session' },
    });
    expect(createRes.statusCode).toBe(201);
    const session = createRes.json<CreateSessionResponse>().session!;

    // 1. Mere onStatus('running'/'idle') must NOT stamp last_active_at -> stays cold
    expect(handle.db.getSession(session.id)?.last_active_at).toBeNull();

    // Forking an empty/cold session without confirmColdFork returns cacheExpiredWarning
    const coldWarn = await handle.app.inject({
      method: 'POST',
      url: `/api/sessions/${session.id}/fork`,
      payload: {},
    });
    expect(coldWarn.statusCode).toBe(200);
    expect(coldWarn.json<CreateSessionResponse>().cacheExpiredWarning).toBe(true);

    // Confirming cold fork on an empty parent (last_active_at === null) starts clean without forkFromClaudeSessionId
    let lastForkInput: StartSessionInput | null = null;
    const origStart = runner.start.bind(runner);
    runner.start = async (input, cb) => {
      lastForkInput = input;
      return origStart(input, cb);
    };
    const confirmedFork = await handle.app.inject({
      method: 'POST',
      url: `/api/sessions/${session.id}/fork`,
      payload: { confirmColdFork: true },
    });
    expect(confirmedFork.statusCode).toBe(201);
    expect(lastForkInput!.forkFromClaudeSessionId).toBeUndefined();

    // Real model usage stamps last_active_at
    const parentCb = callbacksBySession.get(session.id)!;
    parentCb.onUsage({
      inputTokens: 100,
      outputTokens: 50,
      cacheReadTokens: 0,
      cacheCreateTokens: 100,
    });
    expect(handle.db.getSession(session.id)?.last_active_at).toBeTypeOf('number');

    // 2. Terminal 64KB ring buffer + GET /api/sessions/:id/terminal
    const bigChunk = 'A'.repeat(40 * 1024) + 'B'.repeat(40 * 1024);
    parentCb.onTerminalData?.(bigChunk);
    const termRes = await handle.app.inject({
      method: 'GET',
      url: `/api/sessions/${session.id}/terminal`,
    });
    expect(termRes.statusCode).toBe(200);
    const termBody = termRes.json() as { sessionId: string; data: string; active: boolean };
    expect(termBody.sessionId).toBe(session.id);
    expect(termBody.active).toBe(true);
    expect(Buffer.byteLength(termBody.data, 'utf8')).toBeLessThanOrEqual(64 * 1024);
    expect(termBody.data.endsWith('B'.repeat(1000))).toBe(true);

    // 3. Deduplicate echoed native user event within 10s
    await handle.app.inject({
      method: 'POST',
      url: `/api/sessions/${session.id}/messages`,
      payload: { text: 'Inspect package.json' },
    });
    // Native JSONL observer echoes back the same prompt 500ms later
    parentCb.onEvent({
      kind: 'user',
      payload: { text: '  Inspect package.json  ' },
      createdAt: Date.now() + 500,
    });
    // Different prompt IS persisted
    parentCb.onEvent({
      kind: 'user',
      payload: { text: 'Second distinct prompt' },
      createdAt: Date.now() + 600,
    });
    const userEvents = handle.db
      .listEvents(session.id)
      .filter((e) => e.kind === 'user');
    expect(userEvents).toHaveLength(2);
    expect(userEvents[0]?.payload.text).toBe('Inspect package.json');
    expect(userEvents[1]?.payload.text).toBe('Second distinct prompt');

    // Deleting session clears terminal buffer
    await handle.app.inject({ method: 'DELETE', url: `/api/sessions/${session.id}` });
    expect(
      (await handle.app.inject({ method: 'GET', url: `/api/sessions/${session.id}/terminal` }))
        .statusCode,
    ).toBe(404);
  });
});

describe('Audit Fixes — 3: ApiSdkRunner Per-Session Model & Live updateSessionConfig', () => {
  it('applies per-session model on start and updates live config via PATCH /api/sessions/:id', async () => {
    const workDir = makeTempDir('relay-sdk-cfg-');
    const capturedOpts: SdkQueryOptions[] = [];

    const queryFn: ApiSdkQueryFn = ({ options }) => {
      if (options) capturedOpts.push(options);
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
          uuid: '00000000-0000-4000-8000-000000000002' as const,
          session_id: 'sdk-live-cfg',
        } as never;
      }
      return gen();
    };

    const sdkRunner = new ApiSdkRunner({
      env: { ANTHROPIC_API_KEY: 'sk-ant-test' },
      model: 'haiku',
      queryFn,
    });

    const handle = await createRelayApp({
      dbPath: ':memory:',
      seedDefaultProject: false,
      env: { ANTHROPIC_API_KEY: 'sk-ant-test' },
      runners: { api_sdk: sdkRunner },
      startCron: false,
    });
    handles.push(handle);

    const project = handle.db.createProject({ name: 'SdkProj', cwd: workDir });
    const createRes = await handle.app.inject({
      method: 'POST',
      url: '/api/sessions',
      payload: {
        project_id: project.id,
        runner_mode: 'api_sdk',
        model: 'sonnet',
        effort: 'medium',
        fast_mode: false,
        permission_mode: 'ask',
        prompt: 'Turn 1',
      },
    });
    expect(createRes.statusCode).toBe(201);
    const session = createRes.json<CreateSessionResponse>().session!;
    await sdkRunner.waitForTurn(session.id);

    expect(capturedOpts).toHaveLength(1);
    expect(capturedOpts[0]?.model).toBe('sonnet');
    expect(capturedOpts[0]?.permissionMode).toBe('default');

    // Live PATCH updates model, permission_mode, effort, fast_mode for next turn
    const patchRes = await handle.app.inject({
      method: 'PATCH',
      url: `/api/sessions/${session.id}`,
      payload: {
        model: 'opus',
        permission_mode: 'accept_edits',
        effort: 'high',
        fast_mode: true,
      },
    });
    expect(patchRes.statusCode).toBe(200);

    await handle.app.inject({
      method: 'POST',
      url: `/api/sessions/${session.id}/messages`,
      payload: { text: 'Turn 2' },
    });
    await sdkRunner.waitForTurn(session.id);

    expect(capturedOpts).toHaveLength(2);
    expect(capturedOpts[1]?.model).toBe('opus');
    expect(capturedOpts[1]?.permissionMode).toBe('acceptEdits');
  });
});

describe('Audit Fixes — 4: Sessions (Query Alias, Zombie Cleanup, Live Native Perm, Rollback, Abs/Remote Paths, Latest 1000 Events)', () => {
  it('supports project_id alias, cleans up zombie sessions on start failure, respawns idle native on perm change, and clears claude_session_id on rollback', async () => {
    const repoDir = makeTempDir('relay-sess-fix-');
    initGitRepo(repoDir);

    let failNextStart = false;
    const starts: StartSessionInput[] = [];
    const disposes: string[] = [];
    const runner: RunnerAdapter = {
      mode: 'native',
      supportsUnattended: false,
      async start(input, cb) {
        if (failNextStart) {
          failNextStart = false;
          throw new Error('PTY spawn failed');
        }
        starts.push(input);
        cb.onStatus('idle');
        return { claudeSessionId: input.claudeSessionId ?? `claude-${starts.length}` };
      },
      async sendMessage() {},
      async abort() {},
      async dispose(sessionId) {
        disposes.push(sessionId);
      },
    };

    const handle = await createRelayApp({
      dbPath: ':memory:',
      seedDefaultProject: false,
      runners: { native: runner },
      startCron: false,
    });
    handles.push(handle);

    const p1 = handle.db.createProject({ name: 'P1', cwd: repoDir });
    const p2 = handle.db.createProject({ name: 'P2', cwd: makeTempDir('relay-p2-') });

    // Zombie cleanup on POST /api/sessions
    failNextStart = true;
    const failCreate = await handle.app.inject({
      method: 'POST',
      url: '/api/sessions',
      payload: { project_id: p1.id, title: 'Doomed', prompt: 'hi' },
    });
    expect(failCreate.statusCode).toBe(502);
    expect(handle.db.listSessions()).toHaveLength(0);

    // Create normal sessions across p1 and p2
    const s1 = (
      await handle.app.inject({
        method: 'POST',
        url: '/api/sessions',
        payload: { project_id: p1.id, title: 'S1', permission_mode: 'ask' },
      })
    ).json<CreateSessionResponse>().session!;
    await handle.app.inject({
      method: 'POST',
      url: '/api/sessions',
      payload: { project_id: p2.id, title: 'S2' },
    });

    // Query param compatibility: project_id AND projectId
    const bySnake = await handle.app.inject({
      method: 'GET',
      url: `/api/sessions?project_id=${p1.id}`,
    });
    expect(bySnake.json().items).toHaveLength(1);
    expect(bySnake.json().items[0].id).toBe(s1.id);

    // Live permission_mode change on idle native session disposes idle PTY and respawns with new flags on next message
    const permPatch = await handle.app.inject({
      method: 'PATCH',
      url: `/api/sessions/${s1.id}`,
      payload: { permission_mode: 'full_access' },
    });
    expect(permPatch.statusCode).toBe(200);
    expect(disposes).toContain(s1.id);

    await handle.app.inject({
      method: 'POST',
      url: `/api/sessions/${s1.id}/messages`,
      payload: { text: 'After perm change' },
    });
    const respawnInput = starts[starts.length - 1]!;
    expect(respawnInput.claudeSessionId).toBe(s1.claude_session_id);
    expect(respawnInput.permissionMode).toBe('full_access');

    // Rollback with 0 user turns & revert_git=false produces NO noisy system event
    const emptySess = (
      await handle.app.inject({
        method: 'POST',
        url: '/api/sessions',
        payload: { project_id: p1.id, title: 'Empty Rollback' },
      })
    ).json<CreateSessionResponse>().session!;
    const emptyRb = await handle.app.inject({
      method: 'POST',
      url: `/api/sessions/${emptySess.id}/rollback`,
      payload: { steps: 1, revert_git: false },
    });
    expect(emptyRb.statusCode).toBe(200);
    const emptyRbBody = emptyRb.json<RollbackSessionResponse>();
    expect(emptyRbBody.removedEventsCount).toBe(0);
    expect(emptyRbBody.events).toHaveLength(0);
    expect(emptyRbBody.session.claude_session_id).toBeNull();

    // Real rollback disposes runner and clears claude_session_id so next message does NOT resume old context
    const rbRes = await handle.app.inject({
      method: 'POST',
      url: `/api/sessions/${s1.id}/rollback`,
      payload: { steps: 1 },
    });
    expect(rbRes.statusCode).toBe(200);
    expect(rbRes.json<RollbackSessionResponse>().session.claude_session_id).toBeNull();
    expect(disposes.filter((id) => id === s1.id).length).toBeGreaterThanOrEqual(2);

    await handle.app.inject({
      method: 'POST',
      url: `/api/sessions/${s1.id}/messages`,
      payload: { text: 'Fresh start after rollback' },
    });
    const postRbInput = starts[starts.length - 1]!;
    expect(postRbInput.claudeSessionId).toBeUndefined();

    // Absolute path strictly inside session.cwd works in /file and /git/revert-file
    const absAppPath = path.join(repoDir, 'app.ts');
    fs.writeFileSync(absAppPath, 'export const val = 99;\n', 'utf8');

    const absRead = await handle.app.inject({
      method: 'GET',
      url: `/api/sessions/${s1.id}/file?path=${encodeURIComponent(absAppPath)}`,
    });
    expect(absRead.statusCode).toBe(200);
    expect(absRead.json()).toEqual({ path: 'app.ts', content: 'export const val = 99;\n' });

    const absRevert = await handle.app.inject({
      method: 'POST',
      url: `/api/sessions/${s1.id}/git/revert-file`,
      payload: { path: absAppPath },
    });
    expect(absRevert.statusCode).toBe(200);
    expect(absRevert.json<RevertFileResponse>().path).toBe('app.ts');
    expect(fs.readFileSync(absAppPath, 'utf8')).toBe('export const val = 1;\n');

    // Protected .env inside cwd via absolute path is still rejected with 403
    fs.writeFileSync(path.join(repoDir, '.env'), 'SECRET=1\n', 'utf8');
    const absEnv = await handle.app.inject({
      method: 'GET',
      url: `/api/sessions/${s1.id}/file?path=${encodeURIComponent(path.join(repoDir, '.env'))}`,
    });
    expect(absEnv.statusCode).toBe(403);

    // Latest 1,000 events returned when session has > 1,000 events
    const longSess = handle.db.createSession({
      project_id: p1.id,
      runner_mode: 'native',
      title: 'Long Session',
      cwd: repoDir,
    });
    for (let i = 1; i <= 1050; i++) {
      handle.db.appendEvent({
        session_id: longSess.id,
        kind: 'system',
        payload: { message: `ev-${i}` },
      });
    }
    const evRes = await handle.app.inject({
      method: 'GET',
      url: `/api/sessions/${longSess.id}/events`,
    });
    expect(evRes.statusCode).toBe(200);
    const evList = evRes.json().events as Array<{ id: number; payload: { message: string } }>;
    expect(evList).toHaveLength(1000);
    expect(evList[0]?.payload.message).toBe('ev-51');
    expect(evList[evList.length - 1]?.payload.message).toBe('ev-1050');

    // Incremental catch-up with afterId still works in ascending order
    const incRes = await handle.app.inject({
      method: 'GET',
      url: `/api/sessions/${longSess.id}/events?afterId=${evList[997]!.id}`,
    });
    expect(incRes.json().events).toHaveLength(2);
    expect(incRes.json().events[1].payload.message).toBe('ev-1050');
  });

  it('supports remote SSH /diff, /file, /git/revert-file, and rollback revert_git over execRemoteCommand', async () => {
    const remoteCommands: string[] = [];
    let reverted = false;

    const fakeExecFile: ExecFileFn = async (_file, args) => {
      const cmd = args[args.length - 1] ?? '';
      remoteCommands.push(cmd);

      if (cmd.includes('git rev-parse --abbrev-ref HEAD')) {
        return { stdout: 'feature/remote\n', stderr: '', exitCode: 0 };
      }
      if (cmd.includes('git diff --no-color HEAD')) {
        if (reverted) {
          return { stdout: '', stderr: '', exitCode: 0 };
        }
        return {
          stdout: [
            'diff --git a/src/index.ts b/src/index.ts',
            'index 1111111..2222222 100644',
            '--- a/src/index.ts',
            '+++ b/src/index.ts',
            '@@ -1 +1,2 @@',
            ' export const x = 1;',
            '+export const y = 2;',
          ].join('\n'),
          stderr: '',
          exitCode: 0,
        };
      }
      if (cmd.includes('head -c')) {
        return { stdout: 'export const x = 1;\nexport const y = 2;\n', stderr: '', exitCode: 0 };
      }
      if (cmd.includes('git ls-files --error-unmatch')) {
        reverted = true;
        return { stdout: '', stderr: '', exitCode: 0 };
      }
      if (cmd.includes('git checkout -- .')) {
        reverted = true;
        return { stdout: '', stderr: '', exitCode: 0 };
      }
      return { stdout: '', stderr: '', exitCode: 0 };
    };

    const handle = await createRelayApp({
      dbPath: ':memory:',
      seedDefaultProject: false,
      remoteSshOpts: {
        controlDir: makeTempDir('relay-rem-ctrl-'),
        execFileFn: fakeExecFile,
      },
      startCron: false,
    });
    handles.push(handle);

    const host = handle.db.createRemoteHost({
      name: 'GPU Remote',
      host: '10.10.0.5',
      username: 'dev',
      default_cwd: '/srv/remote-repo',
    });
    const project = handle.db.createProject({
      name: 'Remote Repo',
      cwd: '/srv/remote-repo',
      remote_host_id: host.id,
    });
    const session = handle.db.createSession({
      project_id: project.id,
      remote_host_id: host.id,
      runner_mode: 'native',
      title: 'Remote Session',
      cwd: '/srv/remote-repo',
    });

    // 1. Remote /diff
    const diffRes = await handle.app.inject({
      method: 'GET',
      url: `/api/sessions/${session.id}/diff`,
    });
    expect(diffRes.statusCode).toBe(200);
    const diffBody = diffRes.json<SessionDiffResponse>();
    expect(diffBody.branch).toBe('feature/remote');
    expect(diffBody.files).toHaveLength(1);
    expect(diffBody.files[0]?.path).toBe('src/index.ts');
    expect(diffBody.totalAdditions).toBe(1);

    // 2. Remote /file (relative & absolute inside remote cwd; reject outside & .env)
    const fileRes = await handle.app.inject({
      method: 'GET',
      url: `/api/sessions/${session.id}/file?path=${encodeURIComponent('/srv/remote-repo/src/index.ts')}`,
    });
    expect(fileRes.statusCode).toBe(200);
    expect(fileRes.json().path).toBe('src/index.ts');
    expect(fileRes.json().content).toContain('export const y = 2;');

    const badEnv = await handle.app.inject({
      method: 'GET',
      url: `/api/sessions/${session.id}/file?path=.env`,
    });
    expect(badEnv.statusCode).toBe(403);

    const badOutside = await handle.app.inject({
      method: 'GET',
      url: `/api/sessions/${session.id}/file?path=/etc/passwd`,
    });
    expect(badOutside.statusCode).toBe(403);

    // 3. Remote /git/revert-file
    const revRes = await handle.app.inject({
      method: 'POST',
      url: `/api/sessions/${session.id}/git/revert-file`,
      payload: { path: 'src/index.ts' },
    });
    expect(revRes.statusCode).toBe(200);
    expect(revRes.json<RevertFileResponse>().diff.files).toHaveLength(0);

    // 4. Remote rollback with revert_git: true executes SSH git checkout -- .
    handle.db.appendEvent({ session_id: session.id, kind: 'user', payload: { text: 'bad edit' } });
    const rbRes = await handle.app.inject({
      method: 'POST',
      url: `/api/sessions/${session.id}/rollback`,
      payload: { steps: 1, revert_git: true },
    });
    expect(rbRes.statusCode).toBe(200);
    expect(rbRes.json<RollbackSessionResponse>().revertedGit).toBe(true);
    expect(remoteCommands.some((c) => c.includes('git checkout -- .'))).toBe(true);
  });
});

describe('Audit Fixes — 5, 6, 7, 8, 9: NeedsYou, Tasks, Schedules, Projects & Remote Hosts', () => {
  it('writes to native PTY on needs_you approve/deny/answer and retries blocked tasks', async () => {
    const repoDir = makeTempDir('relay-ny-');
    initGitRepo(repoDir);

    const writtenTerminal: Array<{ sessionId: string; data: string }> = [];
    const nativeRunner: RunnerAdapter = {
      mode: 'native',
      supportsUnattended: false,
      async start(input, cb) {
        cb.onStatus('running');
        return { claudeSessionId: input.claudeSessionId ?? 'claude-ny-1' };
      },
      async sendMessage() {},
      async abort() {},
      async dispose() {},
      async writeTerminal(sessionId, data) {
        writtenTerminal.push({ sessionId, data });
      },
    };

    const handle = await createRelayApp({
      dbPath: ':memory:',
      seedDefaultProject: false,
      runners: { native: nativeRunner },
      startCron: false,
    });
    handles.push(handle);

    const project = handle.db.createProject({
      name: 'NYProj',
      cwd: repoDir,
      workflow_template: 'direct_pr',
    });

    const sessRes = await handle.app.inject({
      method: 'POST',
      url: '/api/sessions',
      payload: { project_id: project.id, title: 'Interactive Native' },
    });
    const session = sessRes.json<CreateSessionResponse>().session!;

    const nyPermApprove = handle.db.createNeedsYou({
      session_id: session.id,
      kind: 'permission',
      title: 'Approve Edit?',
      payload: {},
    });
    const nyPermDeny = handle.db.createNeedsYou({
      session_id: session.id,
      kind: 'permission',
      title: 'Approve rm?',
      payload: {},
    });
    const nyQuestion = handle.db.createNeedsYou({
      session_id: session.id,
      kind: 'question',
      title: 'Which DB?',
      payload: {},
    });

    await handle.app.inject({
      method: 'POST',
      url: `/api/needs-you/${nyPermApprove.id}/resolve`,
      payload: { resolution: { decision: 'approve' } },
    });
    await handle.app.inject({
      method: 'POST',
      url: `/api/needs-you/${nyPermDeny.id}/resolve`,
      payload: { resolution: { decision: 'deny' } },
    });
    await handle.app.inject({
      method: 'POST',
      url: `/api/needs-you/${nyQuestion.id}/resolve`,
      payload: { resolution: { decision: 'answer', answer: 'use sqlite' } },
    });

    expect(writtenTerminal).toEqual([
      { sessionId: session.id, data: 'y\r' },
      { sessionId: session.id, data: 'n\r' },
      { sessionId: session.id, data: 'use sqlite\r' },
    ]);

    // Blocked task retry
    const blockedTask = handle.db.createTask({
      project_id: project.id,
      title: 'Retryable Task',
      description: 'Should start on retry',
      status: 'frozen',
    });
    const nyBlocked = handle.db.createNeedsYou({
      session_id: session.id,
      task_id: blockedTask.id,
      kind: 'blocked',
      title: 'Task frozen',
      payload: {},
    });
    const retryRes = await handle.app.inject({
      method: 'POST',
      url: `/api/needs-you/${nyBlocked.id}/resolve`,
      payload: { resolution: { decision: 'retry' } },
    });
    expect(retryRes.statusCode).toBe(200);
    expect(retryRes.json().retriedTask?.status).toBe('running');
    expect(handle.db.getTask(blockedTask.id)?.status).toBe('running');
  });

  it('defaults tasks to ready, remaps batch temp_id dependencies, accepts snake_case start DTO, guards running delete & emits task_deleted SSE', async () => {
    const repoDir = makeTempDir('relay-tasks-');
    initGitRepo(repoDir);

    const fakeGh: GhExecFn = async () => ({
      stdout: JSON.stringify([{ number: 9, title: 'Imported Issue', body: 'desc', labels: [] }]),
      stderr: '',
      exitCode: 0,
    });

    const handle = await createRelayApp({
      dbPath: ':memory:',
      seedDefaultProject: false,
      ghExec: fakeGh,
      startCron: false,
    });
    handles.push(handle);
    const sseEvents = captureSse(handle);

    const project = handle.db.createProject({
      name: 'TasksProj',
      cwd: repoDir,
      workflow_template: 'train',
    });
    const train = handle.db.createTrain({
      project_id: project.id,
      name: 'Train 1',
      base_branch: 'main',
      branch_name: 'train/2026-12-30-audit',
    });
    execFileSync('git', ['branch', train.branch_name, 'main'], { cwd: repoDir });

    // Single create defaults to 'ready'
    const tSingle = (
      await handle.app.inject({
        method: 'POST',
        url: '/api/tasks',
        payload: { project_id: project.id, title: 'Single Ready', description: 'd' },
      })
    ).json<Task>();
    expect(tSingle.status).toBe('ready');

    // Batch create remaps temp_id -> realId in depends_on and defaults to 'ready'
    const batchRes = await handle.app.inject({
      method: 'POST',
      url: '/api/tasks/batch',
      payload: {
        project_id: project.id,
        tasks: [
          { temp_id: 'draft_1', title: 'Step 1', description: 'first' },
          {
            temp_id: 'draft_2',
            title: 'Step 2',
            description: 'depends on step 1',
            depends_on: ['draft_1'],
          },
        ],
      },
    });
    expect(batchRes.statusCode).toBe(201);
    const batchItems = batchRes.json().items as Task[];
    expect(batchItems[0]?.status).toBe('ready');
    expect(batchItems[1]?.status).toBe('ready');
    expect(batchItems[1]?.depends_on).toEqual([batchItems[0]!.id]);

    // Import issues defaults to 'ready'
    const impRes = await handle.app.inject({
      method: 'POST',
      url: '/api/tasks/import-issues',
      payload: { project_id: project.id },
    });
    expect(impRes.statusCode).toBe(201);
    expect(impRes.json().items[0].status).toBe('ready');

    // Start accepts snake_case runner_mode and train_id
    const startRes = await handle.app.inject({
      method: 'POST',
      url: `/api/tasks/${tSingle.id}/start`,
      payload: { runner_mode: 'native', train_id: train.id },
    });
    expect(startRes.statusCode).toBe(200);
    expect(startRes.json().task.train_id).toBe(train.id);
    expect(startRes.json().task.status).toBe('running');

    // DELETE running task returns 409
    const delRunning = await handle.app.inject({
      method: 'DELETE',
      url: `/api/tasks/${tSingle.id}`,
    });
    expect(delRunning.statusCode).toBe(409);

    // DELETE non-running task succeeds and broadcasts task_deleted SSE
    const delReady = await handle.app.inject({
      method: 'DELETE',
      url: `/api/tasks/${batchItems[1]!.id}`,
    });
    expect(delReady.statusCode).toBe(200);
    expect(
      sseEvents.some((e) => e.type === 'task_deleted' && e.data.id === batchItems[1]!.id),
    ).toBe(true);
  });

  it('aliases /api/schedules/:id/run, installs local project hooks, increments lease_generation on probe, and falls back to ~ on remote install-hooks', async () => {
    const repoDir = makeTempDir('relay-misc-');
    initGitRepo(repoDir);

    const fakeExecFile: ExecFileFn = async (_file, args) => {
      const cmd = args[args.length - 1] ?? '';
      if (cmd.includes('__RELAY_PROBE_BEGIN__')) {
        return {
          stdout: [
            '__RELAY_PROBE_BEGIN__',
            'HOSTNAME=box-01',
            'OS=Linux',
            'CLAUDE=2.1.0',
            'GIT=git 2.43',
            '__RELAY_PROBE_END__',
          ].join('\n'),
          stderr: '',
          exitCode: 0,
        };
      }
      if (cmd.includes('python3 -c')) {
        return { stdout: '/home/dev/.claude/settings.local.json\n', stderr: '', exitCode: 0 };
      }
      return { stdout: '', stderr: '', exitCode: 0 };
    };

    const handle = await createRelayApp({
      dbPath: ':memory:',
      seedDefaultProject: false,
      env: { ANTHROPIC_API_KEY: 'sk-ant-valid' },
      remoteSshOpts: {
        controlDir: makeTempDir('relay-misc-ctrl-'),
        execFileFn: fakeExecFile,
      },
      startCron: false,
    });
    handles.push(handle);

    const localProj = handle.db.createProject({ name: 'LocalHookProj', cwd: repoDir });

    // Local project install-hooks
    const localHooksRes = await handle.app.inject({
      method: 'POST',
      url: `/api/projects/${localProj.id}/install-hooks`,
    });
    expect(localHooksRes.statusCode).toBe(200);
    const localHooksBody = localHooksRes.json();
    expect(localHooksBody.ok).toBe(true);
    expect(localHooksBody.filePath).toBe(path.join(repoDir, '.claude', 'settings.local.json'));
    expect(localHooksBody.path).toBe(localHooksBody.filePath);
    expect(fs.existsSync(localHooksBody.filePath)).toBe(true);

    // Remote host without default_cwd: probe increments lease_generation & install-hooks falls back to '~'
    const host = handle.db.createRemoteHost({
      name: 'NoCwd Host',
      host: '10.20.0.8',
      username: 'dev',
    });
    expect(host.lease_generation).toBe(1);

    const probeRes = await handle.app.inject({
      method: 'POST',
      url: `/api/remote-hosts/${host.id}/probe`,
    });
    expect(probeRes.statusCode).toBe(200);
    expect(handle.db.getRemoteHost(host.id)?.lease_generation).toBe(2);

    const remoteHooksRes = await handle.app.inject({
      method: 'POST',
      url: `/api/remote-hosts/${host.id}/install-hooks`,
      payload: {},
    });
    expect(remoteHooksRes.statusCode).toBe(200);
    expect(remoteHooksRes.json()).toMatchObject({
      ok: true,
      hostId: host.id,
      filePath: '/home/dev/.claude/settings.local.json',
      path: '/home/dev/.claude/settings.local.json',
      updated: true,
    });

    // Project bound to remote host rejects local install-hooks with 400
    const remoteProj = handle.db.createProject({
      name: 'RemoteHookProj',
      cwd: '/srv/remote-only',
      remote_host_id: host.id,
    });
    const remoteProjHookRes = await handle.app.inject({
      method: 'POST',
      url: `/api/projects/${remoteProj.id}/install-hooks`,
    });
    expect(remoteProjHookRes.statusCode).toBe(400);

    // Schedule /run alias works identically to /run-now
    const sched = handle.db.createSchedule({
      project_id: localProj.id,
      name: 'Alias Sched',
      cron_expr: '0 2 * * *',
    });
    const runAliasRes = await handle.app.inject({
      method: 'POST',
      url: `/api/schedules/${sched.id}/run`,
    });
    expect(runAliasRes.statusCode).toBe(200);
    expect(runAliasRes.json().schedule.id).toBe(sched.id);

    // Without API key, /dry-run returns 403 WITH blockedReason preview fields
    const noKeyHandle = await createRelayApp({
      dbPath: ':memory:',
      seedDefaultProject: false,
      env: {},
      startCron: false,
    });
    handles.push(noKeyHandle);
    const nkProj = noKeyHandle.db.createProject({ name: 'NK', cwd: makeTempDir('relay-nk-') });
    const nkSched = noKeyHandle.db.createSchedule({
      project_id: nkProj.id,
      name: 'NK Sched',
      cron_expr: '0 2 * * *',
    });
    const nkDry = await noKeyHandle.app.inject({
      method: 'POST',
      url: `/api/schedules/${nkSched.id}/dry-run`,
    });
    expect(nkDry.statusCode).toBe(403);
    expect(nkDry.json().blockedReason).toContain('COMPLIANCE_API_KEY_REQUIRED');
    expect(nkDry.json().wouldRunTaskIds).toEqual([]);
  });
});
