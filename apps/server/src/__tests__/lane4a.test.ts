import { listRemoteDirectories } from '../runners/remote/directories.js';
import { execFileSync } from 'node:child_process';
import { execFile as nodeExecFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CACHE_TTL_1H_SEC,
  CACHE_TTL_5M_SEC,
  type NewArtifactNotice,
  type NewNeedsYouRequest,
  type NormalizedEvent,
  type RemoteHost,
  type RunnerCallbacks,
  type SessionStatus,
  type UsageDelta,
  type UsageEventPayload,
  encodeClaudeProjectDir,
} from '@relay/shared';
import {
  RemoteJsonlObserver,
  type ExecFileFn,
  type RemoteTailExecutor,
  buildRemoteClaudeCliCommand,
  buildSshBaseArgs,
  closeControlMaster,
  createRemoteNativeCliRunner,
  installRemoteClaudeHooks,
  probeRemoteHost,
  resolveControlPath,
  resolveRemoteClaudeTranscriptPath,
  shellQuote,
  shellQuoteRemotePath,
} from '../runners/remote/index.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeHost(overrides: Partial<RemoteHost> = {}): RemoteHost {
  const now = Date.now();
  return {
    id: 'host-gpu-01',
    name: 'GPU Box B',
    host: '10.0.0.42',
    port: 2222,
    username: 'devuser',
    identity_file: '/home/agent/.ssh/id_ed25519_relay',
    proxy_jump: 'bastion@10.0.0.1:2200',
    default_cwd: '/srv/repos/demo-app',
    claude_bin: '/usr/local/bin/claude',
    lease_generation: 3,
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
  timeoutMs = 6000,
  intervalMs = 25,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('Lane 4A — Test 1: shellQuote, ControlPath (0700), buildSshBaseArgs & Anti-Injection', () => {
  it('performs strict POSIX single-quote escaping and blocks NUL bytes', () => {
    expect(shellQuote('')).toBe("''");
    expect(shellQuote('simple/path')).toBe("'simple/path'");
    expect(shellQuote("it's a $(whoami) `id`; rm -rf /")).toBe(
      `'it'\\''s a $(whoami) \`id\`; rm -rf /'`,
    );
    expect(shellQuote('中文目录/hello world')).toBe("'中文目录/hello world'");
    expect(() => shellQuote('bad\0arg')).toThrow(/NUL/);

    // Remote path helper preserves safe ~/ expansion while single-quoting suffix
    expect(shellQuoteRemotePath('~')).toBe('"$HOME"');
    expect(shellQuoteRemotePath("~/projects/a'b $(id)")).toBe(
      `"$HOME/"'projects/a'\\''b $(id)'`,
    );
    expect(shellQuoteRemotePath('/srv/work/repo')).toBe("'/srv/work/repo'");
  });

  it('builds safe ControlMaster SSH args for non-interactive and interactive PTY + reverse tunnel', () => {
    const controlDir = path.join(makeTempDir('relay-cm-'), 'sockets');
    const host = makeHost();

    const controlPath = resolveControlPath(host, controlDir);
    expect(controlPath.startsWith(controlDir)).toBe(true);
    const stat = fs.lstatSync(controlDir);
    expect(stat.mode & 0o777).toBe(0o700);

    // Non-interactive mode: includes BatchMode=yes, no -tt
    const nonInteractive = buildSshBaseArgs(host, { controlDir });
    expect(nonInteractive).toContain('ControlMaster=auto');
    expect(nonInteractive).toContain('ControlPersist=10m');
    expect(nonInteractive).toContain(`ControlPath=${controlPath}`);
    expect(nonInteractive).toContain('ServerAliveInterval=15');
    expect(nonInteractive).toContain('ServerAliveCountMax=3');
    expect(nonInteractive).toContain('StrictHostKeyChecking=accept-new');
    expect(nonInteractive).toContain('ConnectTimeout=10');
    expect(nonInteractive).toContain('BatchMode=yes');
    expect(nonInteractive).not.toContain('-tt');

    const portIdx = nonInteractive.indexOf('-p');
    expect(portIdx).toBeGreaterThan(-1);
    expect(nonInteractive[portIdx + 1]).toBe('2222');

    const idIdx = nonInteractive.indexOf('-i');
    expect(idIdx).toBeGreaterThan(-1);
    expect(nonInteractive[idIdx + 1]).toBe('/home/agent/.ssh/id_ed25519_relay');

    const jumpIdx = nonInteractive.indexOf('-J');
    expect(jumpIdx).toBeGreaterThan(-1);
    expect(nonInteractive[jumpIdx + 1]).toBe('bastion@10.0.0.1:2200');

    // Interactive PTY mode with -R reverse tunnel for B -> A Claude Hooks
    const interactive = buildSshBaseArgs(host, {
      controlPath,
      interactivePty: true,
      reverseTunnel: { remotePort: 48740, localHost: '127.0.0.1', localPort: 48740 },
    });
    expect(interactive).toContain('-tt');
    expect(interactive).not.toContain('BatchMode=yes');
    const tunnelIdx = interactive.indexOf('-R');
    expect(tunnelIdx).toBeGreaterThan(-1);
    expect(interactive[tunnelIdx + 1]).toBe('48740:127.0.0.1:48740');
  });

  it('rejects SSH option injection and malicious host/user/proxy/key/tunnel inputs', () => {
    const controlDir = makeTempDir('relay-cm-inj-');

    // Leading '-' OpenSSH option injection in host, username, proxy_jump, identity_file
    expect(() =>
      buildSshBaseArgs(makeHost({ host: '-oProxyCommand=touch /tmp/pwn' }), { controlDir }),
    ).toThrow(/Invalid SSH host/);
    expect(() =>
      buildSshBaseArgs(makeHost({ host: '10.0.0.1; rm -rf /' }), { controlDir }),
    ).toThrow(/Invalid SSH host/);
    expect(() =>
      buildSshBaseArgs(makeHost({ username: '-oPermitLocalCommand=yes' }), { controlDir }),
    ).toThrow(/Invalid SSH username/);
    expect(() =>
      buildSshBaseArgs(makeHost({ username: 'dev;id' }), { controlDir }),
    ).toThrow(/Invalid SSH username/);
    expect(() =>
      buildSshBaseArgs(makeHost({ port: 70000 }), { controlDir }),
    ).toThrow(/Invalid SSH port/);
    expect(() =>
      buildSshBaseArgs(makeHost({ proxy_jump: '-oProxyCommand=evil' }), { controlDir }),
    ).toThrow(/Invalid SSH proxy_jump/);
    expect(() =>
      buildSshBaseArgs(makeHost({ identity_file: '/home/agent/.ssh/id_ed25519.pub' }), {
        controlDir,
      }),
    ).toThrow(/\.pub/);
    expect(() =>
      buildSshBaseArgs(makeHost(), {
        controlDir,
        reverseTunnel: { remotePort: 0, localHost: '127.0.0.1', localPort: 48740 },
      }),
    ).toThrow(/remotePort/);
    expect(() =>
      buildSshBaseArgs(makeHost(), {
        controlDir,
        reverseTunnel: { remotePort: 48740, localHost: '-evil', localPort: 48740 },
      }),
    ).toThrow(/localHost/);
  });

  it('closes SSH ControlMaster cleanly via ssh -O exit', async () => {
    const controlDir = makeTempDir('relay-cm-close-');
    const host = makeHost();
    const captured: { file: string; args: string[] }[] = [];

    const mockExecFile: ExecFileFn = async (file, args) => {
      captured.push({ file, args });
      return { stdout: '', stderr: 'Exit request sent.\n', exitCode: 0 };
    };

    const res = await closeControlMaster(host, {
      controlDir,
      sshBinary: '/usr/bin/ssh',
      execFileFn: mockExecFile,
    });

    expect(res.closed).toBe(true);
    expect(res.exitCode).toBe(0);
    expect(captured).toHaveLength(1);
    expect(captured[0].file).toBe('/usr/bin/ssh');
    expect(captured[0].args).toContain('-O');
    expect(captured[0].args[captured[0].args.indexOf('-O') + 1]).toBe('exit');
    expect(captured[0].args[captured[0].args.length - 1]).toBe('devuser@10.0.0.42');
  });
});

describe('Lane 4A — Test 2: probeRemoteHost (Online & Offline)', () => {
  it('parses online host probe metadata (hostname, uname -s, claude, git, default_cwd)', async () => {
    const controlDir = makeTempDir('relay-probe-ok-');
    const host = makeHost({ default_cwd: "/srv/dev's repo" });
    let capturedRemoteCmd = '';

    const mockExecFile: ExecFileFn = async (_file, args) => {
      capturedRemoteCmd = args[args.length - 1] ?? '';
      // Verify BatchMode=yes & single-quoted default_cwd
      expect(args).toContain('BatchMode=yes');
      expect(capturedRemoteCmd).toContain(shellQuote(`'/srv/dev'\\''s repo'`).slice(1, -1));
      expect(capturedRemoteCmd).toContain(shellQuote(`'/usr/local/bin/claude' --version`).slice(1, -1));

      return {
        stdout: [
          'Welcome to Ubuntu 24.04 LTS',
          '__RELAY_PROBE_BEGIN__',
          'HOSTNAME=gpu-node-b',
          'OS=Linux',
          'CLAUDE=2.1.308 (Claude Code)',
          'GIT=git version 2.43.0',
          'CWD_EXISTS=1',
          '__RELAY_PROBE_END__',
          '',
        ].join('\n'),
        stderr: '',
        exitCode: 0,
      };
    };

    const result = await probeRemoteHost(host, {
      controlDir,
      execFileFn: mockExecFile,
    });

    expect(result.hostId).toBe(host.id);
    expect(result.reachable).toBe(true);
    expect(result.latencyMs).toBeGreaterThanOrEqual(0);
    expect(result.hostname).toBe('gpu-node-b');
    expect(result.os).toBe('Linux');
    expect(result.claudeVersion).toBe('2.1.308 (Claude Code)');
    expect(result.gitVersion).toBe('git version 2.43.0');
    expect(result.defaultCwdExists).toBe(true);
    expect(result.error).toBeUndefined();
    expect(result.checkedAt).toBeGreaterThan(0);
  });

  it('returns reachable=false with diagnostic error when SSH fails / host is offline', async () => {
    const controlDir = makeTempDir('relay-probe-off-');
    const host = makeHost({ host: '192.0.2.99' });

    const mockExecFile: ExecFileFn = async () => {
      const err = new Error('ssh failed') as Error & {
        code: number;
        stdout: string;
        stderr: string;
      };
      err.code = 255;
      err.stdout = '';
      err.stderr = 'ssh: connect to host 192.0.2.99 port 2222: Connection timed out\n';
      throw err;
    };

    const result = await probeRemoteHost(host, {
      controlDir,
      execFileFn: mockExecFile,
    });

    expect(result.hostId).toBe(host.id);
    expect(result.reachable).toBe(false);
    expect(result.latencyMs).toBeGreaterThanOrEqual(0);
    expect(result.error).toContain('Connection timed out');
    expect(result.hostname).toBeUndefined();
  });
});

describe('Lane 4A — Test 3: RemoteJsonlObserver (Incremental tail -c, UTF-8 split, Subagent, Artifacts, 1h TTL & Dedup)', () => {
  it('incrementally pulls via tail -c +<offset+1>, reassembles split UTF-8 Chinese lines, tracks subagents, artifacts, 1h TTL and deduplicates message.id usage', async () => {
    const host = makeHost();
    const cwd = '/srv/repos/demo-app';
    const claudeSessionId = 'remote-sess-uuid-001';

    // Build a full remote JSONL transcript buffer in memory
    const line1 = JSON.stringify({
      type: 'assistant',
      timestamp: '2026-12-30T10:00:01.000Z',
      message: {
        id: 'msg_r1',
        role: 'assistant',
        model: 'claude-sonnet-4-5',
        stop_reason: null,
        content: [
          { type: 'thinking', thinking: '先分析远端架构与并发模型' },
          { type: 'text', text: '正在远端主机 B 上分析中文日志与代码结构。' },
          {
            type: 'tool_use',
            id: 'tu_write_1',
            name: 'Write',
            input: { file_path: '/srv/repos/demo-app/src/remote.ts', content: 'export const x = 1;\n' },
          },
          {
            type: 'tool_use',
            id: 'tu_edit_1',
            name: 'Edit',
            input: { file_path: '/srv/repos/demo-app/src/index.ts', old_string: 'a', new_string: 'b' },
          },
          {
            type: 'tool_use',
            id: 'tu_sub_1',
            name: 'Agent',
            input: { subagent_type: 'Explore', description: '检查远端依赖树' },
          },
        ],
        usage: {
          input_tokens: 120,
          output_tokens: 45,
          cache_read_input_tokens: 4000,
          cache_creation_input_tokens: 800,
          cache_creation: {
            ephemeral_1h_input_tokens: 800,
            ephemeral_5m_input_tokens: 0,
          },
        },
      },
    });

    // Duplicate usage snapshot for same msg_r1 (only output_tokens increases by 15)
    const line2 = JSON.stringify({
      type: 'assistant',
      timestamp: '2026-12-30T10:00:02.000Z',
      message: {
        id: 'msg_r1',
        role: 'assistant',
        model: 'claude-sonnet-4-5',
        stop_reason: 'tool_use',
        content: [],
        usage: {
          input_tokens: 120,
          output_tokens: 60,
          cache_read_input_tokens: 4000,
          cache_creation_input_tokens: 800,
          cache_creation: {
            ephemeral_1h_input_tokens: 800,
            ephemeral_5m_input_tokens: 0,
          },
        },
      },
    });

    // Exact duplicate usage snapshot (0 delta -> must be suppressed)
    const line3 = JSON.stringify({
      type: 'assistant',
      timestamp: '2026-12-30T10:00:02.500Z',
      message: {
        id: 'msg_r1',
        role: 'assistant',
        model: 'claude-sonnet-4-5',
        content: [],
        usage: {
          input_tokens: 120,
          output_tokens: 60,
          cache_read_input_tokens: 4000,
          cache_creation_input_tokens: 800,
          cache_creation: {
            ephemeral_1h_input_tokens: 800,
            ephemeral_5m_input_tokens: 0,
          },
        },
      },
    });

    // Subagent sidechain assistant message + tool_result completing subagent
    const line4 = JSON.stringify({
      type: 'assistant',
      isSidechain: true,
      parentToolUseID: 'tu_sub_1',
      timestamp: '2026-12-30T10:00:03.000Z',
      message: {
        id: 'msg_sub_1',
        role: 'assistant',
        model: 'claude-sonnet-4-5',
        content: [{ type: 'text', text: '子代理完成远端依赖检查' }],
        usage: {
          input_tokens: 30,
          output_tokens: 20,
          cache_read_input_tokens: 1000,
          cache_creation_input_tokens: 0,
        },
      },
    });

    const line5 = JSON.stringify({
      type: 'user',
      timestamp: '2026-12-30T10:00:04.000Z',
      message: {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'tu_sub_1',
            content: '依赖树检查完成，无异常。',
          },
        ],
      },
    });

    const fullBuf = Buffer.from(`${line1}\n${line2}\n${line3}\n${line4}\n${line5}\n`, 'utf8');

    // Find the exact byte offset right in the middle of a 3-byte Chinese UTF-8 character in line1!
    const chineseToken = Buffer.from('中文日志', 'utf8');
    const chinesePos = fullBuf.indexOf(chineseToken);
    expect(chinesePos).toBeGreaterThan(0);
    // Split 1 byte into '中' (0xE4 | 0xB8 0xAD) — guarantees mid-character UTF-8 split!
    const split1 = chinesePos + 1;
    // Split again in the middle of line4
    const line4Pos = fullBuf.indexOf(Buffer.from('msg_sub_1', 'utf8'));
    const split2 = line4Pos + 4;

    let remoteAvailableBytes = split1;
    const observedCommands: string[] = [];

    const mockTailExec: RemoteTailExecutor = async (_h, cmd, ctx) => {
      observedCommands.push(cmd);
      const expectedPath = `~/.claude/projects/${encodeClaudeProjectDir(cwd)}/${claudeSessionId}.jsonl`;
      expect(ctx.remotePath).toBe(expectedPath);
      expect(cmd).toContain(`tail -c +${ctx.byteOffset + 1}`);

      const slice = fullBuf.subarray(ctx.byteOffset, remoteAvailableBytes);
      return { stdout: slice, exitCode: 0 };
    };

    const events: NormalizedEvent[] = [];
    const usages: UsageDelta[] = [];
    const artifacts: NewArtifactNotice[] = [];
    const subagentCounts: number[] = [];

    const observer = new RemoteJsonlObserver(
      {
        sessionId: 'sess-remote-1',
        host,
        cwd,
        claudeSessionId,
        pollIntervalMs: 1000,
        execRemoteFn: mockTailExec,
      },
      {
        onEvent: (e) => events.push(e),
        onUsage: (u) => usages.push(u),
        onArtifact: (a) => artifacts.push(a),
        onSubagentCount: (c) => subagentCounts.push(c),
      },
    );

    expect(observer.transcriptPath).toBe(
      resolveRemoteClaudeTranscriptPath(cwd, claudeSessionId),
    );

    // Poll 1: only half of line1 (split inside a 3-byte Chinese UTF-8 char) -> 0 events yet
    await observer.pollNow();
    expect(observer.currentByteOffset).toBe(split1);
    expect(events).toHaveLength(0);

    // Poll 2: advance to split2 -> line1, line2, line3 complete; line4 still partial
    remoteAvailableBytes = split2;
    await observer.pollNow();
    expect(observer.currentByteOffset).toBe(split2);

    // Verify lossless UTF-8 Chinese text reassembly
    const assistantTexts = events
      .filter((e) => e.kind === 'assistant')
      .map((e) => String(e.payload.text));
    expect(assistantTexts).toContain('正在远端主机 B 上分析中文日志与代码结构。');

    // Verify thinking block
    expect(events.some((e) => e.kind === 'thinking' && e.payload.thinking === '先分析远端架构与并发模型')).toBe(
      true,
    );

    // Verify 0-Token Write & Edit artifacts
    expect(artifacts).toHaveLength(2);
    expect(artifacts[0]).toMatchObject({
      sessionId: 'sess-remote-1',
      kind: 'file_create',
      pathOrRef: '/srv/repos/demo-app/src/remote.ts',
      summary: 'Create remote.ts',
    });
    expect(artifacts[1]).toMatchObject({
      sessionId: 'sess-remote-1',
      kind: 'file_edit',
      pathOrRef: '/srv/repos/demo-app/src/index.ts',
      summary: 'Edit index.ts',
    });

    // Verify subagent started (activeSubagents === 1)
    expect(observer.activeSubagentsCount).toBe(1);
    expect(subagentCounts).toEqual([1]);

    // Verify 1h cache TTL & message.id usage deduplication (line3 suppressed, line2 only +15 output)
    expect(observer.detectedCacheTtlSec).toBe(CACHE_TTL_1H_SEC);
    expect(usages).toHaveLength(2);
    expect(usages[0]).toMatchObject({
      inputTokens: 120,
      outputTokens: 45,
      cacheReadTokens: 4000,
      cacheCreateTokens: 800,
      ephemeral1hTokens: 800,
      isSubagent: false,
    });
    expect(usages[1]).toMatchObject({
      inputTokens: 0,
      outputTokens: 15,
      cacheReadTokens: 0,
      cacheCreateTokens: 0,
    });

    const usageEvents = events.filter((e) => e.kind === 'usage');
    expect((usageEvents[0].payload as unknown as UsageEventPayload).cacheTtlSec).toBe(
      CACHE_TTL_1H_SEC,
    );

    // Poll 3: deliver remainder (line4 sidechain + line5 subagent completion)
    remoteAvailableBytes = fullBuf.length;
    await observer.pollNow();
    expect(observer.currentByteOffset).toBe(fullBuf.length);

    // Verify sidechain assistant message & subagent usage flag
    const sidechainEvent = events.find(
      (e) => e.kind === 'assistant' && e.parentToolUseId === 'tu_sub_1',
    );
    expect(sidechainEvent).toBeDefined();
    expect(sidechainEvent?.payload.text).toBe('子代理完成远端依赖检查');
    expect(usages[2]).toMatchObject({
      inputTokens: 30,
      outputTokens: 20,
      cacheReadTokens: 1000,
      isSubagent: true,
    });

    // Verify subagent completed -> active count returns to 0
    expect(observer.activeSubagentsCount).toBe(0);
    expect(subagentCounts).toEqual([1, 0]);
    const subEvents = events.filter((e) => e.kind === 'subagent');
    expect(subEvents.map((e) => e.payload.state)).toEqual(['started', 'completed']);

    // Verify exact tail -c offsets across all 3 polls
    expect(observedCommands[0]).toContain('tail -c +1 ');
    expect(observedCommands[1]).toContain(`tail -c +${split1 + 1} `);
    expect(observedCommands[2]).toContain(`tail -c +${split2 + 1} `);

    observer.stop();
  });

  it('detects 5m cache TTL when ephemeral_5m_input_tokens > 0', async () => {
    const host = makeHost();
    const line = `${JSON.stringify({
      type: 'assistant',
      message: {
        id: 'msg_5m',
        role: 'assistant',
        content: [{ type: 'text', text: 'ok' }],
        usage: {
          input_tokens: 10,
          output_tokens: 5,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 500,
          cache_creation: {
            ephemeral_1h_input_tokens: 0,
            ephemeral_5m_input_tokens: 500,
          },
        },
      },
    })}\n`;

    const events: NormalizedEvent[] = [];
    const observer = new RemoteJsonlObserver(
      {
        sessionId: 'sess-5m',
        host,
        cwd: '/srv/app',
        claudeSessionId: 'sid-5m',
        execRemoteFn: async (_h, _cmd, ctx) => ({
          stdout: ctx.byteOffset === 0 ? Buffer.from(line, 'utf8') : Buffer.alloc(0),
          exitCode: 0,
        }),
      },
      { onEvent: (e) => events.push(e) },
    );

    await observer.pollNow();
    expect(observer.detectedCacheTtlSec).toBe(CACHE_TTL_5M_SEC);
    const usageEv = events.find((e) => e.kind === 'usage');
    expect((usageEv?.payload as unknown as UsageEventPayload).cacheTtlSec).toBe(CACHE_TTL_5M_SEC);
    observer.stop();
  });
});

