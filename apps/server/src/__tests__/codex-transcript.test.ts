import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import type { NormalizedEvent, RemoteHost, RunnerCallbacks, SessionStatus } from '@relay/shared';
import {
  CodexSessionObserver, CodexTranscriptParser, codexIdFromPath, codexLocateScript, localCodexRead, parseCodexLocate,
  pickCodexCandidate, type CodexTurnEnd,
} from '../runners/codex-transcript.js';
import { createNativeCliObserverRunner, type NativeCliObserverRunner } from '../runners/native/index.js';
import { createRemoteNativeCliRunner, type RemoteNativeCliRunner } from '../runners/remote/index.js';
import { parseMenu } from '../runners/terminal-menu.js';
import { shellExec, type TmuxOptions } from '../runners/tmux.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const FAKE_CODEX = path.join(here, 'helpers', 'fake-codex.mjs');
const temps: string[] = [];
const children: ChildProcess[] = [];
const sockets: string[] = [];

function tempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  temps.push(dir);
  return dir;
}

async function waitFor(check: () => boolean, ms = 8000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 25));
  }
}

const line = (type: string, payload: Record<string, unknown>, at = '2026-12-31T03:00:00.000Z') =>
  JSON.stringify({ timestamp: at, type, payload });

afterEach(() => {
  for (const child of children.splice(0)) child.kill('SIGKILL');
});
afterAll(() => {
  // A start that came through only after its test had given up brings the server back.
  for (const socket of sockets) endTmux(socket);
  for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true });
});

describe('Codex record parser', () => {
  function run(lines: string[]) {
    const events: NormalizedEvent[] = [];
    const turns: string[] = [];
    const parser = new CodexTranscriptParser({
      onEvent: (e) => events.push(e),
      onTurnStart: () => turns.push('start'),
      onTurnEnd: (end: CodexTurnEnd) => turns.push(end.kind === 'complete' ? 'complete' : `${end.kind}:${'reason' in end ? end.reason : end.message}`),
    });
    for (const l of lines) parser.parseLine(l);
    return { events, turns, parser };
  }

  it('reads the current format once: user, replies and tools, with the turn start and end', () => {
    const turn = { thread_id: 't', turn_id: 'u1' };
    const { events, turns, parser } = run([
      line('session_meta', { id: '01a2ca3d-1a0a-7f23-9e16-f4fb93a68233', cwd: '/w' }),
      line('event_msg', { type: 'task_started', turn_id: 'u1' }),
      line('response_item', { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'rules' }] }),
      line('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context/>' }] }),
      line('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'list files' }] }),
      line('event_msg', { type: 'item_completed', ...turn, item: { type: 'UserMessage', id: 'um1', content: [{ type: 'text', text: 'list files' }] } }),
      line('event_msg', { type: 'item_completed', ...turn, item: { type: 'AgentMessage', id: 'm1', content: [{ type: 'Text', text: 'Looking.' }] } }),
      line('response_item', { type: 'message', id: 'm1', role: 'assistant', content: [{ type: 'output_text', text: 'Looking.' }], phase: 'commentary' }),
      line('response_item', { type: 'reasoning', id: 'r1', summary: [], encrypted_content: 'x' }),
      line('response_item', { type: 'custom_tool_call', call_id: 'c1', name: 'exec', input: 'tools.exec_command({cmd:"ls"})' }),
      line('event_msg', { type: 'item_completed', ...turn, item: { type: 'CommandExecution', id: 'e1', command: ['/bin/zsh', '-lc', 'ls'] } }),
      line('response_item', { type: 'custom_tool_call_output', call_id: 'c1', output: [{ type: 'input_text', text: 'a.txt' }] }),
      // A repeated line (e.g. read twice) changes nothing.
      line('response_item', { type: 'custom_tool_call_output', call_id: 'c1', output: [{ type: 'input_text', text: 'a.txt' }] }),
      line('response_item', { type: 'message', id: 'm2', role: 'assistant', content: [{ type: 'output_text', text: 'One file.' }], phase: 'final_answer' }),
      line('response_item', { type: 'message', id: 'm2', role: 'assistant', content: [{ type: 'output_text', text: 'One file.' }], phase: 'final_answer' }),
      line('event_msg', { type: 'token_count', info: {} }),
      line('event_msg', { type: 'task_complete', turn_id: 'u1', last_agent_message: 'One file.' }),
    ]);
    expect(events.map((e) => [e.kind, e.payload.text ?? e.payload.name ?? e.payload.content])).toEqual([
      ['user', 'list files'],
      ['assistant', 'Looking.'],
      ['tool_use', 'exec'],
      ['tool_result', 'a.txt'],
      ['assistant', 'One file.'],
    ]);
    expect(events[4].payload).toMatchObject({ messageId: 'm2', stopReason: 'end_turn' });
    expect(events[1].payload.stopReason).toBeUndefined();
    expect(events[2].payload).toMatchObject({ toolUseId: 'c1', input: { input: 'tools.exec_command({cmd:"ls"})' } });
    expect(turns).toEqual(['start', 'complete']);
    expect(parser.turnActive).toBe(false);
  });

  it('reads the older format: user_message, shell calls as Bash, agent_message not twice', () => {
    const { events } = run([
      line('event_msg', { type: 'task_started' }),
      line('event_msg', { type: 'user_message', message: 'run tests', images: [] }),
      line('response_item', { type: 'function_call', name: 'shell', arguments: '{"command":["bash","-lc","npm test"],"workdir":"/w"}', call_id: 'call_1' }),
      line('response_item', { type: 'function_call_output', call_id: 'call_1', output: '{"output":"ok","metadata":{"exit_code":0}}' }),
      line('response_item', { type: 'local_shell_call', call_id: 'call_2', status: 'completed', action: { type: 'exec', command: ['ls', '-la'] } }),
      line('event_msg', { type: 'agent_message', message: 'Tests pass.' }),
      line('response_item', { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Tests pass.' }] }),
      line('event_msg', { type: 'task_complete', last_agent_message: 'Tests pass.' }),
    ]);
    expect(events.map((e) => e.kind)).toEqual(['user', 'tool_use', 'tool_result', 'tool_use', 'assistant']);
    expect(events[1].payload).toMatchObject({ name: 'Bash', input: { command: 'npm test', cwd: '/w' } });
    expect(events[3].payload).toMatchObject({ name: 'Bash', input: { command: 'ls -la' } });
  });

  it('tells an interrupted turn and a failed one apart', () => {
    expect(run([
      line('event_msg', { type: 'task_started' }),
      line('event_msg', { type: 'turn_aborted', reason: 'interrupted' }),
    ]).turns).toEqual(['start', 'aborted:interrupted']);
    const failed = run([
      line('event_msg', { type: 'task_started' }),
      line('event_msg', { type: 'stream_error', message: 'retrying 1/5' }),
      line('event_msg', { type: 'error', message: 'stream disconnected' }),
      line('event_msg', { type: 'task_complete' }),
    ]);
    // The task_complete after the error does not turn it into a success.
    expect(failed.turns).toEqual(['start', 'error:stream disconnected']);
    expect(failed.parser.turnActive).toBe(false);
  });

  it('quiet: only works out the state', () => {
    const events: NormalizedEvent[] = [];
    const parser = new CodexTranscriptParser({ onEvent: (e) => events.push(e), onTurnStart: () => events.push({ kind: 'system', payload: {} }) });
    parser.quiet = true;
    parser.parseLine(line('event_msg', { type: 'user_message', message: 'hi' }));
    parser.parseLine(line('event_msg', { type: 'task_started' }));
    expect(events).toEqual([]);
    expect(parser.turnActive).toBe(true);
  });

  it('takes the id from the file name', () => {
    expect(codexIdFromPath('/h/.codex/sessions/2026/12/30/rollout-2026-12-30T19-55-31-01a2ca3d-1a0a-7f23-9e16-f4fb93a68233.jsonl'))
      .toBe('01a2ca3d-1a0a-7f23-9e16-f4fb93a68233');
    expect(codexIdFromPath('/h/x.jsonl')).toBeNull();
  });
});

