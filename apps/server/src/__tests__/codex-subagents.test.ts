// Codex's own subagents, laid out as in a real chat (ses_147a): the main thread
// calls collaboration.spawn_agent three times, and each agent writes a record of
// its own whose first line names the main thread as its parent.

import { execFile } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { SessionEvent } from '@relay/shared';
import { createRelayApp, type RelayAppHandle } from '../app.js';
import { RouteContext } from '../routes/context.js';
import { CodexTranscriptParser } from '../runners/codex-transcript.js';
import { SubagentTracker } from '../runners/subagents.js';

const MAIN = '01a2caad-9466-7b32-8f0c-d3051fffc898';
const AGENTS = {
  pass: { id: '01a2cabf-6456-7ae2-a008-7d4b1fca2e91', nick: 'Planck', call: 'call_pass' },
  member_web: { id: '01a2cabf-77cb-7623-832c-3566c2f0df9c', nick: 'Curie', call: 'call_web' },
  access: { id: '01a2cabf-8dd1-70d1-80bd-f0407ac38ffd', nick: 'Erdos', call: 'call_access' },
} as const;
type Name = keyof typeof AGENTS;
const START = 29;
const T0 = Date.parse('2026-12-31T06:17:50Z');
const SECRET = `gAAAAABrNfONMEG_a9i9ey241X1qg27qMB1LFmIDPymA_pryndAL4cWl3S9K-WIW5VKE`;

let home: string;
let day: string;
let handle: RelayAppHandle;
let ctx: RouteContext;
let tracker: SubagentTracker;
let ssh: string[];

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
  ctx = new RouteContext({ db: handle.db, sse: handle.sse, registry: handle.registry, hookToken: 'x', port: 1, remoteSshOpts: { execFileFn, controlDir: join(home, 'ctl') } });
  tracker = ctx.subagents;
}

beforeEach(async () => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'relay-codex-sub-')));
  vi.stubEnv('HOME', home);
  vi.stubEnv('CODEX_HOME', '');
  day = join(home, '.codex/sessions/2026/12/30');
  mkdirSync(day, { recursive: true });
  ssh = [];
  await boot();
});
afterEach(async () => { tracker.close(); await handle.close(); vi.unstubAllEnvs(); rmSync(home, { recursive: true, force: true }); });

function chat(remote = false) {
  const host = remote ? handle.db.createRemoteHost({ name: 'h', host: 'example.test', username: 'u' }) : null;
  const project = handle.db.createProject({ name: 'p', cwd: `/w/${Math.random()}`, remote_host_id: host?.id });
  const session = handle.db.createSession({
    project_id: project.id, runner_mode: 'native', agent_cli: 'codex', title: 't', cwd: project.cwd, status: 'running',
    claude_session_id: MAIN, remote_host_id: host?.id ?? null,
  });
  return { project, session, host };
}

const at = (ms: number) => new Date(T0 + ms).toISOString();
const rec = (type: string, payload: object, ms: number, ordinal?: number) =>
  `${JSON.stringify({ timestamp: at(ms), ...(ordinal === undefined ? {} : { ordinal }), type, payload })}\n`;
const usage = (input: number, cached: number, write: number, output: number) =>
  ({ input_tokens: input, cached_input_tokens: cached, cache_write_input_tokens: write, output_tokens: output, total_tokens: input + output });

/** The main thread, through the same parser and callbacks as in production. */
function main(sessionId: string) {
  const cb = ctx.createRunnerCallbacks(handle.db.getSession(sessionId)!);
  const parser = new CodexTranscriptParser({ onEvent: (e) => cb.onEvent(e) });
  const call = (id: string, name: string, args: object, ms: number, namespace: string | null = 'collaboration') =>
    parser.parseLine(rec('response_item', { type: 'function_call', name, ...(namespace ? { namespace } : {}), arguments: JSON.stringify(args), call_id: id }, ms).trim());
  const output = (id: string, out: unknown, ms: number) => parser.parseLine(rec('response_item', { type: 'function_call_output', call_id: id, output: out }, ms).trim());
  return {
    spawn: (name: Name, ms = 0) => { call(AGENTS[name].call, 'spawn_agent', { task_name: name, message: SECRET }, ms); output(AGENTS[name].call, JSON.stringify({ task_name: `/root/${name}` }), ms + 50); },
    call, output,
  };
}