describe('Lane 4A — Test 4: RemoteNativeCliRunner Full Lifecycle, Hooks Install & Lease Generation', () => {
  it('runs real PTY interactive lifecycle with fake ssh script (output, sendMessage, resize, remote abort, hook event, dispose)', async () => {
    const workDir = makeTempDir('relay-remote-runner-');
    const controlDir = path.join(workDir, 'cm');
    const argsLogPath = path.join(workDir, 'ssh-args.txt');
    const fakeSshPath = path.join(workDir, 'fake-ssh.sh');

    // Fake local `ssh` executable: records argv, echoes interactive lines, traps SIGINT cleanly
    const fakeSshScript = `#!/bin/sh
printf '%s\n' "$@" > ${shellQuote(argsLogPath)}
trap 'echo "FAKE_REMOTE_GOT_SIGINT"' INT
echo "REMOTE_SSH_READY"
echo "❯ 1. Setup menu"
sleep 0.2
printf '────❯'
sleep 0.05
printf ' '
while IFS= read -r line; do
  echo "REMOTE_ECHO:$line"
  if [ "$line" = "CHECK_SIZE" ]; then
    stty size
  fi
done
`;
    fs.writeFileSync(fakeSshPath, fakeSshScript, { mode: 0o755 });

    const host = makeHost({
      id: 'host-b-1',
      host: '10.10.0.8',
      port: 2222,
      username: 'alice',
      identity_file: '/tmp/fake_key',
      proxy_jump: null,
      claude_bin: '/usr/local/bin/claude',
      lease_generation: 5,
    });

    const terminalChunks: string[] = [];
    const statuses: Array<{ status: SessionStatus; detail?: string }> = [];
    const events: NormalizedEvent[] = [];
    const needsYouItems: NewNeedsYouRequest[] = [];

    const callbacks: RunnerCallbacks = {
      onEvent: (e) => events.push(e),
      onUsage: () => {},
      onNeedsYou: async (item) => {
        needsYouItems.push(item);
        return { decision: 'approve' };
      },
      onStatus: (status, detail) => statuses.push({ status, detail }),
      onTerminalData: (chunk) => terminalChunks.push(chunk),
    };

    const runner = createRemoteNativeCliRunner({
      sshBinary: fakeSshPath,
      localSpawnCwd: workDir,
      controlDir,
      reverseTunnel: { remotePort: 48740, localHost: '127.0.0.1', localPort: 48740 },
      jsonlPollIntervalMs: 5000,

      execRemoteFn: async () => ({ stdout: Buffer.alloc(0), exitCode: 0 }),
    });

    // Compliance contract verification
    expect(runner.mode).toBe('native');
    expect(runner.supportsUnattended).toBe(false);

    // Must require input.remoteHost
    await expect(
      runner.start({ sessionId: 'no-host', cwd: '/srv/app' }, callbacks),
    ).rejects.toThrow(/remoteHost/);

    // Start remote session
    const sessionId = 'remote-pty-sess-1';
    const { claudeSessionId } = await runner.start(
      {
        sessionId,
        cwd: '/srv/repos/demo-app',
        remoteHost: host,
        prompt: 'hello_initial_prompt',
        cols: 100,
        rows: 30,
      },
      callbacks,
    );

    expect(claudeSessionId).toMatch(/^[0-9a-f-]{36}$/);
    expect(runner.hasSession(sessionId)).toBe(true);
    expect(runner.getSessionLeaseGeneration(sessionId)).toBe(5);

    const allOut = () => terminalChunks.join('');
    await waitFor(() => allOut().includes('REMOTE_SSH_READY'));
    expect(allOut()).not.toContain('hello_initial_prompt');
    await waitFor(() => allOut().includes('REMOTE_ECHO:hello_initial_prompt'));

    // Verify SSH argv passed to fake ssh script
    const recordedArgs = fs.readFileSync(argsLogPath, 'utf8').trim().split('\n');
    expect(recordedArgs).toContain('-tt');
    expect(recordedArgs).toContain('-R');
    expect(recordedArgs).toContain('48740:127.0.0.1:48740');
    expect(recordedArgs).toContain('alice@10.10.0.8');
    const remoteCmd = recordedArgs[recordedArgs.length - 1];
    expect(remoteCmd).toContain(' -lc ');
    expect(remoteCmd).toContain(shellQuote(`cd '/srv/repos/demo-app'`).slice(1, -1));
    expect(remoteCmd).toContain(shellQuote(`exec '/usr/local/bin/claude' --session-id '${claudeSessionId}'`).slice(1, -1));
    expect(remoteCmd).not.toContain('--system-prompt');
    expect(remoteCmd).not.toContain('--append-system-prompt');

    // Interactive sendMessage & writeTerminal
    await runner.sendMessage(sessionId, 'run_unit_tests_中文');
    await waitFor(() => allOut().includes('REMOTE_ECHO:run_unit_tests_中文'));

    await runner.writeTerminal(sessionId, 'direct_tty_line\r');
    await waitFor(() => allOut().includes('REMOTE_ECHO:direct_tty_line'));

    // Resize PTY
    await runner.resizeTerminal(sessionId, 132, 42);
    await new Promise((r) => setTimeout(r, 80));
    await runner.sendMessage(sessionId, 'CHECK_SIZE');
    await waitFor(() => allOut().includes('42 132'));

    // Hook event routing (PermissionRequest -> needs_you)
    runner.handleHookEvent(sessionId, {
      hook_event_name: 'PermissionRequest',
      session_id: claudeSessionId,
      tool_name: 'Bash',
      message: 'Allow npm test on remote host?',
    });
    expect(needsYouItems).toHaveLength(1);
    expect(needsYouItems[0].kind).toBe('permission');
    expect(statuses.some((s) => s.status === 'needs_you')).toBe(true);

    // The remote Claude TUI receives Escape. The local SSH process stays alive.
    await runner.abort(sessionId);
    await runner.writeTerminal(sessionId, 'AFTER_ABORT\r');
    await waitFor(() => allOut().includes('REMOTE_ECHO:\x1bAFTER_ABORT'));
    expect(allOut()).not.toContain('FAKE_REMOTE_GOT_SIGINT');
    expect(events.some((e) => e.kind === 'system' && e.payload.code === 'remote_native_abort')).toBe(
      true,
    );

    // Red Line 3: stale lease_generation must be rejected and advancing lease interrupts without auto-redispatch
    await expect(
      runner.start(
        {
          sessionId: 'stale-sess',
          cwd: '/srv/repos/demo-app',
          remoteHost: { ...host, lease_generation: 4 },
        },
        callbacks,
      ),
    ).rejects.toThrow(/stale lease_generation/);

    // Dispose cleanly tears down PTY and observer
    await runner.dispose(sessionId);
    expect(runner.hasSession(sessionId)).toBe(false);
  });

  it('builds compliance-safe --resume and --fork-session remote commands without systemPrompt injection', () => {
    const host = makeHost({ claude_bin: 'claude' });
    const resumeCmd = buildRemoteClaudeCliCommand(
      host,
      {
        sessionId: 's1',
        cwd: '/srv/app',
        claudeSessionId: 'prev-uuid-123',
      },
      'prev-uuid-123',
    );
    expect(resumeCmd).toBe(`cd '/srv/app' && exec 'claude' --resume 'prev-uuid-123'`);

    const forkCmd = buildRemoteClaudeCliCommand(
      host,
      {
        sessionId: 's2',
        cwd: '~/my repo',
        forkFromClaudeSessionId: 'parent-uuid-456',
      },
      randomUUID(),
    );
    expect(forkCmd).toBe(
      `cd "$HOME/"'my repo' && exec 'claude' --resume 'parent-uuid-456' --fork-session`,
    );
  });

  it('installs remote Claude hooks idempotently while preserving existing settings & custom hooks', async () => {
    const projectDir = makeTempDir('relay-remote-hooks-');
    const controlDir = makeTempDir('relay-remote-hooks-cm-');
    const host = makeHost();

    // Seed existing user settings and a custom hook
    const claudeDir = path.join(projectDir, '.claude');
    fs.mkdirSync(claudeDir, { recursive: true });
    const settingsPath = path.join(claudeDir, 'settings.local.json');
    fs.writeFileSync(
      settingsPath,
      JSON.stringify(
        {
          permissions: { allow: ['Bash(git status:*)'] },
          hooks: {
            Stop: [
              {
                hooks: [{ type: 'command', command: 'echo user-custom-stop-hook' }],
              },
            ],
          },
        },
        null,
        2,
      ),
      'utf8',
    );

    // Mock SSH execFileFn by executing the remote POSIX shell command locally via /bin/sh -c
    const localShExecFile: ExecFileFn = (_file, args) =>
      new Promise((resolve, reject) => {
        const remoteCmd = args[args.length - 1] ?? '';
        nodeExecFile('/bin/sh', ['-c', remoteCmd], { encoding: 'buffer' }, (err, stdout, stderr) => {
          if (err) {
            const e = err as Error & { stdout?: Buffer; stderr?: Buffer };
            e.stdout = stdout;
            e.stderr = stderr;
            reject(e);
            return;
          }
          resolve({ stdout, stderr, exitCode: 0 });
        });
      });

    // Install twice with updated token to verify strict idempotency
    const r1 = await installRemoteClaudeHooks(
      host,
      projectDir,
      { hookUrl: 'http://127.0.0.1:48740/api/hooks/claude', hookToken: 'tok-v1' },
      { controlDir, execFileFn: localShExecFile },
    );
    expect(r1.updated).toBe(true);
    expect(r1.filePath).toBe(settingsPath);

    const r2 = await installRemoteClaudeHooks(
      host,
      projectDir,
      { hookUrl: 'http://127.0.0.1:48740/api/hooks/claude', hookToken: 'tok-v2' },
      { controlDir, execFileFn: localShExecFile },
    );
    expect(r2.updated).toBe(true);

    const finalSettings = JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as {
      permissions: { allow: string[] };
      hooks: Record<string, Array<{ hooks: Array<{ type: string; command: string }> }>>;
    };

    // Existing settings preserved
    expect(finalSettings.permissions.allow).toEqual(['Bash(git status:*)']);

    // Custom Stop hook preserved alongside exactly 1 Relay Stop hook with updated tok-v2
    const stopCommands = finalSettings.hooks.Stop.flatMap((g) => g.hooks.map((h) => h.command));
    expect(stopCommands).toContain('echo user-custom-stop-hook');
    const relayStopHooks = stopCommands.filter((c) => c.includes('X-Relay-Hook-Token:'));
    expect(relayStopHooks).toHaveLength(1);
    expect(relayStopHooks[0]).toContain('X-Relay-Hook-Token: tok-v2');
    expect(relayStopHooks[0]).not.toContain('tok-v1');
    expect(relayStopHooks[0]).toContain("--noproxy '*'");

    // All 5 official Relay hook events installed
    for (const ev of ['Notification', 'PermissionRequest', 'SubagentStart', 'SubagentStop', 'Stop']) {
      expect(finalSettings.hooks[ev]).toBeDefined();
      expect(finalSettings.hooks[ev].length).toBeGreaterThanOrEqual(1);
    }
  });
});