describe('finding the record', () => {
  const exec = shellExec(null);

  /** A process that holds a record open, below a parent: like Codex under the shell Relay started. */
  function holder(file: string): ChildProcess {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '');
    const child = spawn('/bin/sh', ['-c', `sh -c 'exec 3>>"$0"; sleep 30' ${JSON.stringify(file)}; :`], { stdio: 'ignore' });
    children.push(child);
    return child;
  }

  it('finds the record each process holds open, also with two in one folder', async () => {
    const home = tempDir('relay-codex-home-');
    const a = path.join(home, 'sessions/2026/12/30/rollout-2026-12-30T00-00-00-aaaaaaaa-0000-4000-8000-000000000001.jsonl');
    const b = path.join(home, 'sessions/2026/12/30/rollout-2026-12-30T00-00-01-bbbbbbbb-0000-4000-8000-000000000002.jsonl');
    const pa = holder(a);
    const pb = holder(b);
    await new Promise((r) => setTimeout(r, 400));
    const find = async (pid: number) => parseCodexLocate((await exec(codexLocateScript({ root: { pid }, candidates: false, codexHome: home }))).stdout);
    const [ra, rb] = await Promise.all([find(pa.pid!), find(pb.pid!)]);
    expect(fs.realpathSync(ra.open!)).toBe(fs.realpathSync(a));
    expect(fs.realpathSync(rb.open!)).toBe(fs.realpathSync(b));
    expect(ra.now).toBeGreaterThan(1_700_000_000);
    // A pid that runs nothing holds nothing.
    expect((await find(999_999)).open).toBeNull();
  });

  it('passes over the records of subagents the same process holds open', async () => {
    const home = tempDir('relay-codex-home-');
    const dir = path.join(home, 'sessions/2026/12/31');
    fs.mkdirSync(dir, { recursive: true });
    const sub = path.join(dir, 'rollout-2026-12-31T00-59-31-aaaaaaaa-0000-4000-8000-000000000011.jsonl');
    const main = path.join(dir, 'rollout-2026-12-31T00-46-47-bbbbbbbb-0000-4000-8000-000000000012.jsonl');
    const meta = (extra: object) => `${JSON.stringify({ type: 'session_meta', payload: { ...extra, base_instructions: 'x'.repeat(5000) } })}\n`;
    fs.writeFileSync(sub, meta({ source: { subagent: { thread_spawn: { depth: 1 } } }, thread_source: 'subagent' }));
    fs.writeFileSync(main, meta({ source: 'cli', thread_source: 'user' }));
    // The subagent's comes first in the list of open files.
    const child = spawn('/bin/sh', ['-c', 'exec 3>>"$0" 4>>"$1"; sleep 30; :', sub, main], { stdio: 'ignore' });
    children.push(child);
    await new Promise((r) => setTimeout(r, 400));
    const found = parseCodexLocate((await exec(codexLocateScript({ root: { pid: child.pid! }, candidates: false, codexHome: home }))).stdout);
    expect(fs.realpathSync(found.open!)).toBe(fs.realpathSync(main));
  });

  it('finds a known id, and recent records of the folder when the process cannot be asked', async () => {
    const home = tempDir('relay-codex-home-');
    const dir = path.join(home, 'sessions/2026/12/30');
    fs.mkdirSync(dir, { recursive: true });
    const id = 'cccccccc-0000-4000-8000-000000000003';
    const file = path.join(dir, `rollout-2026-12-30T00-00-00-${id}.jsonl`);
    fs.writeFileSync(file, `${line('session_meta', { id, timestamp: new Date().toISOString(), cwd: '/work/app', base_instructions: 'x'.repeat(5000) }, new Date().toISOString())}\n`);
    const found = parseCodexLocate((await exec(codexLocateScript({ root: null, id, candidates: true, codexHome: home }))).stdout);
    expect(found.byId).toBe(file);
    expect(found.candidates.map((c) => c.path)).toEqual([file]);
    const since = Date.now() / 1000 - 60;
    expect(pickCodexCandidate(found.candidates, '/work/app/', since, () => false)).toBe(file);
    expect(pickCodexCandidate(found.candidates, '/work/other', since, () => false)).toBeNull();
    expect(pickCodexCandidate(found.candidates, '/work/app', since, () => true)).toBeNull();
    expect(pickCodexCandidate(found.candidates, '/work/app', Date.now() / 1000 + 60, () => false)).toBeNull();
    // What the chat sent picks the record; the start is enough when Codex's line is cut off.
    const withUser = [{ ...found.candidates[0], user: '{"type":"event_msg","payload":{"type":"user_message","message":"fix the  login\\nbug and add a te' }];
    expect(pickCodexCandidate(withUser, '/work/app', since, () => false, ['fix the login bug and add a test'])).toBe(file);
    expect(pickCodexCandidate(withUser, '/work/app', since, () => false, ['something else'])).toBeNull();
    // Not written yet: wait.
    expect(pickCodexCandidate(found.candidates, '/work/app', since, () => false, ['fix the login bug'])).toBeNull();
    // Two of the same folder: no guess.
    expect(pickCodexCandidate([...found.candidates, { ...found.candidates[0], path: `${file}2` }], '/work/app', since, () => false)).toBeNull();
    expect(() => codexLocateScript({ root: null, id: 'x; rm -rf /', candidates: false })).toThrow();
  });
});