const file = (name: Name) => join(day, `rollout-2026-12-30T22-17-50-${AGENTS[name].id}.jsonl`);

/** A subagent's record: its first line, then the parent's history copied over, then its own start. */
function born(name: Name, ms = 100) {
  const a = AGENTS[name];
  const meta = { session_id: MAIN, id: a.id, forked_from_id: MAIN, parent_thread_id: MAIN, timestamp: at(ms), cwd: '/w',
    source: { subagent: { thread_spawn: { parent_thread_id: MAIN, depth: 1, agent_path: `/root/${name}`, agent_nickname: a.nick } } },
    thread_source: 'subagent', agent_nickname: a.nick, agent_path: `/root/${name}`,
    base_instructions: `You are Codex. ${'x'.repeat(40_000)} "id":"not-this"`, subagent_history_start_ordinal: START };
  writeFileSync(file(name), [
    `${JSON.stringify({ timestamp: at(ms), type: 'session_meta', payload: meta })}\n`,
    // Copied from the parent: none of it is the subagent's.
    rec('event_msg', { type: 'task_started' }, ms, 2),
    rec('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: '把这个变成一个HTML吧。' }] }, ms, 7),
    rec('response_item', { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '已转成 HTML' }], phase: 'final_answer' }, ms, 10),
    rec('event_msg', { type: 'token_count', info: { total_token_usage: usage(900_000, 800_000, 1000, 5000) } }, ms, 11),
    rec('event_msg', { type: 'task_complete', last_agent_message: '已转成 HTML' }, ms, 12),
    rec('turn_context', { model: 'ark/gpt-6.2-sol' }, ms, 20),
    // Its own.
    rec('event_msg', { type: 'task_started', turn_attribution: { initiating_agent_path: '/root' } }, ms, START + 1),
    rec('response_item', { type: 'agent_message', author: '/root', recipient: `/root/${name}`, content: [
      { type: 'input_text', text: `Message Type: NEW_TASK\nTask name: /root/${name}\nSender: /root\nPayload:\n` },
      { type: 'encrypted_content', encrypted_content: SECRET }] }, ms, START + 6),
  ].join(''));
}
const own = (name: Name, ordinal: number, ...lines: Array<[string, object, number]>) =>
  appendFileSync(file(name), lines.map(([type, payload, ms], i) => rec(type, payload, ms, ordinal + i)).join(''));
const says = (text: string, phase = 'commentary'): [string, object] => ['response_item', { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }], phase }];
const tokens = (input: number, cached: number, write: number, output: number): [string, object] => ['event_msg', { type: 'token_count', info: { total_token_usage: usage(input, cached, write, output) } }];

const runs = (sessionId: string) => handle.db.flow.listRuns({ sessionId }).filter((r) => r.kind === 'subagent');
const byName = (sessionId: string, name: Name) => runs(sessionId).find((r) => r.external_id === AGENTS[name].id)!;

function threeAgents(remote = false) {
  const c = chat(remote);
  const m = main(c.session.id);
  // The main thread's own record and one of another chat are in the same folder.
  writeFileSync(join(day, `rollout-2026-12-30T21-58-23-${MAIN}.jsonl`), rec('session_meta', { id: MAIN, source: 'vscode' }, -60_000));
  writeFileSync(join(day, 'rollout-2026-12-30T22-00-00-01a2cab0-0000-7000-8000-000000000000.jsonl'),
    `${JSON.stringify({ type: 'session_meta', payload: { id: '01a2cab0-0000-7000-8000-000000000000', parent_thread_id: '01a2ffff-0000-7000-8000-000000000000', agent_path: '/root/other' } })}\n`);
  for (const [i, name] of (['pass', 'member_web', 'access'] as Name[]).entries()) {
    m.spawn(name, i * 5000);
    born(name, i * 5000 + 100);
  }
  own('pass', 37, [...says('我先按清单核对第 1–7 项的实现与测试，这轮不改代码。'), 5000], [...tokens(21_449, 0, 20_682, 184), 6000]);
  own('member_web', 40, [...says('先看用户网页 8–14 项。'), 6000]);
  own('access', 38, [...says('我会复核第 15–21 项。'), 11_000], [...tokens(30_000, 10_000, 5000, 300), 12_000]);
  return { ...c, m };
}

