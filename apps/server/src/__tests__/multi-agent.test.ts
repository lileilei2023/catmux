import { loginCommand } from '../runners/remote/ssh-control.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  CreateSessionResponse,
  RemoteHost,
  RunnerAdapter,
  RunnerCallbacks,
  SessionStatus,
  StartSessionInput,
} from '@relay/shared';
import { createRelayApp, type RelayAppHandle } from '../app.js';
import {
  buildNativeAgentInvocation,
  createNativeCliObserverRunner,
} from '../runners/native/index.js';
import {
  type ExecFileFn,
  buildRemoteAgentCliCommand,
  createRemoteNativeCliRunner,
  probeRemoteHost,
  shellQuote,
} from '../runners/remote/index.js';

const tempDirs: string[] = [];
const handles: RelayAppHandle[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeHost(overrides: Partial<RemoteHost> = {}): RemoteHost {
  const now = Date.now();
  return {
    id: 'host-multi-01',
    name: 'Remote Multi-CLI Box',
    host: '10.20.0.15',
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

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 5000,
  intervalMs = 25,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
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

describe('BE-MultiAgent — 1: buildNativeAgentInvocation (claude / codex / agy / custom)', () => {
  it('builds claude invocations for new, resume, fork with model and effort without system-prompt', () => {
    const fresh = buildNativeAgentInvocation(
      {
        sessionId: 's-claude-new',
        cwd: '/tmp/repo',
        agentCli: 'claude',
        model: 'opus',
        effort: 'max',
      },
      '11111111-1111-4111-8111-111111111111',
      { claudeBinary: '/opt/bin/claude' },
    );
    expect(fresh).toEqual({
      agentCli: 'claude',
      command: '/opt/bin/claude',
      args: [
        '--session-id',
        '11111111-1111-4111-8111-111111111111',
        '--model',
        'opus',
        '--effort',
        'max',
      ],
    });
    expect(fresh.args).not.toContain('--system-prompt');
    expect(fresh.args).not.toContain('--append-system-prompt');

    const resumed = buildNativeAgentInvocation(
      {
        sessionId: 's-claude-resume',
        cwd: '/tmp/repo',
        claudeSessionId: 'prev-claude-id',
        model: 'custom-default',
        effort: 'default',
      },
      'ignored-uuid',
    );
    expect(resumed).toEqual({
      agentCli: 'claude',
      command: 'claude',
      args: ['--resume', 'prev-claude-id'],
    });

    const forked = buildNativeAgentInvocation(
      {
        sessionId: 's-claude-fork',
        cwd: '/tmp/repo',
        forkFromClaudeSessionId: 'parent-claude-id',
        model: 'sonnet',
        effort: 'high',
      },
      'new-uuid',
    );
    expect(forked).toEqual({
      agentCli: 'claude',
      command: 'claude',
      args: ['--resume', 'parent-claude-id', '--fork-session', '--model', 'sonnet', '--effort', 'high'],
    });
  });

  it('builds codex invocations with effort mapping (max -> xhigh), fastMode, and explicit resume/fork only', () => {
    // New session: pre-generated random UUID passed as 2nd arg must NOT trigger `resume`
    const fresh = buildNativeAgentInvocation(
      {
        sessionId: 's-codex-new',
        cwd: '/tmp/repo',
        agentCli: 'codex',
        model: 'gpt-6.3-astra',
        effort: 'max',
        fastMode: true,
      },
      '22222222-2222-4222-8222-222222222222',
      { codexBinary: '/usr/local/bin/codex' },
    );
    expect(fresh).toEqual({
      agentCli: 'codex',
      command: '/usr/local/bin/codex',
      args: [
        '--model',
        'gpt-6.3-astra',
        '-c',
        'model_reasoning_effort=xhigh',
        '-c',
        'service_tier="fast"',
      ],
    });

    // Resume with explicit session ID + regular effort (medium) + fastMode=false
    const resumed = buildNativeAgentInvocation(
      {
        sessionId: 's-codex-resume',
        cwd: '/tmp/repo',
        agentCli: 'codex',
        claudeSessionId: 'codex-thread-99',
        model: 'o3',
        effort: 'medium',
        fastMode: false,
      },
      'codex-thread-99',
    );
    expect(resumed).toEqual({
      agentCli: 'codex',
      command: 'codex',
      args: ['resume', 'codex-thread-99', '--model', 'o3', '-c', 'model_reasoning_effort=medium'],
    });

    // Fork with xhigh effort & ignored custom-default model
    const forked = buildNativeAgentInvocation(
      {
        sessionId: 's-codex-fork',
        cwd: '/tmp/repo',
        agentCli: 'codex',
        forkFromClaudeSessionId: 'codex-parent-42',
        model: 'custom-default',
        effort: 'xhigh',
      },
      'unused-uuid',
    );
    expect(forked).toEqual({
      agentCli: 'codex',
      command: 'codex',
      args: ['fork', 'codex-parent-42', '-c', 'model_reasoning_effort=xhigh'],
    });
  });

  it('builds agy invocations for new and explicit resume with model and effort', () => {
    const fresh = buildNativeAgentInvocation(
      {
        sessionId: 's-agy-new',
        cwd: '/tmp/repo',
        agentCli: 'agy',
        model: 'gemini-4-neon',
        effort: 'high',
        fastMode: true,
      },
      '33333333-3333-4333-8333-333333333333',
      { agyBinary: '/opt/agy/bin/agy' },
    );
    expect(fresh).toEqual({
      agentCli: 'agy',
      command: '/opt/agy/bin/agy',
      args: ['--model', 'gemini-4-neon', '--effort', 'high'],
    });

    const resumed = buildNativeAgentInvocation(
      {
        sessionId: 's-agy-resume',
        cwd: '/tmp/repo',
        agentCli: 'agy',
        claudeSessionId: 'agy-conv-777',
        model: 'gemini-4-carbon',
        effort: 'max',
      },
      'agy-conv-777',
    );
    expect(resumed).toEqual({
      agentCli: 'agy',
      command: 'agy',
      args: ['--resume', 'agy-conv-777', '--model', 'gemini-4-carbon', '--effort', 'max'],
    });
  });

  it('builds custom invocation using configured command without injecting incompatible flags', () => {
    const custom = buildNativeAgentInvocation(
      {
        sessionId: 's-custom',
        cwd: '/tmp/repo',
        agentCli: 'custom',
        model: 'some-model',
        effort: 'high',
        fastMode: true,
        claudeSessionId: 'some-id',
      },
      '44444444-4444-4444-8444-444444444444',
      { customBinary: '/usr/local/bin/my-agent' },
    );
    expect(custom).toEqual({
      agentCli: 'custom',
      command: '/usr/local/bin/my-agent',
      args: [],
    });
  });

  it('runs local NativeCliObserverRunner with codex and agy PTY sessions cleanly without Claude JSONL observer', async () => {
    const workDir = makeTempDir('relay-local-multi-');
    const codexArgsLog = path.join(workDir, 'codex-args.txt');
    const fakeCodexPath = path.join(workDir, 'fake-codex.sh');
    fs.writeFileSync(
      fakeCodexPath,
      `#!/bin/sh
printf '%s\\n' "$@" > ${shellQuote(codexArgsLog)}
echo "FAKE_CODEX_READY"
while IFS= read -r line; do
  # Messages come as a paste; like a real terminal app, take the text between the marks.
  line=$(printf '%s' "$line" | LC_ALL=C sed "s/$(printf '\\033')\\[20[01]~//g")
  echo "CODEX_ECHO:$line"
done
`,
      { mode: 0o755 },
    );

    const terminalChunks: string[] = [];
    const statuses: SessionStatus[] = [];
    const callbacks: RunnerCallbacks = {
      onEvent: () => {},
      onUsage: () => {},
      onNeedsYou: async () => ({ decision: 'approve' }),
      onStatus: (s) => statuses.push(s),
      onTerminalData: (chunk) => terminalChunks.push(chunk),
    };

    const runner = createNativeCliObserverRunner({
      codexBinary: fakeCodexPath,
      initialPromptDelayMs: 30,
    });

    const { claudeSessionId } = await runner.start(
      {
        sessionId: 'local-codex-1',
        cwd: workDir,
        agentCli: 'codex',
        model: 'gpt-6.3-astra',
        effort: 'max',
        fastMode: true,
        prompt: 'hello codex',
      },
      callbacks,
    );

    // Non-claude new session does not fabricate a random UUID
    expect(claudeSessionId).toBe('');
    await waitFor(() => terminalChunks.join('').includes('FAKE_CODEX_READY'));
    await waitFor(() => terminalChunks.join('').includes('CODEX_ECHO:hello codex'));

    const recorded = fs.readFileSync(codexArgsLog, 'utf8').trim().split('\n');
    expect(recorded).toEqual([
      '--model',
      'gpt-6.3-astra',
      '-c',
      'model_reasoning_effort=xhigh',
      '-c',
      'service_tier="fast"',
    ]);
    expect(statuses).toContain('running');

    await runner.dispose('local-codex-1');
    expect(runner.hasSession('local-codex-1')).toBe(false);
  });
});

describe('BE-MultiAgent — 2: Remote Multi-CLI Probe & RemoteNativeCliRunner (codex / agy)', () => {
  it('probeRemoteHost detects claude, codex, agy, git versions and default_cwd in a single SSH call', async () => {
    const controlDir = makeTempDir('relay-probe-multi-');
    const host = makeHost({
      claude_bin: '/opt/claude/bin/claude',
      codex_bin: '/opt/codex/bin/codex',
      agy_bin: '/opt/agy/bin/agy',
      default_cwd: '/srv/workspace/app',
    });

    let capturedRemoteCmd = '';
    const mockExecFile: ExecFileFn = async (_file, args) => {
      capturedRemoteCmd = args[args.length - 1] ?? '';
      expect(capturedRemoteCmd).toContain(shellQuote("'/opt/claude/bin/claude' --version").slice(1, -1));
      expect(capturedRemoteCmd).toContain(shellQuote("'/opt/codex/bin/codex' --version").slice(1, -1));
      expect(capturedRemoteCmd).toContain(shellQuote("'/opt/agy/bin/agy' --version").slice(1, -1));
      expect(capturedRemoteCmd).toContain('git --version');

      return {
        stdout: [
          '__RELAY_PROBE_BEGIN__',
          'HOSTNAME=gpu-multi-b',
          'OS=Linux',
          'CLAUDE=2.1.358 (Claude Code)',
          'CODEX=codex-cli 0.180.0',
          'AGY=1.6.4 (Antigravity)',
          'GIT=git version 2.43.0',
          'CWD_EXISTS=1',
          '__RELAY_PROBE_END__',
        ].join('\n'),
        stderr: '',
        exitCode: 0,
      };
    };

    const res = await probeRemoteHost(host, {
      controlDir,
      execFileFn: mockExecFile,
    });

    expect(res.reachable).toBe(true);
    expect(res.hostname).toBe('gpu-multi-b');
    expect(res.os).toBe('Linux');
    expect(res.claudeVersion).toBe('2.1.358 (Claude Code)');
    expect(res.codexVersion).toBe('codex-cli 0.180.0');
    expect(res.agyVersion).toBe('1.6.4 (Antigravity)');
    expect(res.gitVersion).toBe('git version 2.43.0');
    expect(res.defaultCwdExists).toBe(true);
  });

  it('builds POSIX-quoted remote CLI commands for codex, agy, claude, custom and respects host.default_agent', () => {
    const host = makeHost({
      codex_bin: '/usr/local/bin/codex',
      agy_bin: '/usr/local/bin/agy',
      claude_bin: '/usr/local/bin/claude',
      default_agent: 'codex',
    });

    // Falls back to host.default_agent ('codex')
    const codexCmd = buildRemoteAgentCliCommand(
      host,
      {
        sessionId: 'rs-1',
        cwd: '/srv/workspace/app',
        model: 'gpt-6.3-astra',
        effort: 'max',
        fastMode: true,
      },
      '',
    );
    expect(codexCmd).toBe(
      `cd '/srv/workspace/app' && exec '/usr/local/bin/codex' --model 'gpt-6.3-astra' -c 'model_reasoning_effort=xhigh' -c 'service_tier="fast"'`,
    );

    // Explicit agy with resume, model, and effort
    const agyCmd = buildRemoteAgentCliCommand(
      host,
      {
        sessionId: 'rs-2',
        cwd: '~/repos/demo',
        agentCli: 'agy',
        claudeSessionId: 'conv-abc',
        model: 'gemini-4-neon',
        effort: 'high',
      },
      'conv-abc',
    );
    expect(agyCmd).toBe(
      `cd "$HOME/"'repos/demo' && exec '/usr/local/bin/agy' --resume 'conv-abc' --model 'gemini-4-neon' --effort 'high'`,
    );

    // Shell-injection-safe quoting of model argument
    const safeModelCmd = buildRemoteAgentCliCommand(
      host,
      {
        sessionId: 'rs-3',
        cwd: '/srv/workspace/app',
        agentCli: 'agy',
        model: "weird'$(id)",
        effort: 'low',
      },
      '',
    );
    expect(safeModelCmd).toBe(
      `cd '/srv/workspace/app' && exec '/usr/local/bin/agy' --model 'weird'\\''$(id)' --effort 'low'`,
    );

    // Custom agent runs host.claude_bin directly without forcing flags
    const customCmd = buildRemoteAgentCliCommand(
      makeHost({ claude_bin: '/opt/my-cli' }),
      {
        sessionId: 'rs-4',
        cwd: '/srv/workspace/app',
        agentCli: 'custom',
        model: 'ignored',
        effort: 'max',
      },
      '',
    );
    expect(customCmd).toBe(`cd '/srv/workspace/app' && exec '/opt/my-cli'`);
  });

  it('launches remote codex and agy over RemoteNativeCliRunner PTY with model & effort args', async () => {
    const workDir = makeTempDir('relay-remote-multi-');
    const controlDir = path.join(workDir, 'cm');
    const codexLog = path.join(workDir, 'ssh-codex.txt');
    const agyLog = path.join(workDir, 'ssh-agy.txt');

    const makeFakeSsh = (logPath: string) => {
      const p = path.join(workDir, `fake-ssh-${path.basename(logPath)}.sh`);
      fs.writeFileSync(
        p,
        // Only the interactive connection is logged; Relay's background commands (-T) find nothing.
        `#!/bin/sh
case " $* " in *" -T "*) exit 0 ;; esac
printf '%s\\n' "$@" > ${shellQuote(logPath)}
printf '\\033[?2004h'
echo "REMOTE_MULTI_READY"
while IFS= read -r line; do
  # Messages come as a paste; like a real terminal app, take the text between the marks.
  line=$(printf '%s' "$line" | LC_ALL=C sed "s/$(printf '\\033')\\[20[01]~//g")
  echo "REMOTE_OUT:$line"
done
`,
        { mode: 0o755 },
      );
      return p;
    };

    const host = makeHost({
      codex_bin: '/opt/bin/codex',
      agy_bin: '/opt/bin/agy',
      default_agent: 'codex',
    });

    // 1. Launch remote codex with --model, -c effort (max->xhigh), fastMode
    const codexChunks: string[] = [];
    const codexRunner = createRemoteNativeCliRunner({
      sshBinary: makeFakeSsh(codexLog),
      localSpawnCwd: workDir,
      controlDir,
    });

    await codexRunner.start(
      {
        sessionId: 'remote-codex-1',
        cwd: '/srv/workspace/app',
        remoteHost: host,
        agentCli: 'codex',
        model: 'gpt-6.3-astra',
        effort: 'max',
        fastMode: true,
        prompt: 'ping codex',
      },
      {
        onEvent: () => {},
        onUsage: () => {},
        onNeedsYou: async () => ({ decision: 'approve' }),
        onStatus: () => {},
        onTerminalData: (c) => codexChunks.push(c),
      },
    );

    await waitFor(() => codexChunks.join('').includes('REMOTE_OUT:ping codex'));
    const codexSshArgs = fs.readFileSync(codexLog, 'utf8').trim().split('\n');
    const codexRemoteCmd = codexSshArgs[codexSshArgs.length - 1];
    expect(codexRemoteCmd).toBe(
      loginCommand(`cd '/srv/workspace/app' && exec '/opt/bin/codex' --model 'gpt-6.3-astra' -c 'model_reasoning_effort=xhigh' -c 'service_tier="fast"'`),
    );
    await codexRunner.dispose('remote-codex-1');

    // 2. Launch remote agy with --model and --effort
    const agyChunks: string[] = [];
    const agyRunner = createRemoteNativeCliRunner({
      sshBinary: makeFakeSsh(agyLog),
      localSpawnCwd: workDir,
      controlDir,
    });

    await agyRunner.start(
      {
        sessionId: 'remote-agy-1',
        cwd: '/srv/workspace/app',
        remoteHost: host,
        agentCli: 'agy',
        model: 'gemini-4-neon',
        effort: 'high',
        prompt: 'ping agy',
      },
      {
        onEvent: () => {},
        onUsage: () => {},
        onNeedsYou: async () => ({ decision: 'approve' }),
        onStatus: () => {},
        onTerminalData: (c) => agyChunks.push(c),
      },
    );

    await waitFor(() => agyChunks.join('').includes('REMOTE_OUT:ping agy'));
    const agySshArgs = fs.readFileSync(agyLog, 'utf8').trim().split('\n');
    const agyRemoteCmd = agySshArgs[agySshArgs.length - 1];
    expect(agyRemoteCmd).toBe(
      loginCommand(`cd '/srv/workspace/app' && exec '/opt/bin/agy' --model 'gemini-4-neon' --effort 'high'`),
    );
    await agyRunner.dispose('remote-agy-1');
  });
});

describe('BE-MultiAgent — 3: REST Routes (/api/remote-hosts & /api/sessions) Persistence & Validation', () => {
  it('persists codex_bin, agy_bin, default_agent on POST/PATCH /api/remote-hosts and agent_cli/model/effort/fast_mode on POST /api/sessions', async () => {
    const workDir = makeTempDir('relay-routes-multi-');
    const dbPath = path.join(makeTempDir('relay-routes-db-'), 'relay.sqlite');

    const localStarts: StartSessionInput[] = [];
    const remoteStarts: StartSessionInput[] = [];

    const makeStubRunner = (bucket: StartSessionInput[]): RunnerAdapter => ({
      mode: 'native',
      supportsUnattended: false,
      async start(input, cb) {
        bucket.push(input);
        cb.onStatus('running');
        return {
          claudeSessionId:
            (input.agentCli ?? 'claude') === 'claude'
              ? (input.claudeSessionId ?? 'stub-claude-uuid')
              : (input.claudeSessionId ?? ''),
        };
      },
      async sendMessage() {},
      async abort() {},
      async dispose() {},
    });

    const handle = await createRelayApp({
      dbPath,
      runners: { native: makeStubRunner(localStarts) },
      remoteRunner: makeStubRunner(remoteStarts),
      seedDefaultProject: false,
      remoteSshOpts: { execFileFn: async () => ({ stdout: '', stderr: 'fixture has no executor', exitCode: 255 }) },
    });
    handles.push(handle);

    // 1. POST /api/remote-hosts saves codex_bin, agy_bin, default_agent
    const createHostRes = await handle.app.inject({
      method: 'POST',
      url: '/api/remote-hosts',
      payload: {
        name: 'GPU Server B',
        host: '10.30.0.9',
        port: 2222,
        username: 'ubuntu',
        default_cwd: '/srv/work',
        claude_bin: '/usr/local/bin/claude',
        codex_bin: '/opt/codex/bin/codex',
        agy_bin: '/opt/agy/bin/agy',
        default_agent: 'codex',
      },
    });
    expect(createHostRes.statusCode).toBe(201);
    const createdHost = createHostRes.json() as RemoteHost;
    expect(createdHost.codex_bin).toBe('/opt/codex/bin/codex');
    expect(createdHost.agy_bin).toBe('/opt/agy/bin/agy');
    expect(createdHost.default_agent).toBe('codex');

    // Invalid default_agent rejected with 400
    const badHostRes = await handle.app.inject({
      method: 'POST',
      url: '/api/remote-hosts',
      payload: {
        name: 'Bad Host',
        host: '10.30.0.10',
        username: 'ubuntu',
        default_agent: 'unknown_agent',
      },
    });
    expect(badHostRes.statusCode).toBe(400);

    // PATCH /api/remote-hosts/:id updates codex_bin, agy_bin, default_agent
    const patchHostRes = await handle.app.inject({
      method: 'PATCH',
      url: `/api/remote-hosts/${createdHost.id}`,
      payload: {
        codex_bin: '/usr/bin/codex',
        agy_bin: '/usr/bin/agy',
        default_agent: 'agy',
      },
    });
    expect(patchHostRes.statusCode).toBe(200);
    const patchedHost = patchHostRes.json() as RemoteHost;
    expect(patchedHost.codex_bin).toBe('/usr/bin/codex');
    expect(patchedHost.agy_bin).toBe('/usr/bin/agy');
    expect(patchedHost.default_agent).toBe('agy');

    // PATCH rejects invalid default_agent
    const badPatchRes = await handle.app.inject({
      method: 'PATCH',
      url: `/api/remote-hosts/${createdHost.id}`,
      payload: { default_agent: 'invalid' },
    });
    expect(badPatchRes.statusCode).toBe(400);

    // 2. Create project
    const projRes = await handle.app.inject({
      method: 'POST',
      url: '/api/projects',
      payload: { name: 'Multi-Agent Project', cwd: workDir },
    });
    expect(projRes.statusCode).toBe(201);
    const project = projRes.json() as { id: string };

    // 3. POST /api/sessions persists explicit agent_cli, model, effort, fast_mode and passes to runner.start
    const localSessRes = await handle.app.inject({
      method: 'POST',
      url: '/api/sessions',
      payload: {
        project_id: project.id,
        runner_mode: 'native',
        agent_cli: 'codex',
        model: 'gpt-6.3-astra',
        effort: 'max',
        fast_mode: true,
        prompt: 'Implement feature X',
      },
    });
    expect(localSessRes.statusCode).toBe(201);
    const localBody = localSessRes.json() as CreateSessionResponse;
    expect(localBody.session).toMatchObject({
      agent_cli: 'codex',
      model: 'gpt-6.3-astra',
      effort: 'max',
      fast_mode: true,
      claude_session_id: null,
    });
    // Verify persisted in SQLite
    const storedLocal = handle.db.getSession(localBody.session!.id)!;
    expect(storedLocal.agent_cli).toBe('codex');
    expect(storedLocal.model).toBe('gpt-6.3-astra');
    expect(storedLocal.effort).toBe('max');
    expect(storedLocal.fast_mode).toBe(true);
    expect(localStarts[0]).toMatchObject({
      agentCli: 'codex',
      model: 'gpt-6.3-astra',
      effort: 'max',
      fastMode: true,
    });

    // 4. POST /api/sessions bound to remoteHost without agent_cli defaults to remoteHost.default_agent ('agy')
    const remoteSessRes = await handle.app.inject({
      method: 'POST',
      url: '/api/sessions',
      payload: {
        project_id: project.id,
        remote_host_id: createdHost.id,
        runner_mode: 'native',
        model: 'gemini-4-neon',
        effort: 'high',
        prompt: 'Run remote diagnostics',
      },
    });
    expect(remoteSessRes.statusCode).toBe(201);
    const remoteBody = remoteSessRes.json() as CreateSessionResponse;
    expect(remoteBody.session).toMatchObject({
      remote_host_id: createdHost.id,
      agent_cli: 'agy',
      model: 'gemini-4-neon',
      effort: 'high',
      fast_mode: false,
    });
    expect(remoteStarts[0]).toMatchObject({
      agentCli: 'agy',
      model: 'gemini-4-neon',
      effort: 'high',
      fastMode: false,
    });

    // 5. POST /api/sessions validates invalid agent_cli / effort / fast_mode
    const invalidAgentRes = await handle.app.inject({
      method: 'POST',
      url: '/api/sessions',
      payload: { project_id: project.id, agent_cli: 'nope' },
    });
    expect(invalidAgentRes.statusCode).toBe(400);

    const invalidEffortRes = await handle.app.inject({
      method: 'POST',
      url: '/api/sessions',
      payload: { project_id: project.id, effort: 'ultra' },
    });
    expect(invalidEffortRes.statusCode).toBe(400);

    const invalidFastModeRes = await handle.app.inject({
      method: 'POST',
      url: '/api/sessions',
      payload: { project_id: project.id, fast_mode: 'yes' },
    });
    expect(invalidFastModeRes.statusCode).toBe(400);
  });
});