describe('following the record', () => {
  it('reports the id, the events and the state as Codex writes; caught up, it only says the state', async () => {
    const home = tempDir('relay-codex-home-');
    const id = 'dddddddd-0000-4000-8000-000000000004';
    const file = path.join(home, 'sessions/2026/12/30', `rollout-2026-12-30T00-00-00-${id}.jsonl`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${line('session_meta', { id, cwd: '/w' })}\n${line('event_msg', { type: 'task_started' })}\n`);
    const holder = spawn('/bin/sh', ['-c', `exec 3>>${JSON.stringify(file)}; sleep 30`], { stdio: 'ignore' });
    children.push(holder);
    await new Promise((r) => setTimeout(r, 300));

    const seen: string[] = [];
    const offsets: number[] = [];
    const observer = new CodexSessionObserver({
      sessionId: 's1', cwd: '/w', hostKey: 'local', pollIntervalMs: 50, codexHome: home,
      io: { locate: async (script) => (await shellExec(null)(script)).stdout, read: localCodexRead() },
      root: () => ({ pid: holder.pid! }),
    }, {
      onEvent: (e) => seen.push(`${e.kind}:${e.payload.text}`),
      onTurnStart: () => seen.push('start'),
      onTurnEnd: (end) => seen.push(`end:${end.kind}`),
      onSessionId: (x) => seen.push(`id:${x}`),
      onTranscriptOffset: (o) => offsets.push(o),
    });
    observer.start();
    await waitFor(() => seen.includes('start'));
    expect(seen[0]).toBe(`id:${id}`);
    // Half a line first: nothing until it is whole.
    const reply = line('response_item', { type: 'message', id: 'm', role: 'assistant', content: [{ type: 'output_text', text: '好了' }] });
    fs.appendFileSync(file, reply.slice(0, 40));
    await new Promise((r) => setTimeout(r, 200));
    expect(seen).not.toContain('assistant:好了');
    fs.appendFileSync(file, `${reply.slice(40)}\n${line('event_msg', { type: 'task_complete' })}\n`);
    await waitFor(() => seen.includes('end:complete'));
    expect(seen).toEqual([`id:${id}`, 'start', 'assistant:好了', 'end:complete']);
    expect(offsets.at(-1)).toBe(fs.statSync(file).size);
    observer.stop();

    // Joining the same record again without a saved place: no repeats, just the state.
    const again: string[] = [];
    let caught: boolean | null | undefined;
    const second = new CodexSessionObserver({
      sessionId: 's1', cwd: '/w', hostKey: 'local', pollIntervalMs: 50, codexHome: home, catchUp: true, knownId: id,
      io: { locate: async (script) => (await shellExec(null)(script)).stdout, read: localCodexRead() },
      root: () => null,
    }, { onEvent: (e) => again.push(e.kind), onTurnEnd: () => again.push('end'), onCaughtUp: (active) => { caught = active; } });
    second.start();
    await waitFor(() => caught !== undefined);
    expect(caught).toBe(false);
    expect(again).toEqual([]);
    fs.appendFileSync(file, `${line('event_msg', { type: 'task_started' })}\n`);
    await waitFor(() => second.turnActive === true);
    second.stop();
  });
});

describe('following a record with a CLI that was just started', () => {
  // The first read can come late on a busy machine, when the new CLI has already answered. That
  // answer must not pass for something from before: the chat would stay "running" for good.
  it.each([['here', 'local'], ['on an executor', 'far']])('%s: shows what it wrote before the first read, and only that', async (_name, hostKey) => {
    const home = tempDir('relay-codex-home-');
    const id = 'ffffffff-0000-4000-8000-000000000006';
    const file = path.join(home, 'sessions/2026/12/30', `rollout-2026-12-30T00-00-00-${id}.jsonl`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const turn = (text: string, at: string) => [
      line('event_msg', { type: 'task_started' }, at),
      line('response_item', { type: 'message', id: text, role: 'assistant', content: [{ type: 'output_text', text }] }, at),
      line('event_msg', { type: 'task_complete' }, at),
    ].join('\n');
    fs.writeFileSync(file, `${line('session_meta', { id, cwd: '/w' })}\n${turn('before', new Date(Date.now() - 60_000).toISOString())}\n`);
    const seen: string[] = [];
    const observer = new CodexSessionObserver({
      sessionId: `new-${hostKey}`, cwd: '/w', hostKey, pollIntervalMs: 50, codexHome: home, catchUp: true, newCli: true, knownId: id,
      io: { locate: async (script) => (await shellExec(null)(script)).stdout, read: localCodexRead() },
      root: () => null,
    }, {
      onEvent: (e) => seen.push(`${e.kind}:${e.payload.text}`),
      onTurnStart: () => seen.push('start'),
      onTurnEnd: (end) => seen.push(`end:${end.kind}`),
    });
    // Written after the CLI was started and before anything was read. Seconds ahead: an executor's clock is whole seconds.
    fs.appendFileSync(file, `${turn('after', new Date(Date.now() + 3000).toISOString())}\n`);
    observer.start();
    await waitFor(() => seen.includes('end:complete'));
    observer.stop();
    expect(seen).toEqual(['start', 'assistant:after', 'end:complete']);
  });
});

describe('the native runner with Codex', () => {
  const runners: NativeCliObserverRunner[] = [];
  afterEach(async () => {
    for (const r of runners.splice(0)) await r.disposeAll().catch(() => {});
  });

  function chat(log: string[] = []) {
    const statuses: SessionStatus[] = [];
    const events: NormalizedEvent[] = [];
    const ids: string[] = [];
    let screen = '';
    const cb: RunnerCallbacks = {
      onEvent: (e) => { events.push(e); log.push(`${e.kind}:${e.payload.text ?? e.payload.message ?? ''}`); },
      onUsage: () => {},
      onNeedsYou: async () => ({ decision: 'dismiss' }),
      onStatus: (s) => { statuses.push(s); log.push(s); },
      onTerminalData: (d) => { screen += d; },
      onCliSessionId: (id) => ids.push(id),
    };
    return { cb, statuses, events, ids, screen: () => screen };
  }

  function runner(home: string, tmux?: TmuxOptions, env: NodeJS.ProcessEnv = {}) {
    const r = createNativeCliObserverRunner({
      codexBinary: FAKE_CODEX, initialPromptDelayMs: 300, jsonlPollIntervalMs: 50,
      env: { CODEX_HOME: home, ...env }, codexHome: home, tmux,
    });
    runners.push(r);
    return r;
  }

  it('without tmux: two chats in one folder each follow their own Codex, from running back to idle', async () => {
    const home = tempDir('relay-codex-home-');
    const cwd = tempDir('relay-codex-work-');
    const r = runner(home);
    const a = chat();
    const b = chat();
    await r.start({ sessionId: 'ca', cwd, agentCli: 'codex', prompt: 'first a' }, a.cb);
    await r.start({ sessionId: 'cb', cwd, agentCli: 'codex', prompt: 'first b' }, b.cb);
    await waitFor(() => a.ids.length > 0 && b.ids.length > 0 && a.statuses.at(-1) === 'idle' && b.statuses.at(-1) === 'idle');
    expect(a.ids[0]).not.toBe(b.ids[0]);
    const said = (c: ReturnType<typeof chat>) => c.events.filter((e) => e.kind === 'assistant').map((e) => e.payload.text);
    expect(said(a)).toEqual(['on it: first a', 'done: first a']);
    expect(said(b)).toEqual(['on it: first b', 'done: first b']);
    expect(a.events.filter((e) => e.kind === 'tool_use').map((e) => e.payload.input)).toEqual([{ command: 'echo hi' }]);
    expect(a.statuses).toEqual(['running', 'running', 'idle']);

    await r.sendMessage('ca', 'please fail');
    await waitFor(() => a.events.some((e) => e.payload.code === 'codex_turn_error'));
    await waitFor(() => a.statuses.at(-1) === 'idle');
    expect(a.events.find((e) => e.payload.code === 'codex_turn_error')!.payload.message).toContain('stream disconnected');
  });

  it('with tmux: the id is kept, and a Saidone that comes back finds the state without repeating the chat', async () => {
    if (!hasTmux()) return;
    const home = tempDir('relay-codex-home-');
    const cwd = tempDir('relay-codex-work-');
    const tmux: TmuxOptions = { socket: `relay-codex-test-${process.pid}`, stateDir: tempDir('relay-codex-state-') };
    sockets.push(tmux.socket);
    const pastes = path.join(home, 'pastes.txt');
    try {
      const first = runner(home, tmux, { FAKE_CODEX_PASTES: pastes });
      const a = chat();
      await first.start({ sessionId: 'tx', cwd, agentCli: 'codex', prompt: 'hello', cols: 100, rows: 30 }, a.cb);
      await waitFor(() => a.ids.length > 0 && a.statuses.at(-1) === 'idle', 20_000);
      await first.sendMessage('tx', 'a slow one? yes');
      await waitFor(() => a.events.filter((e) => e.kind === 'assistant').length === 3, 20_000);
      // Each message went in as a paste, so Codex takes it as it is.
      expect(fs.readFileSync(pastes, 'utf8')).toBe('paste\npaste\n');
      expect(a.events.filter((e) => e.kind === 'user').map((e) => e.payload.text)).toEqual(['hello', 'a slow one? yes']);
      await first.detach('tx');

      // A new Relay; the chat had no id stored when it was left (as before this change).
      const second = runner(home, tmux);
      const b = chat();
      expect(await second.reattach({ sessionId: 'tx', cwd, agentCli: 'codex' }, b.cb)).toBe('alive');
      await waitFor(() => b.statuses.length > 0, 20_000);
      expect(b.statuses).toEqual(['running']);
      expect(b.events.filter((e) => e.kind === 'assistant' || e.kind === 'user')).toEqual([]);
      expect(b.ids).toEqual(a.ids);
    } finally {
      endTmux(tmux.socket);
    }
  }, 60_000);

  it('a Codex that keeps its record closed while idle: each chat still finds its own by what it sent', async () => {
    const home = tempDir('relay-codex-home-');
    const cwd = tempDir('relay-codex-work-');
    const r = runner(home, undefined, { FAKE_CODEX_CLOSE: '1' });
    const a = chat();
    const b = chat();
    await r.start({ sessionId: 'qa', cwd, agentCli: 'codex', prompt: 'question from a' }, a.cb);
    await r.start({ sessionId: 'qb', cwd, agentCli: 'codex', prompt: 'question from b' }, b.cb);
    await waitFor(() => a.ids.length > 0 && b.ids.length > 0 && a.statuses.at(-1) === 'idle' && b.statuses.at(-1) === 'idle');
    expect(a.ids[0]).not.toBe(b.ids[0]);
    expect(a.events.filter((e) => e.kind === 'assistant').at(-1)!.payload.text).toBe('done: question from a');
    expect(b.events.filter((e) => e.kind === 'assistant').at(-1)!.payload.text).toBe('done: question from b');
  });

  it('with tmux, a chat from before its id was kept: found by its earlier messages, state taken over quietly', async () => {
    if (!hasTmux()) return;
    const home = tempDir('relay-codex-home-');
    const cwd = tempDir('relay-codex-work-');
    const tmux: TmuxOptions = { socket: `relay-codex-old-${process.pid}`, stateDir: tempDir('relay-codex-state-') };
    sockets.push(tmux.socket);
    try {
      const first = runner(home, tmux, { FAKE_CODEX_CLOSE: '1' });
      const a = chat();
      await first.start({ sessionId: 'old', cwd, agentCli: 'codex', prompt: 'old question', cols: 100, rows: 30 }, a.cb);
      await waitFor(() => a.ids.length > 0 && a.statuses.at(-1) === 'idle', 20_000);
      await first.detach('old');
      // An unrelated Codex record of the same folder is there too.
      fs.writeFileSync(path.join(home, 'sessions/2026/12/30/rollout-2026-12-30T00-00-09-ffffffff-0000-4000-8000-000000000009.jsonl'),
        `${line('session_meta', { id: 'ffffffff-0000-4000-8000-000000000009', timestamp: new Date().toISOString(), cwd })}\n${line('event_msg', { type: 'user_message', message: 'someone else' })}\n`);

      const second = runner(home, tmux, { FAKE_CODEX_CLOSE: '1' });
      const b = chat();
      expect(await second.reattach({ sessionId: 'old', cwd, agentCli: 'codex', earlierMessages: ['old question'] }, b.cb)).toBe('alive');
      await waitFor(() => b.ids.length > 0 && b.statuses.length > 0, 20_000);
      expect(b.ids).toEqual(a.ids);
      expect(b.statuses).toEqual(['idle']);
      expect(b.events.filter((e) => e.kind !== 'system')).toEqual([]);
    } finally {
      endTmux(tmux.socket);
    }
  }, 60_000);

  it('a Codex approval on screen is a menu, titled with the question and showing the reason', () => {
    const rows = fs.readFileSync(path.join(here, 'fixtures/screens/codex-reason.txt'), 'utf8').split('\n');
    const menu = parseMenu(rows)!;
    expect(menu.title).toBe('Would you like to run the following command?');
    expect(menu.prompt).toContain('Reason: May I run the requested date command');
    expect(menu.prompt).toContain('$ date > /work/cx-out.txt');
  });
});

describe('the SSH runner with Codex', () => {
  const runners: RemoteNativeCliRunner[] = [];
  afterEach(async () => {
    for (const r of runners.splice(0)) await r.disposeAll().catch(() => {});
  });

  /** ssh that runs the remote command on this machine. */
  function fakeSsh(dir: string): string {
    const file = path.join(dir, 'ssh');
    fs.writeFileSync(file, '#!/bin/sh\nfor last; do :; done\nexec /bin/sh -c "$last"\n', { mode: 0o755 });
    return file;
  }

  function host(): RemoteHost {
    const now = Date.now();
    return {
      id: 'codex-box', name: 'box', host: '10.0.0.9', port: 22, username: 'dev', identity_file: null, proxy_jump: null,
      default_cwd: null, claude_bin: null, codex_bin: FAKE_CODEX, agy_bin: null, default_agent: 'codex', lease_generation: 1,
      status: 'online', last_seen_at: now, last_error: null, created_at: now, updated_at: now,
    } as unknown as RemoteHost;
  }

  it.each([['with tmux', true], ['without tmux', false]])('%s: follows the record on the executor, from running back to idle', async (_name, withTmux) => {
    if (withTmux && !hasTmux()) return;
    const dir = tempDir('relay-codex-ssh-');
    const home = path.join(dir, 'codex-home');
    const cwd = tempDir('relay-codex-work-');
    const tmux: TmuxOptions | undefined = withTmux ? { socket: `relay-codex-ssh-${process.pid}`, stateDir: path.join(dir, 'state') } : undefined;
    if (tmux) sockets.push(tmux.socket);
    const r = createRemoteNativeCliRunner({
      sshBinary: fakeSsh(dir), localSpawnCwd: dir, controlDir: path.join(dir, 'cm'), initialPromptDelayMs: 300,
      jsonlPollIntervalMs: 100, env: { CODEX_HOME: home }, tmux,
    });
    runners.push(r);
    const statuses: SessionStatus[] = [];
    const events: NormalizedEvent[] = [];
    const ids: string[] = [];
    const cb: RunnerCallbacks = {
      onEvent: (e) => events.push(e), onUsage: () => {}, onNeedsYou: async () => ({ decision: 'dismiss' }),
      onStatus: (st) => statuses.push(st), onCliSessionId: (id) => ids.push(id),
    };
    try {
      await r.start({ sessionId: 'rs', cwd, agentCli: 'codex', remoteHost: host(), prompt: 'over ssh', cols: 100, rows: 30 }, cb);
      await waitFor(() => ids.length > 0 && statuses.at(-1) === 'idle', 20_000);
      expect(events.filter((e) => e.kind === 'assistant').map((e) => e.payload.text)).toEqual(['on it: over ssh', 'done: over ssh']);
      expect(events.filter((e) => e.kind === 'user').map((e) => e.payload.text)).toEqual(['over ssh']);
      expect(fs.readdirSync(path.join(home, 'sessions/2026/12/30'))).toEqual([expect.stringContaining(ids[0])]);
    } finally {
      if (tmux) endTmux(tmux.socket);
    }
  }, 40_000);

  it('without tmux, a stop only ends the turn over SSH as well', async () => {
    const dir = tempDir('relay-codex-ssh-');
    const home = path.join(dir, 'codex-home');
    const cwd = tempDir('relay-codex-work-');
    const r = createRemoteNativeCliRunner({
      sshBinary: fakeSsh(dir), localSpawnCwd: dir, controlDir: path.join(dir, 'cm'), initialPromptDelayMs: 300,
      jsonlPollIntervalMs: 100, env: { CODEX_HOME: home },
    });
    runners.push(r);
    const statuses: SessionStatus[] = [];
    let screen = '';
    const cb: RunnerCallbacks = {
      onEvent: () => {}, onUsage: () => {}, onNeedsYou: async () => ({ decision: 'dismiss' }),
      onStatus: (st) => statuses.push(st), onTerminalData: (d) => { screen += d; },
    };
    await r.start({ sessionId: 'rstop', cwd, agentCli: 'codex', remoteHost: host(), prompt: 'slow over ssh' }, cb);
    await waitFor(() => screen.includes('CODEX_GOT:slow over ssh') && statuses.at(-1) === 'running', 20_000);
    await new Promise((res) => setTimeout(res, 300));
    await r.abort('rstop');
    await waitFor(() => screen.includes('CODEX_INTERRUPTED') && statuses.at(-1) === 'idle', 20_000);
    await r.sendMessage('rstop', 'next one');
    await waitFor(() => screen.includes('CODEX_GOT:next one') && statuses.at(-1) === 'idle', 20_000);
    expect(statuses).not.toContain('interrupted');
  }, 40_000);
});

/** Ends a test's tmux server and removes its socket file. */
function endTmux(socket: string): void {
  try { execFileSync('tmux', ['-L', socket, 'kill-server'], { stdio: 'ignore' }); } catch { /* already gone */ }
  fs.rmSync(path.join(process.env.TMUX_TMPDIR || '/tmp', `tmux-${process.getuid?.() ?? 0}`, socket), { force: true });
}

function hasTmux(): boolean {
  try {
    execFileSync('tmux', ['-V'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

describe('Saidone with a Codex chat', () => {
  it('keeps the id Codex chose and the place in its record; the user message is not shown twice', async () => {
    const { createRelayApp } = await import('../app.js');
    const { RouteContext } = await import('../routes/context.js');
    const { codexStatusCallbacks } = await import('../runners/codex-transcript.js');
    const dir = tempDir('relay-codex-app-');
    const handle = await createRelayApp({
      dbPath: path.join(dir, 'db.sqlite'), useMockNative: true, seedDefaultProject: false, startCron: false, autoRegisterApiSdk: false,
    });
    try {
      const ctx = new RouteContext({ db: handle.db, sse: handle.sse, registry: handle.registry, hookToken: 'x', port: 1 });
      ctx.attachScheduler(handle.orchestrator, handle.cronScheduler, handle.engine);
      const project = handle.db.createProject({ name: 'p', cwd: dir });
      const session = handle.db.createSession({
        project_id: project.id, runner_mode: 'native', title: 't', cwd: dir, status: 'running', agent_cli: 'codex',
      });
      handle.db.appendEvent({ session_id: session.id, kind: 'user', payload: { text: 'hello' } });
      const cb = ctx.createRunnerCallbacks(session);
      expect(cb.transcriptCursor).toBeUndefined();
      const parser = new CodexTranscriptParser(codexStatusCallbacks(cb, () => true, false));
      cb.onCliSessionId!('eeeeeeee-0000-4000-8000-000000000005');
      for (const l of [
        line('event_msg', { type: 'task_started' }, new Date().toISOString()),
        line('event_msg', { type: 'user_message', message: 'hello' }, new Date().toISOString()),
        line('response_item', { type: 'message', id: 'm', role: 'assistant', content: [{ type: 'output_text', text: 'hi there' }], phase: 'final_answer' }, new Date().toISOString()),
        line('event_msg', { type: 'task_complete' }, new Date().toISOString()),
      ]) parser.parseLine(l);
      cb.onTranscriptOffset!(321);
      const now = handle.db.getSession(session.id)!;
      expect(now.claude_session_id).toBe('eeeeeeee-0000-4000-8000-000000000005');
      expect(now.status).toBe('idle');
      expect(handle.db.transcriptCursor(session.id).offset).toBe(321);
      const said = handle.db.listEvents(session.id, { limit: 50 }).filter((e) => e.kind === 'user' || e.kind === 'assistant');
      expect(said.map((e) => `${e.kind}:${e.payload.text}`)).toEqual(['user:hello', 'assistant:hi there']);
      // The next start goes on with Codex's conversation.
      expect(ctx.createRunnerCallbacks(now).transcriptCursor?.offset).toBe(321);
    } finally {
      await handle.close();
    }
  });
});

describe('stopping Codex without tmux', () => {
  const runners: NativeCliObserverRunner[] = [];
  afterEach(async () => {
    for (const r of runners.splice(0)) await r.disposeAll().catch(() => {});
  });

  it('Esc only while a turn runs', async () => {
    const { stopCodexTurn } = await import('../runners/tmux.js');
    const written: string[] = [];
    const pty = { write: (d: string) => written.push(d) } as unknown as Parameters<typeof stopCodexTurn>[0];
    expect(stopCodexTurn(pty, false)).toBe(false);
    expect(stopCodexTurn(pty, true)).toBe(true);
    expect(stopCodexTurn(pty, null)).toBe(true);
    expect(written).toEqual(['\x1b', '\x1b']);
  });

  it('says in words why Codex ended and how to go on', async () => {
    const { reportCodexEnd } = await import('../runners/tmux.js');
    const said = (end: { exitCode: number | null; signal?: string | null }, resumable = true) => {
      const out: string[] = [];
      reportCodexEnd({
        onEvent: (e) => out.push(String(e.payload.message)), onUsage: () => {}, onNeedsYou: async () => ({ decision: 'dismiss' }),
        onStatus: (st, detail) => out.push(`${st}|${detail ?? ''}`),
      }, end, resumable);
      return out;
    };
    const ctrlC = said({ exitCode: 130 });
    expect(ctrlC[0]).toContain('中断信号（Ctrl-C）');
    expect(ctrlC[0]).toContain('接着原来的对话');
    expect(ctrlC[1]).toMatch(/^interrupted\|/);
    expect(ctrlC.join()).not.toMatch(/pty exited|code 130/);
    expect(said({ exitCode: null, signal: 'SIGTERM' })[0]).toContain('SIGTERM');
    expect(said({ exitCode: 0 })[1]).toMatch(/^done\|.*退出/);
    expect(said({ exitCode: 2 })).toEqual([expect.stringMatching(/^error\|Codex 意外退出（退出码 2）.*接着原来的对话/)]);
    expect(said({ exitCode: 130 }, false)[0]).toContain('开始一个新的 Codex 对话');
  });

  it('stops only the turn; when the process does end, it is explained and the next start resumes', async () => {
    const home = tempDir('relay-codex-home-');
    const cwd = tempDir('relay-codex-work-');
    const argsLog = path.join(home, 'args.txt');
    // A copy of its own, so that it is not mistaken for one that another test or run left behind.
    const binary = path.join(home, 'fake-codex.mjs');
    fs.copyFileSync(FAKE_CODEX, binary);
    const r = createNativeCliObserverRunner({
      codexBinary: binary, initialPromptDelayMs: 300, jsonlPollIntervalMs: 50,
      env: { CODEX_HOME: home, FAKE_CODEX_ARGS: argsLog }, codexHome: home,
    });
    runners.push(r);
    const statuses: SessionStatus[] = [];
    const notes: string[] = [];
    const ids: string[] = [];
    let screen = '';
    const cb: RunnerCallbacks = {
      onEvent: (e) => { if (e.kind === 'system') notes.push(String(e.payload.message)); },
      onUsage: () => {}, onNeedsYou: async () => ({ decision: 'dismiss' }),
      onStatus: (st) => statuses.push(st), onTerminalData: (d) => { screen += d; }, onCliSessionId: (id) => ids.push(id),
    };
    await r.start({ sessionId: 'st', cwd, agentCli: 'codex', prompt: 'a slow job' }, cb);
    await waitFor(() => ids.length > 0 && screen.includes('CODEX_GOT:a slow job'));
    await waitFor(() => statuses.at(-1) === 'running');

    await r.abort('st');
    await waitFor(() => statuses.at(-1) === 'idle');
    expect(screen).toContain('CODEX_INTERRUPTED');
    expect(notes).toContain('Codex 这一轮已停下，可以接着发消息。');
    expect(r.hasSession('st')).toBe(true);

    // Nothing runs: nothing is sent, and the process stays.
    await r.abort('st');
    expect(notes.at(-1)).toBe('Codex 现在没有在回答，没有发送中断。');
    await r.sendMessage('st', 'go on');
    await waitFor(() => screen.includes('CODEX_GOT:go on') && statuses.at(-1) === 'idle');

    // The process itself ends, as with a Ctrl-C signal.
    const pid = execFileSync('/bin/sh', ['-c', `ps -A -o pid=,command= | grep -F ${JSON.stringify(`node ${binary}`)} | grep -v grep | awk '{print $1}'`]).toString().trim();
    expect(pid).toMatch(/^\d+$/);
    process.kill(Number(pid), 'SIGINT');
    await waitFor(() => statuses.at(-1) === 'interrupted');
    expect(notes.at(-1)).toBe('Codex 进程收到中断信号（Ctrl-C）后退出了。再发消息或点终端上的「重新连接」，会接着原来的对话继续。');
    expect(notes.join('\n')).not.toContain('pty exited');

    // What Relay keeps (the id) is all the next start needs to go on.
    const again: SessionStatus[] = [];
    await r.start({ sessionId: 'st', cwd, agentCli: 'codex', claudeSessionId: ids[0], prompt: 'back again' }, { ...cb, onStatus: (st) => again.push(st) });
    await waitFor(() => again.at(-1) === 'idle' && again.length > 1);
    const runs = fs.readFileSync(argsLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as string[]);
    expect(runs.at(-1)!.slice(0, 2)).toEqual(['resume', ids[0]]);
    expect(fs.readdirSync(path.join(home, 'sessions/2026/12/30'))).toHaveLength(1);
  }, 30_000);
});
