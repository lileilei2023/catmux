import { execFile } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Run, SseEnvelope } from '@relay/shared';
import { createRelayApp, type RelayAppHandle } from '../app.js';
import { RouteContext } from '../routes/context.js';
import { claudeEntries } from '../runners/run-log.js';
import { SubagentTracker } from '../runners/subagents.js';
import { ClaudeTranscriptParser } from '../runners/transcript-parser.js';

const CLAUDE = 'c1a0de00-0000-4000-8000-000000000001';
const T0 = Date.parse('2026-12-01T10:00:00Z');
let home: string;
let folder: string;
let handle: RelayAppHandle;
let ctx: RouteContext;
let tracker: SubagentTracker;
let sent: SseEnvelope[];
let ssh: string[];

/** Runs what would go over SSH on this machine instead, and counts it. */
const execFileFn = (_: string, args: string[]) => {
  ssh.push(args.at(-1)!);
  return new Promise<{ stdout: Buffer; stderr: Buffer; exitCode: number }>((resolve) =>
    execFile('/bin/sh', ['-c', args.at(-1)!], { encoding: 'buffer', maxBuffer: 1e8 }, (err, stdout, stderr) =>
      resolve({ stdout, stderr, exitCode: err ? Number(err.code) || 1 : 0 })));
};

async function boot() {
  handle = await createRelayApp({
    dbPath: join(home, 'db.sqlite'), useMockNative: true, seedDefaultProject: false, startCron: false, autoRegisterApiSdk: false,
    remoteSshOpts: { execFileFn, controlDir: join(home, 'ctl') },
  });
  sent = [];
  const broadcast = handle.sse.broadcast.bind(handle.sse);
  handle.sse.broadcast = (e) => { sent.push(structuredClone(e)); broadcast(e); };
  ctx = new RouteContext({ db: handle.db, sse: handle.sse, registry: handle.registry, hookToken: 'x', port: 1, remoteSshOpts: { execFileFn, controlDir: join(home, 'ctl') } });
  tracker = ctx.subagents;
}

beforeEach(async () => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'relay-sub-')));
  vi.stubEnv('HOME', home);
  folder = join(home, '.claude/projects/-w', CLAUDE, 'subagents');
  mkdirSync(folder, { recursive: true });
  ssh = [];
  await boot();
});
afterEach(async () => { tracker.close(); await handle.close(); vi.unstubAllEnvs(); rmSync(home, { recursive: true, force: true }); });

function chat(remote = false) {
  const host = remote ? handle.db.createRemoteHost({ name: 'h', host: 'example.test', username: 'u' }) : null;
  const project = handle.db.createProject({ name: 'p', cwd: `/w/${Math.random()}`, remote_host_id: host?.id });
  const session = handle.db.createSession({
    project_id: project.id, runner_mode: 'native', title: 't', cwd: project.cwd, status: 'running',
    claude_session_id: CLAUDE, remote_host_id: host?.id ?? null,
  });
  return { project, session, host };
}

/** The main chat's transcript, going through the same path as in production. */
function main(sessionId: string) {
  const cb = ctx.createRunnerCallbacks(handle.db.getSession(sessionId)!);
  const parser = new ClaudeTranscriptParser({ sessionId }, cb);
  const say = (o: object, at: number) => parser.parseLine(JSON.stringify({ timestamp: new Date(T0 + at).toISOString(), ...o }));
  return {
    launch: (id: string, prompt = 'do it', at = 0) => say({ type: 'assistant', message: { id: `main-${id}`, role: 'assistant', stop_reason: 'tool_use',
      content: [{ type: 'tool_use', id, name: 'Agent', input: { description: `job ${id}`, prompt } }] } }, at),
    result: (id: string, text: string, toolUseResult?: object, at = 10) => say({ type: 'user', toolUseResult,
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: [{ type: 'text', text }] }] } }, at),
    notice: (agent: string, status: string, result: string, at: number, type = 'queue-operation') => {
      const text = `<task-notification>\n<task-id>${agent}</task-id>\n<status>${status}</status>\n<summary>s</summary>\n<result>${result}</result>\n</task-notification>`;
      say(type === 'user' ? { type, origin: { kind: 'task-notification' }, message: { role: 'user', content: text } }
        : { type, operation: 'enqueue', content: text }, at);
    },
  };
}
const launched = (agent: string) => ({ status: 'async_launched', agentId: agent, isAsync: true });