it('shows each Codex subagent as a subtask, named by its path and nickname, without the encrypted task', async () => {
  const { session } = threeAgents();
  expect(runs(session.id).map((r) => [r.title, r.status, r.agent, r.tool_use_id])).toEqual([
    ['pass', 'running', 'codex', 'call_pass'], ['member_web', 'running', 'codex', 'call_web'], ['access', 'running', 'codex', 'call_access'],
  ]);
  expect(handle.db.getSession(session.id)!.active_subagents).toBe(3);
  await tracker.poll();

  const pass = byName(session.id, 'pass');
  expect(pass).toMatchObject({
    title: 'pass · Planck：我先按清单核对第 1–7 项的实现与测试，这轮不改代码。', status: 'running', log_ref: file('pass'), model: 'ark/gpt-6.2-sol',
    // Only its own usage; the history copied from the parent was paid for there.
    input_tokens: 21_449 - 20_682, cache_read_tokens: 0, cache_write_tokens: 20_682, output_tokens: 184, requests: 1,
  });
  expect(byName(session.id, 'member_web')).toMatchObject({ title: 'member_web · Curie：先看用户网页 8–14 项。', status: 'running', output_tokens: 0 });
  expect(byName(session.id, 'access')).toMatchObject({ title: 'access · Erdos：我会复核第 15–21 项。', cache_read_tokens: 10_000, input_tokens: 15_000 });
  expect(runs(session.id)).toHaveLength(3); // Not the main thread, not another chat's agent.
  expect(JSON.stringify(runs(session.id))).not.toContain('gAAAA');
  expect(JSON.stringify(handle.db.listEvents(session.id))).not.toContain('gAAAA');
  expect(handle.db.getSession(session.id)!.total_output_tokens).toBe(184 + 300);

  // Codex writes the end of a turn: no waiting for silence.
  own('pass', 50, [...says('第 1–7 项都有测试覆盖，2 项要真机确认。', 'final_answer'), 60_000],
    [...tokens(48_024, 20_682, 26_572, 310), 60_100], ['event_msg', { type: 'task_complete', last_agent_message: '第 1–7 项都有测试覆盖，2 项要真机确认。' }, 60_200]);
  own('access', 60, ['event_msg', { type: 'turn_aborted', reason: 'interrupted' }, 61_000]);
  await tracker.poll();
  expect(byName(session.id, 'pass')).toMatchObject({
    status: 'passed', summary: '第 1–7 项都有测试覆盖，2 项要真机确认。', ended_at: T0 + 60_200, output_tokens: 310, requests: 2,
    // The title keeps its first words.
    title: 'pass · Planck：我先按清单核对第 1–7 项的实现与测试，这轮不改代码。',
  });
  expect(byName(session.id, 'access')).toMatchObject({ status: 'interrupted', ended_at: T0 + 61_000 });
  expect(handle.db.getSession(session.id)!.active_subagents).toBe(1);
  expect(handle.db.getSession(session.id)!.total_output_tokens).toBe(310 + 300);
});

it('takes a task Codex wrote in plain text, and finds an agent nobody saw being started', async () => {
  const { session } = chat();
  born('pass');
  appendFileSync(file('pass'), rec('response_item', { type: 'agent_message', content: [{ type: 'input_text', text: 'Message Type: NEW_TASK\nTask name: /root/pass\nSender: /root\nPayload:\n核对 Pass 的 1–7 项' }] }, 200, START + 7));
  tracker.scan(session.id);
  await tracker.poll();
  expect(runs(session.id)).toMatchObject([{ title: 'pass · Planck：核对 Pass 的 1–7 项', status: 'running', external_id: AGENTS.pass.id }]);
});

