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
  JsonlSessionObserver,
  PtyProcess,
  RELAY_CLAUDE_HOOK_EVENTS,
  createHookBridgeState,
  createNativeCliObserverRunner,
  handleClaudeHookEvent,
  resolvePtyHelperInvocation,
  removeProjectClaudeHooks,
} from '../runners/native/index.js';
import { RemoteJsonlObserver } from '../runners/remote/remote-jsonl-observer.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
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

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('Lane 1B — Test 1: Pure-Python PTY Process Lifecycle', () => {
  it('spawns real PTY, handles interactive IO, resize (TIOCSWINSZ), SIGINT abort, and clean kill', async () => {
    const cwd = makeTempDir('relay-pty-');
    // Verify file helper resolution works in source tree and inline fallback works too
    expect(resolvePtyHelperInvocation(false).mode).toBe('file');
    expect(resolvePtyHelperInvocation(true).mode).toBe('inline');

    const pty = new PtyProcess({
      command: '/bin/sh',
      args: ['-i'],
      cwd,
      cols: 100,
      rows: 30,
    });

    let output = '';
    pty.onData((chunk) => {
      output += chunk;
    });

    const helperPid = pty.pid;
    expect(helperPid).toBeTypeOf('number');

    // 1. Interactive write & UTF-8 echo
    pty.write('echo "HELLO_PTY_中文测试"\r');
    await waitFor(() => output.includes('HELLO_PTY_中文测试'));

    // 2. Resize PTY via control fd 3 without polluting stdin stream
    pty.resize(132, 44);
    await new Promise((r) => setTimeout(r, 80));
    pty.write('stty size\r');
    await waitFor(() => output.includes('44 132'));

    // 3. SIGINT abort interrupts a blocking foreground command without killing the shell
    pty.write('sh -c "trap \'echo GOT_SIGINT; exit 0\' INT; echo SLEEP_READY; sleep 30"\r');
    await waitFor(() => output.includes('SLEEP_READY'));
    pty.sendInterrupt();
    await waitFor(() => output.includes('GOT_SIGINT'));

    // Confirm shell is still interactive after interrupt
    pty.write('echo AFTER_INT_OK\r');
    await waitFor(() => output.includes('AFTER_INT_OK'));

    // 4. Spawn a nested background sleeper and verify kill() tears down the process group cleanly
    const pidFile = path.join(cwd, 'child.pid');
    pty.write(`sleep 60 & echo $! > "${pidFile}"; echo CHILD_SPAWNED\r`);
    await waitFor(() => output.includes('CHILD_SPAWNED') && fs.existsSync(pidFile));
    const nestedPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
    expect(Number.isInteger(nestedPid) && nestedPid > 0).toBe(true);

    await pty.kill();
    expect(pty.exited).toBe(true);

    // Wait briefly for OS to reap process group
    await waitFor(() => !isPidAlive(nestedPid) && (helperPid ? !isPidAlive(helperPid) : true), 2000);
    expect(isPidAlive(nestedPid)).toBe(false);
  });

  it('supports inline python3 -c helper mode (dist/ build resilience)', async () => {
    const cwd = makeTempDir('relay-pty-inline-');
    const pty = new PtyProcess({
      command: '/bin/sh',
      args: ['-c', 'echo INLINE_MODE_OK && stty size'],
      cwd,
      cols: 90,
      rows: 28,
      forceInlineHelper: true,
    });

    let output = '';
    pty.onData((chunk) => {
      output += chunk;
    });
    const exited = new Promise<number | null>((resolve) => {
      pty.onExit((info) => resolve(info.exitCode));
    });

    const code = await exited;
    expect(code).toBe(0);
    expect(output).toContain('INLINE_MODE_OK');
    expect(output).toContain('28 90');
  });
});