describe('Remote directory preview and failed launch recovery', () => {
  it('lists only child directories and treats quotes, shell syntax and prefixes literally', async () => {
    const root = makeTempDir('relay-preview-');
    const dir = path.join(root, "dev's $(id) 中文");
    fs.mkdirSync(dir);
    for (const name of ['.git', 'app one', 'app two', 'other']) fs.mkdirSync(path.join(dir, name));
    fs.writeFileSync(path.join(dir, 'app.txt'), '');
    const execFileFn: ExecFileFn = async (_, args) => {
      expect(args).toContain('BatchMode=yes');
      const stdout = execFileSync('/bin/sh', ['-c', args.at(-1)!]);
      return { stdout, stderr: '' };
    };
    const opts = { controlDir: makeTempDir('relay-preview-cm-'), execFileFn };
    const host = makeHost();
    expect(resolveControlPath(host, opts.controlDir)).not.toBe(
      resolveControlPath({ ...host, proxy_jump: null }, opts.controlDir),
    );
    const all = await listRemoteDirectories(host, dir, opts);
    expect(all.base).toBe(dir);
    expect(all.directories.sort()).toEqual(['.git', 'app one', 'app two', 'other']);
    const partial = await listRemoteDirectories(host, dir + '/app', opts);
    expect(partial.directories).toEqual(['app one', 'app two']);
    expect((await listRemoteDirectories(host, dir + '/other/', opts)).directories).toEqual([]);
  });

  it.each([true, false])('retries an unused UUID safely (existing transcript: %s)', async (exists) => {
    const cwd = makeTempDir('relay-retry-');
    const sshBinary = path.join(cwd, 'ssh');
    fs.writeFileSync(sshBinary, '#!/bin/sh\nfor arg do :; done\nexec /bin/sh -c "$arg"\n', { mode: 0o755 });
    const id = randomUUID();
    if (exists) {
      const transcript = resolveRemoteClaudeTranscriptPath(cwd, id, cwd);
      fs.mkdirSync(path.dirname(transcript), { recursive: true });
      fs.writeFileSync(transcript, '{}\n');
    }
    const runner = createRemoteNativeCliRunner({
      sshBinary, controlDir: cwd, remoteClaudeProjectsRoot: cwd,
      execRemoteFn: async () => ({ stdout: '', exitCode: 0 }),
    });
    let output = '';
    await runner.start({
      sessionId: id, cwd, remoteHost: makeHost({ claude_bin: '/bin/echo' }),
      claudeSessionId: id, retryFailedStart: true,
    }, {
      onEvent: () => {}, onUsage: () => {}, onStatus: () => {},
      onNeedsYou: async () => ({ decision: 'deny' }),
      onTerminalData: chunk => { output += chunk; },
    });
    await waitFor(() => !runner.hasSession(id));
    expect(output).toContain((exists ? '--resume ' : '--session-id ') + id);
  });
});