interface Step { id: string; at: number; read?: number; write?: number; out?: number; tool?: [string, object]; text?: string; stop?: string }
function record(s: Step): string {
  return `${JSON.stringify({
    type: 'assistant', isSidechain: true, timestamp: new Date(T0 + s.at).toISOString(),
    message: {
      id: s.id, role: 'assistant', model: 'claude-sonnet-5-6', stop_reason: s.stop ?? (s.tool ? 'tool_use' : 'end_turn'),
      content: [s.tool ? { type: 'tool_use', id: `t-${s.id}`, name: s.tool[0], input: s.tool[1] } : { type: 'text', text: s.text ?? '' }],
      usage: { input_tokens: 1, cache_read_input_tokens: s.read ?? 0, cache_creation_input_tokens: s.write ?? 0, output_tokens: s.out ?? 0,
        cache_creation: { ephemeral_5m_input_tokens: s.write ?? 0, ephemeral_1h_input_tokens: 0 } },
    },
  })}\n`;
}
const agentFile = (id: string) => join(folder, `agent-${id}.jsonl`);
const write = (id: string, ...steps: Step[]) => appendFileSync(agentFile(id), steps.map(record).join(''));
const meta = (id: string, toolUseId: string | null, extra: object = {}) => writeFileSync(join(folder, `agent-${id}.meta.json`),
  JSON.stringify({ agentType: 'general-purpose', description: `job ${toolUseId}`, toolUseId, model: 'claude-sonnet-5-6', ...extra }));
const runs = (sessionId: string) => handle.db.flow.listRuns({ sessionId });
/** Sonnet 5.6: 2 / 10 / read 0.1 / 5m write 2.5. */
const price = (requests: number, read: number, w: number, out: number) => (requests * 2 + read * 0.1 + w * 2.5 + out * 10) / 1e6;

it('keeps a background subagent running after its launch, and passes it once finished', async () => {
  const { session, project } = chat();
  const m = main(session.id);
  m.launch('tu1');
  m.result('tu1', 'Async agent launched successfully.\nagentId: a1', launched('a1'));
  meta('a1', 'tu1');
  write('a1', { id: 'm1', at: 1000, write: 4000, out: 100, tool: ['Read', { file_path: '/x' }] },
    { id: 'm1', at: 1001, write: 4000, out: 100, tool: ['Read', { file_path: '/y' }] });
  await tracker.poll();
  expect(runs(session.id)).toMatchObject([{ status: 'running', external_id: 'a1', title: 'job tu1', requests: 1, cache_write_tokens: 4000, ended_at: null }]);
  expect(handle.db.getSession(session.id)!.active_subagents).toBe(1);

  write('a1', { id: 'm2', at: 2000, read: 4000, write: 500, out: 200, tool: ['Edit', { file_path: '/x' }] },
    { id: 'm3', at: 3000, read: 4500, out: 50, text: '## 结果\n改好了，**测试通过**。' });
  await tracker.poll();
  expect(runs(session.id)[0].status).toBe('running'); // The turn is over, but nobody has said the subagent is.
  meta('a1', 'tu1', { finished: true });
  await tracker.poll();

  const [run] = runs(session.id);
  expect(run).toMatchObject({
    status: 'passed', summary: '改好了，测试通过。', model: 'claude-sonnet-5-6', requests: 3, log_ref: agentFile('a1'),
    input_tokens: 3, cache_read_tokens: 8500, cache_write_tokens: 4500, output_tokens: 350, ended_at: T0 + 3000, first_edit_at: T0 + 2000,
  });
  expect(run.cost_usd).toBeCloseTo(price(3, 8500, 4500, 350), 12);
  expect(run.before_edit_cost_usd).toBeCloseTo(price(1, 0, 4000, 100), 12);
  const s = handle.db.getSession(session.id)!;
  expect(s.active_subagents).toBe(0);
  expect(s.total_cost_usd).toBeCloseTo(run.cost_usd!, 12);
  expect(s.context_tokens).toBeUndefined();
  const day = handle.db.getInsightsToday(project.id, T0 + 5000);
  expect(day.breakdown).toMatchObject({ mainSessionTokens: 0, subagentTokens: 3 + 8500 + 4500 + 350 });
  expect(day.estimatedCostUsd).toBeCloseTo(run.cost_usd!, 6);
  // One growing event, not one per round.
  expect(handle.db.listEvents(session.id).filter((e) => e.kind === 'usage')).toHaveLength(1);
  expect(sent.filter((e) => e.type === 'run').map((e) => (e.data as Run).status)).toEqual(expect.arrayContaining(['running', 'passed']));
  expect(await tracker.poll()).toBeNull(); // Nothing left to follow.
});