describe('Lane 1B — Test 2: Read-Only JSONL Incremental Observer (0-Token)', () => {
  it('handles delayed file creation, split multi-byte UTF-8 lines, subagents, artifacts, 1h/5m TTL, and message.id usage deduplication', async () => {
    const projectsRoot = makeTempDir('relay-claude-projects-');
    const cwd = '/home/agent/work/sample-app';
    const claudeSessionId = randomUUID();
    const expectedDir = path.join(projectsRoot, encodeClaudeProjectDir(cwd));
    const expectedFile = path.join(expectedDir, `${claudeSessionId}.jsonl`);

    const events: NormalizedEvent[] = [];
    const usages: UsageDelta[] = [];
    const artifacts: NewArtifactNotice[] = [];
    const subagentCounts: number[] = [];

    const observer = new JsonlSessionObserver(
      {
        sessionId: 'sess-jsonl-1',
        cwd,
        claudeSessionId,
        claudeProjectsRoot: projectsRoot,
        pollIntervalMs: 30,
      },
      {
        onEvent: (evt) => events.push(evt),
        onUsage: (u) => usages.push(u),
        onArtifact: (a) => artifacts.push(a),
        onSubagentCount: (c) => subagentCounts.push(c),
      },
    );

    // 1. Start observer BEFORE directory or file exists
    observer.start();
    await new Promise((r) => setTimeout(r, 70));
    expect(events).toHaveLength(0);

    // 2. Create directory & file later, and write a line split right through a 3-byte Chinese UTF-8 character
    fs.mkdirSync(expectedDir, { recursive: true });
    const chineseLine = `${JSON.stringify({
      type: 'assistant',
      sessionId: claudeSessionId,
      isSidechain: false,
      message: {
        id: 'msg_1',
        role: 'assistant',
        model: 'claude-sonnet-4-5',
        content: [
          { type: 'thinking', thinking: '先分析中文需求与模块结构' },
          { type: 'text', text: '开始实现核心模块：支持多字节中文流式读取。' },
          {
            type: 'tool_use',
            id: 'toolu_write_1',
            name: 'Write',
            input: { file_path: `${cwd}/src/new-feature.ts`, content: 'export const x = 1;' },
          },
          {
            type: 'tool_use',
            id: 'toolu_edit_1',
            name: 'Edit',
            input: { file_path: `${cwd}/src/existing.ts`, old_string: 'a', new_string: 'b' },
          },
          {
            type: 'tool_use',
            id: 'toolu_sub_1',
            name: 'Agent',
            input: { description: '检查路由代码', subagent_type: 'Explore' },
          },
        ],
        usage: {
          input_tokens: 100,
          output_tokens: 20,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 8000,
          cache_creation: {
            ephemeral_1h_input_tokens: 8000,
            ephemeral_5m_input_tokens: 0,
          },
        },
      },
    })}\n`;

    const fullBuf = Buffer.from(chineseLine, 'utf8');
    // Intentionally split inside a multi-byte Chinese UTF-8 sequence ("中文")
    const zhBytes = Buffer.from('中文', 'utf8');
    const zhOffset = fullBuf.indexOf(zhBytes);
    expect(zhOffset).toBeGreaterThan(0);
    const splitPoint = zhOffset + 1; // 1 byte into the 3-byte UTF-8 char '中'

    fs.writeFileSync(expectedFile, fullBuf.subarray(0, splitPoint));
    await observer.pollNow();
    // Half-line must stay buffered and NOT emit partial/corrupted events
    expect(events).toHaveLength(0);

    // Append remaining bytes to complete the line
    fs.appendFileSync(expectedFile, fullBuf.subarray(splitPoint));
    await waitFor(() => events.some((e) => e.kind === 'usage'));

    // Verify UTF-8 integrity, artifacts, subagent start, and 1h TTL detection
    const assistantEvt = events.find((e) => e.kind === 'assistant');
    expect(assistantEvt?.payload.text).toBe('开始实现核心模块：支持多字节中文流式读取。');
    expect(events.some((e) => e.kind === 'thinking')).toBe(true);

    expect(artifacts).toHaveLength(2);
    expect(artifacts[0]).toMatchObject({
      sessionId: 'sess-jsonl-1',
      kind: 'file_create',
      pathOrRef: `${cwd}/src/new-feature.ts`,
    });
    expect(artifacts[1]).toMatchObject({
      sessionId: 'sess-jsonl-1',
      kind: 'file_edit',
      pathOrRef: `${cwd}/src/existing.ts`,
    });

    expect(subagentCounts).toEqual([1]);
    expect(observer.detectedCacheTtlSec).toBe(CACHE_TTL_1H_SEC);

    // 3. Emit duplicate + incrementally updated usage snapshots for the SAME message.id (`msg_1`)
    const dupSnapshotLine = `${JSON.stringify({
      type: 'assistant',
      sessionId: claudeSessionId,
      isSidechain: false,
      message: {
        id: 'msg_1',
        role: 'assistant',
        model: 'claude-sonnet-4-5',
        content: [],
        usage: {
          input_tokens: 100,
          output_tokens: 20, // exact duplicate -> must be ignored
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 8000,
          cache_creation: {
            ephemeral_1h_input_tokens: 8000,
            ephemeral_5m_input_tokens: 0,
          },
        },
      },
    })}\n`;
    const streamingFinalLine = `${JSON.stringify({
      type: 'assistant',
      sessionId: claudeSessionId,
      isSidechain: false,
      message: {
        id: 'msg_1',
        role: 'assistant',
        model: 'claude-sonnet-4-5',
        content: [],
        usage: {
          input_tokens: 100,
          output_tokens: 55, // +35 incremental output tokens only!
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 8000,
          cache_creation: {
            ephemeral_1h_input_tokens: 8000,
            ephemeral_5m_input_tokens: 0,
          },
        },
      },
    })}\n`;

    // 4. Emit a sidechain subagent message (5m TTL) + MultiEdit artifact + tool_result finishing Agent
    const sidechainLine = `${JSON.stringify({
      type: 'assistant',
      sessionId: claudeSessionId,
      isSidechain: true,
      parentToolUseID: 'toolu_sub_1',
      message: {
        id: 'msg_2',
        role: 'assistant',
        model: 'claude-sonnet-4-5',
        content: [
          { type: 'text', text: '子代理完成路由扫描' },
          {
            type: 'tool_use',
            id: 'toolu_multiedit_1',
            name: 'MultiEdit',
            input: { file_path: `${cwd}/src/routes.ts` },
          },
        ],
        usage: {
          input_tokens: 100,
          output_tokens: 30,
          cache_read_input_tokens: 8500,
          cache_creation_input_tokens: 400,
          cache_creation: {
            ephemeral_1h_input_tokens: 0,
            ephemeral_5m_input_tokens: 400,
          },
        },
      },
    })}\n`;

    const toolResultLine = `${JSON.stringify({
      type: 'user',
      sessionId: claudeSessionId,
      isSidechain: false,
      message: {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'toolu_sub_1',
            content: 'Subagent finished successfully',
          },
        ],
      },
    })}\n`;

    fs.appendFileSync(
      expectedFile,
      dupSnapshotLine + streamingFinalLine + sidechainLine + toolResultLine,
      'utf8',
    );
    await observer.pollNow();

    // Exact duplicate snapshot must NOT produce a usage callback; streaming delta adds only +35 output tokens
    expect(usages).toHaveLength(3); // msg_1 initial, msg_1 +35 output delta, msg_2 sidechain
    const totalInput = usages.reduce((sum, u) => sum + u.inputTokens, 0);
    const totalOutput = usages.reduce((sum, u) => sum + u.outputTokens, 0);
    const totalCacheRead = usages.reduce((sum, u) => sum + u.cacheReadTokens, 0);
    const totalCacheCreate = usages.reduce((sum, u) => sum + u.cacheCreateTokens, 0);

    expect(totalInput).toBe(200); // 100 (msg_1) + 100 (msg_2), NOT 400!
    expect(totalOutput).toBe(85); // 55 (msg_1 final) + 30 (msg_2), NOT 105!
    expect(totalCacheRead).toBe(8500);
    expect(totalCacheCreate).toBe(8400); // 8000 + 400

    // Check 1h vs 5m TTL & cacheHitRate in emitted usage events
    const usageEvents = events.filter((e) => e.kind === 'usage');
    expect(usageEvents).toHaveLength(3);
    const firstUsagePayload = usageEvents[0].payload as unknown as UsageEventPayload;
    const thirdUsagePayload = usageEvents[2].payload as unknown as UsageEventPayload;
    expect(firstUsagePayload.cacheTtlSec).toBe(CACHE_TTL_1H_SEC);
    expect(firstUsagePayload.cacheHitRate).toBe(0);
    expect(thirdUsagePayload.cacheTtlSec).toBe(CACHE_TTL_5M_SEC);
    // 8500 / (100 + 8500 + 400) = 8500 / 9000 = 0.9444
    expect(thirdUsagePayload.cacheHitRate).toBe(0.9444);

    // Sidechain attribution & subagent count returned to 0 after tool_result
    const sidechainText = events.find(
      (e) => e.kind === 'assistant' && e.parentToolUseId === 'toolu_sub_1',
    );
    expect(sidechainText?.payload.text).toBe('子代理完成路由扫描');
    expect(subagentCounts).toEqual([1, 0]);
    expect(observer.activeSubagentsCount).toBe(0);

    // MultiEdit artifact emitted
    expect(artifacts).toHaveLength(3);
    expect(artifacts[2]).toMatchObject({
      kind: 'file_edit',
      pathOrRef: `${cwd}/src/routes.ts`,
    });

    observer.stop();
  });
});