it('puts send_message and waiting under the agent, never as tools of their own, and follows it back to work', async () => {
  const { session, m } = threeAgents();
  await tracker.poll();
  own('member_web', 50, ['event_msg', { type: 'task_complete', last_agent_message: '网页 8–14 项核对完了。' }, 20_000]);
  await tracker.poll();
  expect(byName(session.id, 'member_web')).toMatchObject({ status: 'passed', summary: '网页 8–14 项核对完了。' });

  m.call('call_send', 'send_message', { target: 'member_web', message: SECRET }, 30_000);
  m.output('call_send', '', 30_010);
  m.call('call_wait', 'wait_agent', { targets: ['/root/member_web'], timeout_ms: 600000 }, 30_100);
  m.output('call_wait', 'member_web: running', 30_200);
  m.call('call_list', 'list_agents', {}, 30_300);
  m.output('call_list', '3 agents', 30_400);
  m.call('call_cell', 'wait', { cell_id: '7', yield_time_ms: 1000 }, 30_500, null); // The code cell's own wait.
  const events = handle.db.listEvents(session.id).filter((e) => e.kind === 'tool_use' || e.kind === 'tool_result');
  const shown = (e: SessionEvent) => [e.kind, (e.payload as { name?: string }).name ?? (e.payload as { toolUseId: string }).toolUseId, e.parent_tool_use_id];
  expect(events.filter((e) => e.created_at >= T0 + 30_000).map(shown)).toEqual([
    ['tool_use', 'SendMessage', 'call_web'], ['tool_result', 'call_send', 'call_web'],
    ['tool_use', 'wait_agent', 'call_web'], ['tool_result', 'call_wait', 'call_web'],
    ['tool_use', 'wait', null],
  ]);
  expect(events.find((e) => (e.payload as { name?: string }).name === 'SendMessage')!.payload).toMatchObject({ input: { to: 'member_web', kind: 'send_message' } });

  own('member_web', 51, ['event_msg', { type: 'task_started' }, 31_000]);
  await tracker.poll();
  expect(byName(session.id, 'member_web')).toMatchObject({ status: 'running', ended_at: null, summary: null });
  own('member_web', 52, [...says('收到，再看第 12 项。'), 32_000]);
  await tracker.poll();
  expect(byName(session.id, 'member_web')).toMatchObject({ status: 'running', ended_at: null, summary: '收到，再看第 12 项。' });
  own('member_web', 53, ['event_msg', { type: 'task_complete', last_agent_message: '第 12 项也没问题。' }, 40_000]);
  await tracker.poll();
  expect(byName(session.id, 'member_web')).toMatchObject({ status: 'passed', summary: '第 12 项也没问题。' });
});

it('goes on after a restart without counting anything twice', async () => {
  const { session } = threeAgents();
  await tracker.poll();
  tracker.close();
  await handle.close();

  own('pass', 50, [...tokens(48_024, 20_682, 26_572, 310), 60_100], ['event_msg', { type: 'task_complete', last_agent_message: '好了' }, 60_200]);
  await boot();
  tracker.resume();
  await tracker.poll();
  expect(byName(session.id, 'pass')).toMatchObject({ status: 'passed', summary: '好了', output_tokens: 310, requests: 2 });
  expect(byName(session.id, 'access')).toMatchObject({ status: 'running', output_tokens: 300 });
  expect(handle.db.getSession(session.id)!.total_output_tokens).toBe(310 + 300);
  tracker.scan(session.id);
  await tracker.poll();
  expect(handle.db.getSession(session.id)!.total_output_tokens).toBe(310 + 300);
  expect(runs(session.id)).toHaveLength(3);
});

it('finds and follows them on an SSH executor, all in one command per round', async () => {
  const { session, host } = threeAgents(true);
  await tracker.poll(host!.id);
  expect(ssh).toHaveLength(1);
  expect(runs(session.id).map((r) => r.title.split('：')[0])).toEqual(['pass · Planck', 'member_web · Curie', 'access · Erdos']);
  own('pass', 50, ['event_msg', { type: 'task_complete', last_agent_message: '好了' }, 60_200]);
  await tracker.poll(host!.id);
  expect(ssh).toHaveLength(2);
  expect(ssh[1]).not.toContain('find '); // Only the records it already knows.
  expect(ssh[1]).toContain(`o=${readFileSync(file('access')).length}`);
  expect(byName(session.id, 'pass').status).toBe('passed');
});