it('believes the notification over the files, also when it repeats and when the subagent goes on', async () => {
  const { session } = chat();
  const m = main(session.id);
  m.launch('tu1');
  m.result('tu1', 'Async agent launched successfully.', launched('a1'));
  meta('a1', 'tu1');
  write('a1', { id: 'm1', at: 1000, out: 10, tool: ['Bash', { command: 'x' }] });
  await tracker.poll();
  m.notice('a1', 'failed', '没有权限', 2000);
  expect(runs(session.id)[0]).toMatchObject({ status: 'failed', summary: '没有权限', ended_at: T0 + 2000 });
  await tracker.poll();

  // Sent back to work: the transcript grows and the old notice comes round again.
  ctx.createRunnerCallbacks(session).onEvent({ kind: 'tool_use', payload: { toolUseId: 'sm', name: 'SendMessage', input: { to: 'a1' } } });
  write('a1', { id: 'm2', at: 9000, out: 20, tool: ['Bash', { command: 'y' }] });
  await tracker.poll();
  expect(runs(session.id)[0]).toMatchObject({ status: 'running', ended_at: null, output_tokens: 30 });
  m.notice('a1', 'failed', '没有权限', 2500, 'user');
  expect(runs(session.id)[0].status).toBe('running');
  m.notice('a1', 'completed', '这次好了', 12_000);
  await tracker.poll();
  expect(runs(session.id)[0]).toMatchObject({ status: 'passed', summary: '这次好了', output_tokens: 30, requests: 2 });
  expect(handle.db.getSession(session.id)!.total_output_tokens).toBe(30);
});

it('settles old transcripts without a finished field once they fall silent, and never by the launch alone', async () => {
  const { session } = chat();
  ctx.markSessionActive(session.id);
  const m = main(session.id);
  m.launch('tu1');
  m.result('tu1', 'Async agent launched successfully.', launched('a1'));
  meta('a1', 'tu1');
  write('a1', { id: 'm1', at: 1000, out: 10, text: 'done' });
  await tracker.poll();
  expect(runs(session.id)[0].status).toBe('running');
  vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 61_000 });
  try { await tracker.poll(); } finally { vi.useRealTimers(); }
  expect(runs(session.id)[0]).toMatchObject({ status: 'passed', summary: 'done' });
});