describe('Lane 1B — a poll asked for while one is under way', () => {
  // The last look before a chat's observer is stopped is such a poll: what it does not wait for is lost.
  it.each(['local', 'remote'])('returns only once what was there to read has been read (%s)', async (kind) => {
    const file = path.join(makeTempDir('relay-claude-poll-'), 'chat.jsonl');
    const line = (text: string) => `${JSON.stringify({ type: 'assistant', isSidechain: false, message: { id: text, role: 'assistant', content: [{ type: 'text', text }] } })}\n`;
    const seen: unknown[] = [];
    const callbacks = { onEvent: (e: NormalizedEvent) => { if (e.kind === 'assistant') seen.push(e.payload.text); } };
    const options = { sessionId: 's', cwd: '/w', claudeSessionId: 'c' };
    const observer = kind === 'local'
      ? new JsonlSessionObserver({ ...options, transcriptPath: file }, callbacks)
      : new RemoteJsonlObserver({
        ...options, host: {} as RemoteHost, remoteTranscriptPath: file,
        execRemoteFn: async (_host, _command, at) => {
          const chunk = fs.readFileSync(file).subarray(at!.byteOffset);
          await new Promise((r) => setTimeout(r, 20));
          return { exitCode: 0, stdout: chunk, stderr: '' };
        },
      }, callbacks);
    fs.writeFileSync(file, line('一'));
    const first = observer.pollNow();
    fs.appendFileSync(file, line('二'));
    await observer.pollNow();
    observer.stop();
    expect(seen).toEqual(['一', '二']);
    await first;
  });

  it('does not wait for the polls that come after it, however slow the reading', async () => {
    let reads = 0;
    const observer: RemoteJsonlObserver = new RemoteJsonlObserver({
      sessionId: 's', cwd: '/w', claudeSessionId: 'c', host: {} as RemoteHost,
      // Every read is overtaken by the next tick of the polling, as over a slow line.
      execRemoteFn: async () => {
        await new Promise((r) => setTimeout(r, 1));
        if ((reads += 1) < 50) void observer.pollNow();
        return { exitCode: 0, stdout: '', stderr: '' };
      },
    }, { onEvent: () => {} });
    void observer.pollNow();
    await observer.pollNow();
    expect(reads).toBeLessThan(5);
    observer.stop();
  });
});

