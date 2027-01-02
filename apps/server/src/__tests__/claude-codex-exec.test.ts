// Codex started by a Claude chat in its own shell (`codex exec`, mostly with
// nohup): a real process called codex keeps its record open, as the CLI does.

import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync, constants, copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { createRelayApp, type RelayAppHandle } from '../app.js';
import { RouteContext } from '../routes/context.js';
import { plainExec } from '../runners/transcript-files.js';
import { readRunLog } from '../runners/run-log.js';
import { ClaudeTranscriptParser } from '../runners/transcript-parser.js';

const CLAUDE = 'c1a0de00-0000-4000-8000-00000000e8ec';
const ONE = '01a2d22e-62d9-7872-a3a3-5917c50e5add';
const TWO = '01a2d22e-62cf-7212-84b4-d9c0c7338497';
const COMMAND = 'for b in b3 b4; do (nohup codex exec -s workspace-write - < $b.txt > $b.log 2>&1 &); done';
let home: string;
let day: string;
let handle: RelayAppHandle;
let ctx: RouteContext;
let now: number;
const started: ChildProcess[] = [];

// A copy, because a link would run under the name "node".
const bin = mkdtempSync(join(tmpdir(), 'relay-exec-bin-'));
beforeAll(() => copyFileSync(process.execPath, join(bin, 'codex'), constants.COPYFILE_FICLONE));
afterAll(() => rmSync(bin, { recursive: true, force: true }));

async function boot() {
  handle = await createRelayApp({ dbPath: join(home, 'db.sqlite'), useMockNative: true, seedDefaultProject: false, startCron: false, autoRegisterApiSdk: false });
  ctx = new RouteContext({ db: handle.db, sse: handle.sse, registry: handle.registry, hookToken: 'x', port: 1 });
}
beforeEach(async () => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'relay-exec-')));
  vi.stubEnv('HOME', home);
  day = join(home, '.codex/sessions/2027/01/01');
  mkdirSync(day, { recursive: true });
  now = Date.now();
  await boot();
});
afterEach(async () => {
  vi.restoreAllMocks();
  for (const p of started.splice(0)) p.kill('SIGKILL');
  ctx.subagents.close(); await handle.close(); vi.unstubAllEnvs(); rmSync(home, { recursive: true, force: true });
});

const file = (id: string) => join(day, `rollout-2027-01-01T08-56-25-${id}.jsonl`);
const write = (id: string, ...lines: Array<[string, object]>) =>
  appendFileSync(file(id), lines.map(([type, payload]) => `${JSON.stringify({ timestamp: new Date(now += 10).toISOString(), type, payload })}\n`).join(''));
const says = (text: string): [string, object] => ['response_item', { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }];
const over = (text: string): [string, object] => ['event_msg', { type: 'task_complete', last_agent_message: text }];

/** A Codex at work on a record. */
async function codex(id: string, { chat = CLAUDE, source = 'exec' as unknown, cwd = '/w', task = '你是验收执行者，批次 b3。\n先读规则。' } = {}) {
  write(id, ['session_meta', { id, cwd, originator: 'codex_exec', source, base_instructions: `"source":"exec" ${'x'.repeat(30_000)}` }],
    ['event_msg', { type: 'task_started' }], ['turn_context', { model: 'gpt-6.2-sol', cwd }],
    ['response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context>…' }] }],
    ['event_msg', { type: 'user_message', message: task }], says('先看规则'),
    ['event_msg', { type: 'token_count', info: { total_token_usage: { input_tokens: 1000, cached_input_tokens: 600, cache_write_input_tokens: 0, output_tokens: 50, total_tokens: 1050 } } }]);
  const p = spawn(join(bin, 'codex'), ['-e', 'fs.openSync(process.argv[1], "a"); console.log("up"); setInterval(() => {}, 1e6)', file(id)],
    { env: { PATH: process.env.PATH, CLAUDE_CODE_SESSION_ID: chat }, stdio: ['ignore', 'pipe', 'inherit'] });
  started.push(p);
  await once(p.stdout!, 'data');
  return async () => { p.kill('SIGKILL'); await once(p, 'exit'); };
}

function chat() {
  const project = handle.db.createProject({ name: 'p', cwd: '/w' });
  const session = handle.db.createSession({ project_id: project.id, runner_mode: 'native', title: 't', cwd: '/w', status: 'running', claude_session_id: CLAUDE });
  ctx.markSessionActive(session.id);
  return { project, session };
}
let calls = 0;
function bash(sessionId: string, command: string) {
  const parser = new ClaudeTranscriptParser({ sessionId }, ctx.createRunnerCallbacks(handle.db.getSession(sessionId)!));
  parser.parseLine(JSON.stringify({ type: 'assistant', timestamp: new Date().toISOString(), message: { id: `m${calls += 1}`, role: 'assistant', stop_reason: 'tool_use',
    content: [{ type: 'tool_use', id: `tu${calls}`, name: 'Bash', input: { command } }] } }));
}
const runs = (sessionId: string) => handle.db.flow.listRuns({ sessionId }).sort((a, b) => a.started_at - b.started_at);
const active = (sessionId: string) => handle.db.getSession(sessionId)!.active_subagents;
const later = (ms: number) => vi.spyOn(Date, 'now').mockReturnValue(new Date().getTime() + ms);