it('catches up after a restart without counting anything twice', async () => {
  const { session } = chat();
  const m = main(session.id);
  m.launch('tu1');
  m.result('tu1', 'Async agent launched successfully.', launched('a1'));
  meta('a1', 'tu1');
  write('a1', { id: 'm1', at: 1000, write: 1000, out: 10, tool: ['Read', {}] });
  await tracker.poll();
  tracker.close();
  await handle.close();

  // While Relay is away: the first one ends, a second one runs from start to end.
  write('a1', { id: 'm1', at: 1001, write: 1000, out: 10, tool: ['Read', {}] }, { id: 'm2', at: 2000, read: 1000, out: 20, text: 'ok' });
  meta('a1', 'tu1', { finished: true });
  meta('b2', 'tu2', { finished: true });
  write('b2', { id: 'n1', at: 1500, out: 7, text: '第二个' });
  await boot();
  tracker.scan(session.id);
  await tracker.poll();
  expect(runs(session.id)).toMatchObject([
    { external_id: 'a1', status: 'passed', output_tokens: 30, requests: 2 },
    { external_id: 'b2', status: 'passed', output_tokens: 7, title: 'job tu2', summary: '第二个' },
  ]);
  const s = handle.db.getSession(session.id)!;
  expect([s.total_output_tokens, s.total_cache_create, s.active_subagents]).toEqual([37, 1000, 0]);
  tracker.scan(session.id);
  await tracker.poll();
  expect(handle.db.getSession(session.id)!.total_output_tokens).toBe(37);
});

it('leaves the database alone when it is closed during a round', async () => {
  const { session } = chat(true);
  main(session.id).launch('tu1');
  tracker.scan(session.id);
  ctx.markSessionActive(session.id);
  const internals = tracker as unknown as { hosts: Map<string, object>; tick(k: string, h: object): Promise<void> };
  const [[key, host]] = internals.hosts;
  const round = internals.tick(key, host);
  expect(ssh).toHaveLength(1); // Under way.
  tracker.close();
  await handle.close();
  await expect(round).resolves.toBeUndefined();
  expect(internals.hosts.size).toBe(0); // And no next one.
});

it('leaves an unreachable host alone unless a chat is open there', async () => {
  const { session, host } = chat(true);
  main(session.id).launch('tu1');
  const internals = tracker as unknown as { hosts: Map<string, { failures: number; timer?: NodeJS.Timeout; due: number; busy: boolean; again: boolean }>; tick(k: string, h: object): Promise<void>; poll: () => Promise<never> };
  internals.poll = async () => { throw new Error('offline'); };
  const state = internals.hosts.get(host!.id)!;
  for (let i = 0; i < 10; i += 1) await internals.tick(host!.id, state);
  expect(state.due).toBeLessThan(Infinity);
  await internals.tick(host!.id, state);
  expect(state.due).toBe(Infinity);
});

it('stops waiting for subagents of a chat that is gone', async () => {
  const { session } = chat();
  main(session.id).launch('tu1');
  meta('a1', 'tu1');
  write('a1', { id: 'm1', at: 1000, out: 10, tool: ['Bash', {}] });
  handle.db.updateSession(session.id, { status: 'interrupted' });
  await tracker.poll();
  vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 11_000 });
  try { await tracker.poll(); } finally { vi.useRealTimers(); }
  expect(runs(session.id)[0].status).toBe('interrupted');
  expect(handle.db.getSession(session.id)!.active_subagents).toBe(0);
});

it('leaves a half-written line, in the middle of a character, for the next round', async () => {
  const { session } = chat();
  main(session.id).launch('tu1');
  meta('a1', 'tu1', { finished: true });
  const bytes = Buffer.from(record({ id: 'm1', at: 1000, out: 10, text: '已经改好三个文件' }));
  const middle = bytes.indexOf(Buffer.from('好')) + 1;
  writeFileSync(agentFile('a1'), bytes.subarray(0, middle));
  await tracker.poll();
  expect(runs(session.id)[0]).toMatchObject({ status: 'running', requests: 0 });
  appendFileSync(agentFile('a1'), bytes.subarray(middle));
  await tracker.poll();
  expect(runs(session.id)[0]).toMatchObject({ status: 'passed', summary: '已经改好三个文件', log_bytes: bytes.length });
});

it('reads a transcript larger than one round completely before it reports', async () => {
  const { session } = chat();
  main(session.id).launch('tu1');
  meta('a1', 'tu1', { finished: true });
  for (let i = 0; i < 4; i += 1) write('a1', { id: `m${i}`, at: 1000 + i, out: 1, text: '长'.repeat(50_000) });
  // Two rounds of answers, then a last one with nothing but a snapshot in it.
  appendFileSync(agentFile('a1'), `${JSON.stringify({ type: 'api-request' })}\n`);
  let rounds = 0;
  while (runs(session.id)[0].status === 'running' && rounds < 10) { await tracker.poll(); rounds += 1; }
  expect(rounds).toBeGreaterThan(1);
  expect(runs(session.id)[0]).toMatchObject({ requests: 4, output_tokens: 4, status: 'passed', log_bytes: readFileSync(agentFile('a1')).length });
});