describe('Lane 1B — Test 3: Official Claude Hooks Bridge', () => {
  it('takes the hooks of earlier versions out of settings.local.json and leaves the rest as it was', () => {
    const projectDir = makeTempDir('relay-hooks-proj-');
    const settingsPath = path.join(projectDir, '.claude', 'settings.local.json');
    fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
    const relay = { hooks: [{ type: 'command', command: "curl -sS -H 'X-Relay-Hook-Token: tok' --data-binary @- http://127.0.0.1:48740/api/hooks/claude || true" }] };
    const user = {
      permissions: { allow: ['Read'] },
      hooks: {
        PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo user-pretool' }] }],
        Stop: [{ hooks: [{ type: 'command', command: 'echo user-stop' }] }],
      },
      env: { CUSTOM_FLAG: '1' },
    };
    const withRelay = {
      ...user,
      hooks: { ...user.hooks, Stop: [...user.hooks.Stop, relay], PermissionRequest: [relay], Notification: [relay] },
    };
    // Four spaces and no newline at the end: both stay.
    fs.writeFileSync(settingsPath, JSON.stringify(withRelay, null, 4));
    expect(removeProjectClaudeHooks(projectDir).removed).toBe(true);
    expect(fs.readFileSync(settingsPath, 'utf8')).toBe(JSON.stringify(user, null, 4));

    const untouched = fs.statSync(settingsPath).mtimeMs;
    expect(removeProjectClaudeHooks(projectDir).removed).toBe(false);
    expect(fs.statSync(settingsPath).mtimeMs).toBe(untouched);
  });

  it('routes all 5 hook event types into callbacks and tracks subagent counts accurately', () => {
    const events: NormalizedEvent[] = [];
    const statuses: Array<{ status: SessionStatus; detail?: string }> = [];
    const needsYouItems: NewNeedsYouRequest[] = [];
    const subagentCounts: number[] = [];

    const callbacks: RunnerCallbacks = {
      onEvent: (e) => events.push(e),
      onUsage: () => {},
      onNeedsYou: async (item) => {
        needsYouItems.push(item);
        return { decision: 'approve' };
      },
      onStatus: (status, detail) => statuses.push({ status, detail }),
      onSubagentCount: (c) => subagentCounts.push(c),
    };

    const state = createHookBridgeState();

    // 1. PermissionRequest
    handleClaudeHookEvent(
      'sess-hook-1',
      {
        hook_event_name: 'PermissionRequest',
        tool_name: 'Bash',
        tool_input: { command: 'rm -rf dist' },
        session_id: 'claude-sid-1',
      },
      callbacks,
      state,
    );
    expect(needsYouItems).toHaveLength(1);
    expect(needsYouItems[0]).toMatchObject({
      sessionId: 'sess-hook-1',
      kind: 'permission',
    });
    expect(statuses.at(-1)?.status).toBe('needs_you');

    // 2. Notification (interactive question vs info-only)
    handleClaudeHookEvent(
      'sess-hook-1',
      {
        hook_event_name: 'Notification',
        notification_type: 'elicitation_dialog',
        title: '需要确认',
        message: '请选择部署环境',
      },
      callbacks,
      state,
    );
    expect(needsYouItems).toHaveLength(2);
    expect(needsYouItems[1].kind).toBe('question');

    // An idle chat asks for nothing.
    const before = statuses.length;
    handleClaudeHookEvent('sess-hook-1', { hook_event_name: 'Notification', notification_type: 'idle_prompt' }, callbacks, state);
    expect(needsYouItems).toHaveLength(2);
    expect(statuses).toHaveLength(before);

    handleClaudeHookEvent(
      'sess-hook-1',
      {
        hook_event_name: 'Notification',
        notification_type: 'info',
        message: '索引构建完成',
      },
      callbacks,
      state,
    );
    // Info-only notification should emit system event without adding a needs_you item
    expect(needsYouItems).toHaveLength(2);
    expect(events.at(-1)?.kind).toBe('system');

    // 3 & 4. SubagentStart & SubagentStop
    handleClaudeHookEvent(
      'sess-hook-1',
      { hook_event_name: 'SubagentStart', agent_id: 'agent-a', agent_type: 'Explore' },
      callbacks,
      state,
    );
    handleClaudeHookEvent(
      'sess-hook-1',
      { hook_event_name: 'SubagentStart', agent_id: 'agent-b', agent_type: 'Plan' },
      callbacks,
      state,
    );
    handleClaudeHookEvent(
      'sess-hook-1',
      { hook_event_name: 'SubagentStop', agent_id: 'agent-a', agent_type: 'Explore' },
      callbacks,
      state,
    );
    handleClaudeHookEvent(
      'sess-hook-1',
      { hook_event_name: 'SubagentStop', agent_id: 'agent-b', agent_type: 'Plan' },
      callbacks,
      state,
    );
    expect(subagentCounts).toEqual([1, 2, 1, 0]);
    expect(state.activeSubagents).toBe(0);
    // The helper behind Claude's suggestion for the next message is not a subtask.
    handleClaudeHookEvent('sess-hook-1', { hook_event_name: 'SubagentStop', agent_id: 'helper' }, callbacks, state);
    expect(subagentCounts).toHaveLength(4);
    expect(events.filter((e) => e.kind === 'subagent')).toHaveLength(4);

    // 5. Stop
    handleClaudeHookEvent(
      'sess-hook-1',
      { hook_event_name: 'Stop', session_id: 'claude-sid-1', stop_hook_active: false },
      callbacks,
      state,
    );
    expect(statuses.at(-1)?.status).toBe('idle');
    // The status says it; the chat does not need a line for every turn.
    expect(events.at(-1)?.kind).toBe('subagent');
  });
});