it('stops them with the chat', async () => {
  const { session } = threeAgents();
  ctx.markSessionActive(session.id);
  await tracker.poll();
  ctx.markSessionInactive(session.id);
  handle.db.updateSession(session.id, { status: 'interrupted' });
  vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 11_000 });
  try { await tracker.poll(); } finally { vi.useRealTimers(); }
  expect(runs(session.id).map((r) => r.status)).toEqual(['interrupted', 'interrupted', 'interrupted']);
  expect(handle.db.getSession(session.id)!.active_subagents).toBe(0);
});

it('serves the log of a Codex subagent without the history it was given', async () => {
  const { session } = threeAgents();
  await tracker.poll();
  const run = byName(session.id, 'pass');
  const log = (await handle.app.inject({ url: `/api/runs/${run.id}/log?after=0` })).json();
  expect(log.entries.map((e: { kind: string; text: string }) => [e.kind, e.text])).toEqual([
    ['note', '收到 /root 的新任务（内容已加密）'],
    ['text', '我先按清单核对第 1–7 项的实现与测试，这轮不改代码。'],
  ]);
  expect(log.done).toBe(false);
});

it('tells two agents started under the same name apart', async () => {
  const { session, m } = threeAgents();
  await tracker.poll();
  own('pass', 50, ['event_msg', { type: 'task_complete', last_agent_message: '第一轮好了' }, 20_000]);
  await tracker.poll();
  // A second "pass", with a record of its own.
  m.call('call_pass2', 'spawn_agent', { task_name: 'pass', message: SECRET }, 30_000);
  const second = '01a2cacc-0000-7000-8000-000000000002';
  writeFileSync(join(day, `rollout-2026-12-30T22-30-00-${second}.jsonl`), `${JSON.stringify({ timestamp: at(30_100), type: 'session_meta', payload: {
    id: second, parent_thread_id: MAIN, agent_path: '/root/pass', agent_nickname: 'Noether', subagent_history_start_ordinal: 0 } })}\n${
    rec('event_msg', { type: 'task_started' }, 30_200, 1)}${rec('response_item', { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '第二轮开始' }] }, 30_300, 2)}`);
  await tracker.poll();
  expect(runs(session.id).filter((r) => r.title.startsWith('pass')).map((r) => [r.tool_use_id, r.external_id, r.status, r.title])).toEqual([
    ['call_pass', AGENTS.pass.id, 'passed', 'pass · Planck：我先按清单核对第 1–7 项的实现与测试，这轮不改代码。'],
    ['call_pass2', second, 'running', 'pass · Noether：第二轮开始'],
  ]);
});

it('updates one record when a wake and its terminal result arrive between polls, including after restart', async () => {
  const { session, m } = threeAgents();
  await tracker.poll();
  const id = byName(session.id, 'pass').id;
  own('pass', 50, ['event_msg', { type: 'task_complete', last_agent_message: '旧结果' }, 20_000]);
  await tracker.poll();
  expect(byName(session.id, 'pass')).toMatchObject({ id, status: 'passed', summary: '旧结果' });
  m.call('send_again', 'send_message', { target: 'pass', message: SECRET }, 20_010);
  own('pass', 51, ['event_msg', { type: 'task_started' }, 20_020],
    ['event_msg', { type: 'error', message: 'retryable', will_retry: true }, 20_030],
    ['response_item', { type: 'function_call', name: 'shell_command', arguments: '{"command":"npm test"}' }, 20_040]);
  await tracker.poll();
  expect(byName(session.id, 'pass')).toMatchObject({ id, status: 'running', summary: 'Bash npm test', ended_at: null });
  own('pass', 54, ['event_msg', { type: 'error', message: 'provider unavailable' }, 20_050],
    ['event_msg', { type: 'task_complete', last_agent_message: '不应采用' }, 20_060],
    [...tokens(48_024, 20_682, 26_572, 310), 20_070]);
  await tracker.poll();
  expect(byName(session.id, 'pass')).toMatchObject({ id, status: 'failed', summary: 'provider unavailable', ended_at: T0 + 20_050 });
  const log = (await handle.app.inject({ url: `/api/runs/${id}/log?after=0` })).json();
  expect(log.entries).toEqual(expect.arrayContaining([
    expect.objectContaining({ kind: 'note', text: 'Codex 出错：provider unavailable' }),
  ]));
  expect(log.done).toBe(true);

  m.call('send_fast', 'send_message', { target: 'pass', message: SECRET }, 20_080);
  own('pass', 57, ['event_msg', { type: 'task_started' }, 20_090],
    ['event_msg', { type: 'task_complete', last_agent_message: '续跑结果' }, 20_100]);
  tracker.close();
  await handle.close();
  await boot();
  tracker.resume();
  await tracker.poll();
  expect(byName(session.id, 'pass')).toMatchObject({ id, status: 'passed', summary: '续跑结果', ended_at: T0 + 20_100 });
  expect(runs(session.id)).toHaveLength(3);
  expect(handle.db.getSession(session.id)?.total_output_tokens).toBe(310 + 300);
});