it('sends one command over SSH for all subagents of all chats on a host', async () => {
  const { session, host } = chat(true);
  const m = main(session.id);
  for (const n of [1, 2, 3]) {
    m.launch(`tu${n}`);
    meta(`a${n}`, `tu${n}`);
    write(`a${n}`, { id: `m${n}`, at: 1000, out: n, text: "it's 中文" });
  }
  await tracker.poll(host!.id);
  expect(ssh).toHaveLength(1);
  expect(runs(session.id).map((r) => r.output_tokens)).toEqual([1, 2, 3]);
  for (const n of [1, 2, 3]) meta(`a${n}`, `tu${n}`, { finished: true });
  await tracker.poll(host!.id);
  expect(ssh).toHaveLength(2);
  expect(ssh[1]).toContain(`a3) o=${readFileSync(agentFile('a3')).length};;`); // Only what is new.
  expect(runs(session.id).every((r) => r.status === 'passed' && r.summary === "it's 中文")).toBe(true);
});

it('finds the lane by the worktree in the brief, else by the only lane at work', async () => {
  const { session, project } = chat();
  const lane = (n: number, status: 'running' | 'boarded' = 'running') => {
    const t = handle.db.createTask({ project_id: project.id, title: `l${n}`, description: '', status });
    handle.db.db.prepare('UPDATE tasks SET worktree_path = ?, session_id = ?, created_at = ? WHERE id = ?').run(`/wt/lane-${n}`, session.id, T0 - 1000, t.id);
    return t.id;
  };
  const [one, ten] = [lane(1), lane(10)];
  const m = main(session.id);
  m.launch('tu1', 'work in /wt/lane-10/ only');
  m.launch('tu2', '工作树：/wt/lane-1。');
  m.launch('tu3', 'look around');
  handle.db.updateTask(ten, { status: 'boarded' });
  m.launch('tu4', 'look around');
  // Started by the subagent of lane 10, so it works for lane 10.
  meta('a1', 'tu1');
  write('a1', { id: 'm1', at: 1000, tool: ['Agent', { description: 'nested', prompt: 'x' }] });
  await tracker.poll();
  expect(runs(session.id).map((r) => [r.title, r.task_id])).toEqual([
    ['job tu1', ten], ['job tu2', one], ['job tu3', null], ['job tu4', one], ['nested', expect.any(String)],
  ]);
});

it('never shows the tags and summaries Claude Code writes as user messages', () => {
  const said = (content: string, extra: object = {}) => claudeEntries({ type: 'user', message: { role: 'user', content }, ...extra }).map(({ kind, text }) => [kind, text]);
  expect(said('fix how <command-name> is parsed <system-reminder>secret rules</system-reminder>')).toEqual([['task', 'fix how <command-name> is parsed']]);
  expect(said('This session is being continued from a previous conversation that ran out of context. RAW', { isCompactSummary: true })).toEqual([['note', '上下文已压缩，之前的过程只留下摘要']]);
  expect(said('<command-name>/compact</command-name>\n  <command-message>compact</command-message>\n  <command-args>keep it</command-args>')).toEqual([['note', '运行了 /compact keep it']]);
  expect(said('<command-message>review</command-message>')).toEqual([['note', '运行了 review']]);
  expect(said('<local-command-stdout>\u001b[2mCompacted (ctrl+o to see full summary)\u001b[22m</local-command-stdout>')).toEqual([]);
  expect(said('<local-command-stdout>two files</local-command-stdout>')).toEqual([['output', 'two files']]);
  expect(said('<local-command-caveat>Caveat: x</local-command-caveat>')).toEqual([]);
  expect(said('<task-notification>\n<task-id>a</task-id>\n<summary>Agent done</summary>\n</task-notification>')).toEqual([['note', 'Agent done']]);
  expect(said('[Request interrupted by user]')).toEqual([['note', '被中断']]);
  expect(said('<system-reminder>only this</system-reminder>')).toEqual([]);
});