it('ignores internal API blobs and checkpoints only complete transcript lines across reconnects', async () => {
  const records = [
    { type: 'api-request-blob', message: { role: 'system', content: [{ type: 'text', text: 'internal' }] } },
    { type: 'api-request-blob', message: { role: 'user', content: 'memory' } },
    { type: 'user', isMeta: true, message: { role: 'user', content: 'hidden' } },
    { type: 'user', message: { role: 'user', content: '你好' } },
    { type: 'assistant', message: { role: 'assistant', content: '回答', stop_reason: 'end_turn' } },
  ];
  const data = Buffer.from(records.map(r => JSON.stringify(r)).join('\n') + '\n');
  let bytes = data.subarray(0, data.length - 3);
  let offset = 0;
  let turns = 0;
  const texts: unknown[] = [];
  const observe = () => new RemoteJsonlObserver({
    sessionId: 'test', cwd: '/tmp', claudeSessionId: 'uuid', host: makeHost(),
    execRemoteFn: async (_, __, ctx) => ({ stdout: bytes.subarray(ctx.byteOffset), exitCode: 0 }),
  }, {
    onEvent: e => texts.push(e.payload.text),
    onTranscriptOffset: n => { offset = n; },
    transcriptCursor: { offset, through: 0 },
    onTurnEnd: () => { turns++; },
  });
  await observe().pollNow();
  expect(texts).toEqual(['你好']);
  expect(offset).toBeGreaterThan(0);
  expect(offset).toBeLessThan(bytes.length);
  bytes = data;
  await observe().pollNow();
  expect(texts).toEqual(['你好', '回答']);
  expect(offset).toBe(data.length);
  expect(turns).toBe(1);
});