describe('Lane 1B — Test 4: NativeCliObserverRunner End-to-End Integration', () => {
  it('enforces compliance metadata, passes exact CLI flags (new/resume/fork), streams PTY + JSONL + Hooks, and cleans up', async () => {
    const projectDir = makeTempDir('relay-native-e2e-');
    const projectsRoot = makeTempDir('relay-native-projects-');
    const fakeCliPath = path.join(projectDir, 'fake-claude.sh');

    // Fake CLI records argv, echoes interactive lines, and stays open until SIGTERM
    fs.writeFileSync(
      fakeCliPath,
      [
        '#!/bin/sh',
        'echo "ARGV:$*"',
        'while IFS= read -r line; do',
        '  echo "RECV:$line"',
        'done',
      ].join('\n'),
      { mode: 0o755 },
    );

    const runner = createNativeCliObserverRunner({
      claudeBinary: fakeCliPath,
      claudeProjectsRoot: projectsRoot,
      jsonlPollIntervalMs: 30,
      initialPromptDelayMs: 60,
    });

    // Compliance contract checks
    expect(runner.mode).toBe('native');
    expect(runner.supportsUnattended).toBe(false);

    const terminalChunks: string[] = [];
    const events: NormalizedEvent[] = [];
    const statuses: SessionStatus[] = [];
    const needsYou: NewNeedsYouRequest[] = [];

    const makeCallbacks = (): RunnerCallbacks => ({
      onEvent: (e) => events.push(e),
      onUsage: () => {},
      onNeedsYou: async (item) => {
        needsYou.push(item);
        return { decision: 'approve' };
      },
      onStatus: (s) => statuses.push(s),
      onTerminalData: (chunk) => terminalChunks.push(chunk),
    });

    // Case A: New session -> generates UUID and passes `--session-id <uuid>` (never --system-prompt)
    const { claudeSessionId } = await runner.start(
      {
        sessionId: 'sess-new',
        cwd: projectDir,
        prompt: 'hello first turn',
      },
      makeCallbacks(),
    );
    expect(claudeSessionId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    );

    await waitFor(() => terminalChunks.join('').includes(`ARGV:--session-id ${claudeSessionId}`));
    await waitFor(() => terminalChunks.join('').includes('RECV:hello first turn'));
    expect(terminalChunks.join('')).not.toContain('system-prompt');

    // Follow-up message, terminal write/resize, and JSONL observation
    await runner.sendMessage('sess-new', 'second turn');
    await waitFor(() => terminalChunks.join('').includes('RECV:second turn'));
    await runner.resizeTerminal('sess-new', 110, 40);
    await runner.writeTerminal('sess-new', 'raw terminal line\r');
    await waitFor(() => terminalChunks.join('').includes('RECV:raw terminal line'));

    // Simulate Claude writing to its JSONL transcript and firing a Stop hook
    const transcriptDir = path.join(projectsRoot, encodeClaudeProjectDir(projectDir));
    fs.mkdirSync(transcriptDir, { recursive: true });
    fs.writeFileSync(
      path.join(transcriptDir, `${claudeSessionId}.jsonl`),
      `${JSON.stringify({
        type: 'assistant',
        message: {
          id: 'msg_e2e_1',
          role: 'assistant',
          content: [{ type: 'text', text: 'E2E 观察成功' }],
        },
      })}\n`,
      'utf8',
    );
    runner.handleHookEvent('sess-new', {
      hook_event_name: 'Stop',
      session_id: claudeSessionId,
    });
    await waitFor(() =>
      events.some((e) => e.kind === 'assistant' && e.payload.text === 'E2E 观察成功'),
    );
    expect(statuses).toContain('idle');

    await runner.abort('sess-new');
    await runner.dispose('sess-new');
    expect(runner.hasSession('sess-new')).toBe(false);

    // Case B: Resume -> passes `--resume <claudeSessionId>`
    terminalChunks.length = 0;
    const resumeSid = randomUUID();
    const resumed = await runner.start(
      { sessionId: 'sess-resume', cwd: projectDir, claudeSessionId: resumeSid },
      makeCallbacks(),
    );
    expect(resumed.claudeSessionId).toBe(resumeSid);
    await waitFor(() => terminalChunks.join('').includes(`ARGV:--resume ${resumeSid}`));
    await runner.dispose('sess-resume');

    // Case C: Fork -> passes `--resume <forkFromClaudeSessionId> --fork-session`
    terminalChunks.length = 0;
    const forkSource = randomUUID();
    await runner.start(
      {
        sessionId: 'sess-fork',
        cwd: projectDir,
        forkFromClaudeSessionId: forkSource,
      },
      makeCallbacks(),
    );
    await waitFor(() =>
      terminalChunks.join('').includes(`ARGV:--resume ${forkSource} --fork-session`),
    );
    await runner.dispose('sess-fork');
  });
});