it('distinguishes a failed spawn, an unconfirmed spawn, and a confirmed one with missing logs', async () => {
  const { session } = chat();
  ctx.markSessionActive(session.id);
  const m = main(session.id);
  m.call('failed_spawn', 'spawn_agent', { task_name: 'failed', message: SECRET }, 0);
  m.output('failed_spawn', { success: false, content: 'too many agents' }, 1);
  m.call('uncertain_spawn', 'spawn_agent', { task_name: 'uncertain', message: SECRET }, 10);
  m.spawn('pass', 100);
  const launched = handle.db.flow.findRun(session.id, 'call_pass')!;
  expect(runs(session.id).map(r => [r.tool_use_id, r.status])).toEqual([
    ['failed_spawn', 'failed'], ['uncertain_spawn', 'waiting'], ['call_pass', 'running'],
  ]);

  vi.useFakeTimers({ toFake: ['Date'], now: T0 + 6 * 60_000 });
  try {
    await tracker.poll();
    expect(handle.db.flow.getRun(launched.id)).toMatchObject({ status: 'waiting', ended_at: null, summary: expect.stringContaining('没有足够') });
    expect(handle.db.flow.findRun(session.id, 'failed_spawn')).toMatchObject({ status: 'failed', summary: 'too many agents' });
    expect(handle.db.getSession(session.id)?.active_subagents).toBe(0);
    // The record turns up after the waiting window: bind it to the same run.
    born('pass', 200);
    vi.setSystemTime(T0 + 7 * 60_000);
    await tracker.poll();
    expect(byName(session.id, 'pass')).toMatchObject({ id: launched.id, status: 'running' });
    expect(runs(session.id)).toHaveLength(3);
  } finally { vi.useRealTimers(); }
});

it('binds a discovered record to the parent call even if that call is replayed later', async () => {
  const { session } = chat();
  born('pass');
  tracker.scan(session.id);
  await tracker.poll();
  const saved = byName(session.id, 'pass');
  expect(saved.tool_use_id).toBe(`codex-${AGENTS.pass.id}`);
  main(session.id).spawn('pass');
  await tracker.poll();
  expect(runs(session.id)).toMatchObject([{ id: saved.id, tool_use_id: 'call_pass', status: 'running' }]);
});

it('does not revive a silent child on a rescan with only trailing usage; a new turn can recover it', async () => {
  const clock = Date.now();
  const { session } = chat();
  ctx.markSessionActive(session.id);
  main(session.id).spawn('pass');
  born('pass');
  const skew = clock - T0;
  own('pass', 45, ['event_msg', { type: 'task_started' }, skew], [...says('working'), skew + 1]);
  await tracker.poll();
  const saved = byName(session.id, 'pass');
  expect(saved).toMatchObject({ status: 'running', summary: 'working' });
  vi.useFakeTimers({ toFake: ['Date'], now: clock + 11 * 60_000 });
  try {
    await tracker.poll();
    expect(byName(session.id, 'pass')).toMatchObject({ id: saved.id, status: 'waiting', ended_at: null });
    own('pass', 47, [...tokens(100, 0, 0, 10), skew + 11 * 60_000]);
    tracker.scan(session.id);
    await tracker.poll();
    expect(byName(session.id, 'pass')).toMatchObject({ id: saved.id, status: 'waiting', output_tokens: 10 });
    own('pass', 48, ['event_msg', { type: 'task_started' }, skew + 11 * 60_000 + 10]);
    tracker.scan(session.id);
    await tracker.poll();
    expect(byName(session.id, 'pass')).toMatchObject({ id: saved.id, status: 'running', summary: null });
  } finally { vi.useRealTimers(); }
});