it('shows each codex exec of a Claude chat as a subtask until its record says it is done', async () => {
  const { session } = chat();
  await ctx.subagents.poll();
  expect(await ctx.subagents.poll()).not.toBe(30_000); // No Codex, so nobody keeps looking for one.
  bash(session.id, COMMAND);
  await codex(ONE);
  await codex(TWO, { task: '批次 b4' });
  await codex('01a2d22e-0000-7000-8000-000000000001', { chat: 'c1a0de00-0000-4000-8000-00000000ffff' }); // Another chat's.
  await codex('01a2d22e-0000-7000-8000-000000000002', { source: { subagent: {} } });
  expect(await ctx.subagents.poll()).toBe(4000);
  expect(runs(session.id)).toMatchObject([
    { kind: 'subagent', agent: 'codex', status: 'running', title: 'Codex：你是验收执行者，批次 b3。', external_id: ONE, log_ref: file(ONE), model: 'gpt-6.2-sol', input_tokens: 400, cache_read_tokens: 600, output_tokens: 50, summary: '先看规则' },
    { kind: 'subagent', agent: 'codex', status: 'running', title: 'Codex：批次 b4', external_id: TWO },
  ]);
  expect(active(session.id)).toBe(2);

  write(ONE, says('好了'), over('9 条都验完了'));
  await ctx.subagents.poll();
  expect(runs(session.id)).toMatchObject([{ status: 'passed', summary: '9 条都验完了', ended_at: now }, { status: 'running' }]);
  expect(active(session.id)).toBe(1);
  const log = await readRunLog(plainExec(null), runs(session.id)[0], 0);
  expect(log!.entries.map((e) => e.text)).toEqual(expect.arrayContaining(['先看规则', '好了']));
  await ctx.subagents.poll();
  expect(runs(session.id)).toHaveLength(2);
  // 1.8 s alone, 3.6 s with the whole suite running: too close to the 5 s a test gets by default.
}, 20_000);

it('calls it interrupted once the process is gone without a word, not while it is only silent', async () => {
  const { session } = chat();
  bash(session.id, COMMAND);
  const kill = await codex(ONE);
  await ctx.subagents.poll();
  later(15 * 60_000);
  await ctx.subagents.poll();
  expect(runs(session.id)).toMatchObject([{ status: 'running' }]);
  await kill();
  await ctx.subagents.poll();
  expect(runs(session.id)).toMatchObject([{ status: 'running' }]); // The last lines may have just come.
  later(16 * 60_000);
  await ctx.subagents.poll();
  expect(runs(session.id)).toMatchObject([{ status: 'interrupted' }]);
  expect(active(session.id)).toBe(0);
});

it('follows it past the end of the chat and a restart, without counting anything twice', async () => {
  const { session, project } = chat();
  bash(session.id, COMMAND);
  const kill = await codex(ONE);
  await ctx.subagents.poll();
  const spent = () => handle.db.getInsightsToday(project.id).breakdown.subagentTokens;
  expect(spent()).toBe(1050);
  ctx.markSessionInactive(session.id);
  await ctx.subagents.leave(handle.db.getSession(session.id)!);
  handle.db.updateSession(session.id, { claude_session_id: 'c1a0de00-0000-4000-8000-00000000aaaa' });
  later(60_000);
  await ctx.subagents.poll();
  expect(runs(session.id)).toMatchObject([{ status: 'running' }]);

  ctx.subagents.close(); await handle.close();
  await boot();
  ctx.subagents.resume();
  await ctx.subagents.poll();
  expect(runs(session.id)).toMatchObject([{ status: 'running', requests: 1 }]);
  expect(spent()).toBe(1050);
  write(ONE, over('完'));
  await kill();
  await ctx.subagents.poll();
  expect(runs(session.id)).toMatchObject([{ status: 'passed', summary: '完' }]);
  expect(await ctx.subagents.poll()).toBeNull();
});

it('finds one that a script starts much later, and puts it under the lane it works in', async () => {
  const { session, project } = chat();
  const lane = handle.db.createTask({ project_id: project.id, title: 'lane', description: '', status: 'running' });
  handle.db.db.prepare('UPDATE tasks SET worktree_path = ? WHERE id = ?').run('/w/.relay/lane-1', lane.id);
  bash(session.id, 'until [ -s done ]; do sleep 5; done; codex exec - < p.txt');
  await ctx.subagents.poll();
  later(20 * 60_000);
  expect(await ctx.subagents.poll()).toBe(30_000);
  await codex(ONE, { cwd: '/w/.relay/lane-1' });
  later(21 * 60_000);
  await ctx.subagents.poll();
  expect(runs(session.id)).toMatchObject([{ external_id: ONE, task_id: lane.id, status: 'running' }]);
});