it('serves the log of a run by byte offset', async () => {
  const { session } = chat();
  main(session.id).launch('tu1');
  meta('a1', 'tu1');
  writeFileSync(agentFile('a1'), `${JSON.stringify({ type: 'user', timestamp: new Date(T0).toISOString(), message: { role: 'user', content: '去做这件事' } })}\n${
    JSON.stringify({ type: 'api-request', message: { role: 'user', content: 'snapshot' } })}\n`);
  write('a1', { id: 'm1', at: 1, tool: ['Bash', { command: 'ls\n -la', description: 'list' }] });
  await tracker.poll();
  const [run] = runs(session.id);
  const get = async (after: number | string) => handle.app.inject({ url: `/api/runs/${run.id}/log?after=${after}` });
  const first = (await get(0)).json();
  expect(first.entries).toMatchObject([{ kind: 'task', text: '去做这件事' }, { kind: 'tool', name: 'Bash', text: 'ls -la' }]);
  expect(first).toMatchObject({ done: false, next: readFileSync(agentFile('a1')).length });
  write('a1', { id: 'm2', at: 2, text: '好了' });
  meta('a1', 'tu1', { finished: true });
  await tracker.poll();
  const second = (await get(first.next)).json();
  expect(second).toMatchObject({ entries: [{ kind: 'text', text: '好了' }], done: true });
  expect((await get('-1')).statusCode).toBe(400);
  expect((await handle.app.inject({ url: '/api/runs/run_nope/log' })).statusCode).toBe(404);
  const listed = await handle.app.inject({ url: `/api/runs?sessionId=${run.session_id}` });
  expect(listed.json().runs.map((r: Run) => r.id)).toContain(run.id);
  expect((await handle.app.inject({ url: '/api/runs' })).statusCode).toBe(400);
  rmSync(agentFile('a1'));
  expect((await get(0)).statusCode).toBe(404);
});

it('has a subagent running from the moment it is sent a message, until it has answered', async () => {
  const { session } = chat();
  ctx.markSessionActive(session.id);
  const m = main(session.id);
  m.launch('tu1');
  m.result('tu1', 'Async agent launched successfully.', launched('a1'));
  meta('a1', 'tu1', { finished: true });
  write('a1', { id: 'm1', at: 1000, out: 10, text: '做好了' });
  await tracker.poll();
  m.notice('a1', 'completed', '做好了', 2000);
  await tracker.poll();
  expect(runs(session.id)[0].status).toBe('passed');

  const send = (id: string) => ctx.createRunnerCallbacks(session).onEvent({ kind: 'tool_use', payload: { toolUseId: id, name: 'SendMessage', input: { to: 'a1' } } });
  send('sm1');
  expect(runs(session.id)[0]).toMatchObject({ status: 'running', ended_at: null });
  expect(handle.db.getSession(session.id)!.active_subagents).toBe(1);
  // Its old end turn, its finished mark and the old notice say nothing about the new message.
  await tracker.poll();
  m.notice('a1', 'completed', '做好了', 2000, 'user');
  expect(runs(session.id)[0].status).toBe('running');
  write('a1', { id: 'm2', at: 9000, out: 20, text: '不用改代码' });
  await tracker.poll();
  expect(runs(session.id)[0]).toMatchObject({ status: 'passed', summary: expect.any(String) });
  expect(handle.db.getSession(session.id)!.active_subagents).toBe(0);

  // A message that did not arrive leaves it as it was.
  send('sm2');
  expect(runs(session.id)[0].status).toBe('running');
  ctx.createRunnerCallbacks(session).onEvent({ kind: 'tool_result', payload: { toolUseId: 'sm2', content: 'No agent a1', isError: true } });
  expect(runs(session.id)[0].status).toBe('passed');
});
