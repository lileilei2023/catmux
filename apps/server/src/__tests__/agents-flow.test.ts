// Codex and Antigravity chats split, record and build requirements as Claude's do.

import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { BUILTIN_PIPELINES, canPlan, flowNote, RELAY_OUT_NOTE, withFlowNote, type AgentCli, type HomeEntry } from '@relay/shared';
import { createNativeCliObserverRunner } from '../runners/native/index.js';
import { CodexTranscriptParser, codexStatusCallbacks } from '../runners/codex-transcript.js';
import { AgyTranscriptParser } from '../runners/agy-transcript.js';
import { RouteContext } from '../routes/context.js';
import { splitKnown } from '../scheduler/known.js';
import { done, plan, report, world, type World } from './flow-world.js';

let w: World;
afterEach(async () => { await w?.close(); });

const open = async (agent_cli: AgentCli, more: object = {}) =>
  (await w.post('/api/sessions', { project_id: w.projectId, agent_cli, ...more })).json().session.id as string;
const item = (title: string, lane = 'A') => ({ title, accept: ['能用'], lane });

describe.each(['claude', 'codex', 'agy'] as const)('a chat with %s', (agent) => {
  it('gets the note by the same rules as Claude', async () => {
    w = await world();
    const id = await open(agent, { prompt: '先看看', flow: 'auto' });
    const last = () => w.chat.to(id).at(-1)!;
    expect(last()).toBe(withFlowNote('先看看', 'auto', agent));
    expect(last()).toContain('relay-plan');
    const send = async (text: string, flow: string) => { await w.post(`/api/sessions/${id}/messages`, { text, flow }); return last(); };
    expect(await send('改成蓝色', 'auto')).toBe('改成蓝色');
    expect(await send('只聊聊', 'plain')).toBe(withFlowNote('只聊聊', 'plain', agent));
    expect(await send('改成红色', 'train')).toBe(withFlowNote('改成红色', 'train', agent));
    expect(w.db.listEvents(id).filter((x) => x.kind === 'user').map((x) => [x.payload.text, x.payload.flow]))
      .toEqual([['先看看', 'auto'], ['改成蓝色', undefined], ['只聊聊', 'plain'], ['改成红色', 'train']]);
  });

  it('records what it splits, once, builds it as a lane and boards', async () => {
    w = await world();
    const id = await open(agent, { prompt: '改两处', flow: 'train' });
    const seen: string[] = [];
    w.handle.sse.listen((e) => { if (e.type === 'item') seen.push(e.data.title); });
    const list = plan([item('改颜色'), item('加文件栏')]);
    // Said while it works, and again at the end.
    w.chat.mutter(id, list);
    w.chat.say(id, list);
    await w.wait(() => w.chat.to(id).length === 2);
    expect(w.items().map((x) => [x.title, x.session_id])).toEqual([['改颜色', id], ['加文件栏', id]]);
    expect(seen).toContain('改颜色');
    expect(w.notes(id).join()).not.toContain('没有登记');
    const { entries } = await w.get(`/api/home?projectId=${w.projectId}`) as { entries: HomeEntry[] };
    expect(entries.map((x) => [x.item.title, x.builder?.agent])).toEqual(expect.arrayContaining([['改颜色', agent], ['加文件栏', agent]]));

    // And once more in a later turn: nothing new, and the lane goes on.
    w.chat.say(id, list);
    await w.wait(() => w.notes(id).at(-1)!.includes('没有重复登记'));
    expect(w.items()).toHaveLength(2);
    expect(w.lanes()).toHaveLength(1);

    w.commit(w.lane('A'), 'a.txt', 'x\n', 1);
    w.commit(w.lane('A'), 'b.txt', 'x\n', 2);
    w.chat.say(id, report(done(1, 2)));
    await w.wait(() => w.lane('A').status === 'boarded');
    expect(w.items().map((x) => x.status)).toEqual(['ready', 'ready']);
  });

  it('takes requirements of the pool: those that came from it, and those it is given', async () => {
    w = await world();
    const id = await open(agent);
    const own = w.flow.createItem({ project_id: w.projectId, title: '它提的', session_id: id, source: 'chat' });
    const back = await w.post('/api/items/start', { ids: [own.id] });
    expect(back.statusCode).toBe(202);
    await w.wait(() => w.chat.to(id).length === 1);
    expect(w.chat.to(id)[0]).toContain('#1 它提的');
    expect(w.lanes()[0].session_id).toBe(id);
    expect(w.db.listSessions({ projectId: w.projectId })).toHaveLength(1);

    const other = await open(agent);
    const loose = w.flow.createItem({ project_id: w.projectId, title: '手动记的' });
    expect((await w.post('/api/items/start', { ids: [loose.id], session_id: other })).statusCode).toBe(202);
    await w.wait(() => w.chat.to(other).length === 1);
    expect(w.chat.to(other)[0]).toContain('#2 手动记的');
  });

  it('is refused elsewhere than in the project folder', async () => {
    w = await world();
    const res = await w.post('/api/sessions', { project_id: w.projectId, agent_cli: agent, cwd: tmpdir(), prompt: '改', flow: 'train' });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toContain('目录与项目不同');
  });

});

describe.each(['codex', 'agy'] as const)('the %s transcript', (agent) => {
  it('records the reply with the list when the turn ends', async () => {
    w = await world();
    const ctx = new RouteContext({ db: w.db, sse: w.handle.sse, registry: w.handle.registry, hookToken: 'x', port: 1 });
    ctx.attachScheduler(w.handle.orchestrator, w.handle.cronScheduler, w.handle.engine);
    const session = w.db.getSession(await open(agent))!;
    const cb = codexStatusCallbacks(ctx.createRunnerCallbacks(session), () => true, false);
    const at = new Date().toISOString();
    const text = plan([item('从记录里读到')]);
    const lines = agent === 'codex' ? [
      { timestamp: at, type: 'event_msg', payload: { type: 'task_started' } },
      { timestamp: at, type: 'response_item', payload: { type: 'message', id: 'm', role: 'assistant', content: [{ type: 'output_text', text }], phase: 'final_answer' } },
      { timestamp: at, type: 'event_msg', payload: { type: 'task_complete' } },
    ] : [
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: at, content: '<USER_REQUEST>\n改\n</USER_REQUEST>' },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: at, content: text },
    ];
    const parser = agent === 'codex' ? new CodexTranscriptParser(cb) : new AgyTranscriptParser(cb);
    for (const line of lines) parser.parseLine(JSON.stringify(line));
    await w.wait(() => w.items().length === 1);
    expect(w.items()[0]).toMatchObject({ title: '从记录里读到', session_id: session.id });
  });
});

it('uses Codex progress and explicit reports, not an idle CLI, to board a lane', async () => {
  w = await world();
  const id = await open('codex', { prompt: '改颜色', flow: 'train' });
  const ctx = new RouteContext({ db: w.db, sse: w.handle.sse, registry: w.handle.registry, hookToken: 'x', port: 1 });
  ctx.attachScheduler(w.handle.orchestrator, w.handle.cronScheduler, w.handle.engine);
  const callbacks = ctx.createRunnerCallbacks(w.db.getSession(id)!);
  const notices: string[] = [];
  const cb = codexStatusCallbacks(callbacks, () => true, false);
  const parser = new CodexTranscriptParser({ ...cb, onTurnEnd: (end) => { notices.push(end.kind); cb.onTurnEnd?.(end); } });
  const send = (type: string, payload: object) => parser.parseLine(JSON.stringify({ type, payload }));
  const event = (type: string, extra: object = {}) => send('event_msg', { type, ...extra });
  const reply = (id: string, text: string, phase: string) =>
    send('response_item', { type: 'message', role: 'assistant', id, phase, content: [{ type: 'output_text', text }] });
  event('task_started');
  reply('plan', plan([item('改颜色')]), 'final_answer');
  event('task_complete');
  await w.wait(() => w.chat.to(id).length === 2);
  w.commit(w.lane('A'), 'color.txt', 'blue\n', 1);
  event('task_started');
  reply('progress', '正在验证', 'commentary');
  expect(w.db.getSession(id)?.status).toBe('running');
  expect(w.db.listEvents(id).at(-1)).toMatchObject({ kind: 'assistant', payload: { text: '正在验证' } });
  event('turn_aborted', { reason: 'interrupted' });
  event('task_complete');
  event('task_started');
  event('error', { message: 'stream disconnected' });
  event('task_complete');
  expect(w.db.getSession(id)?.status).toBe('idle');
  expect(w.db.listEvents(id).filter((e) => e.kind === 'system').map((e) => e.payload.code))
    .toEqual(expect.arrayContaining(['codex_turn_aborted', 'codex_turn_error']));
  expect(w.lane('A').status).not.toBe('boarded');
  event('task_started');
  reply('report', report(done(1)), 'final_answer');
  event('task_complete');
  await w.wait(() => w.lane('A').status === 'boarded');
  expect(notices).toEqual(['complete', 'aborted', 'error', 'complete']);
}, 20_000);

it.each(['codex', 'agy'] as const)('a review by a chat with %s reaches its lane', async (agent) => {
  w = await world();
  const { lane, train } = structuredClone(BUILTIN_PIPELINES.find((x) => x.id === 'builtin:train')!);
  lane.splice(3, 0, { kind: 'review', on: true, agent: 'same' });
  const made = w.flow.createPipeline(w.projectId, { name: '带审查', description: '', lane, train });
  w.db.updateProject(w.projectId, { pipeline_id: made.id });
  const id = await open(agent, { prompt: '改', flow: 'train' });
  w.chat.say(id, plan([item('改颜色')]));
  await w.wait(() => w.chat.to(id).length === 2);
  w.commit(w.lane('A'), 'a.txt', 'x\n', 1);
  w.chat.say(id, report(done(1)));
  await w.wait(() => w.chat.to(id).at(-1)!.includes('relay-review'));
  w.chat.say(id, '看完了\n```relay-review\n{"lane":"A","issues":[]}\n```');
  await w.wait(() => w.lane('A').status === 'boarded');
  expect(w.flow.listRuns({ taskId: w.lane('A').id }).find((x) => x.block === 'review')).toMatchObject({ status: 'passed' });
}, 20_000);

it('the real runner with an Antigravity CLI: message out, list back, requirement recorded', async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'relay-agy-e2e-')));
  const fake = join(dirname(fileURLToPath(import.meta.url)), 'helpers', 'fake-agy.mjs');
  chmodSync(fake, 0o755);
  const reply = join(home, 'reply.txt');
  writeFileSync(reply, plan([item('真的登记了')]));
  const runner = createNativeCliObserverRunner({
    agyBinary: fake, agyHome: home, initialPromptDelayMs: 400, jsonlPollIntervalMs: 50, env: { FAKE_AGY_HOME: home, FAKE_AGY_REPLY: reply },
  });
  // The machine that runs the tests has no agy of its own.
  Object.assign(runner, { needsCli: false });
  w = await world({ app: { runners: { native: runner } } });
  try {
    const id = await open('agy', { prompt: '改一下', flow: 'train' });
    await w.wait(() => w.items().length === 1);
    expect(w.items()[0]).toMatchObject({ title: '真的登记了', session_id: id });
    // The brief goes to the same CLI, which answers with the same list: recorded once.
    await w.wait(() => w.notes(id).some((x) => x.includes('没有重复登记')));
    expect(w.items()).toHaveLength(1);
    const users = w.db.listEvents(id).filter((x) => x.kind === 'user');
    expect(users.map((x) => Boolean(x.payload.relay))).toEqual([false, true]);
    expect(users[0].payload.text).toBe('改一下');
  } finally { await runner.disposeAll(); rmSync(home, { recursive: true, force: true }); }
}, 30_000);

it('a Codex chat that may not write to .git is told that Saidone commits', async () => {
  w = await world();
  const id = await open('codex', { prompt: '改', flow: 'train', permission_mode: 'ask' });
  w.chat.say(id, plan([item('一'), item('二')]));
  await w.wait(() => w.chat.to(id).length === 2);
  expect(w.chat.to(id)[1]).toContain('不用提交，Saidone 会替你提交');
  writeFileSync(join(w.lane('A').worktree_path!, 'a.txt'), 'x\n');
  w.chat.say(id, report(done(1, 2)));
  await w.wait(() => w.lane('A').status === 'boarded');
  expect(w.items().every((x) => x.commit_sha)).toBe(true);
  const free = await open('codex', { prompt: '改', flow: 'train', permission_mode: 'full_access' });
  w.chat.say(free, plan([item('三')]));
  await w.wait(() => w.chat.to(free).length === 2);
  expect(w.chat.to(free)[1]).toContain('每项单独提交');
});

it('what stopped or is over may be asked for again; the same title can mean two things', () => {
  expect(['claude', 'codex', 'agy', 'custom', undefined].map((x) => canPlan(x as AgentCli))).toEqual([true, true, true, false, true]);
  // To Codex its own name is no order to hand the work over.
  expect(flowNote('train', 'codex')).toContain('不用写 agent');
  expect(flowNote('train')).toBe(`${flowNote('train', 'agy')}\n${RELAY_OUT_NOTE}`);
  expect(flowNote('train', 'codex')).toContain(RELAY_OUT_NOTE);
  const old = (title: string, status: string) => ({ title, status }) as never;
  const p = (title: string, accept: string[] = []) => ({ title, accept });
  const { fresh, known } = splitKnown([p('a'), p('A '), p('b'), p('c'), p('d', ['1']), p('d', ['2'])], [old('a', 'doing'), old('b', 'blocked'), old('c', 'done')]);
  expect(fresh.map((x) => x.title)).toEqual(['b', 'c', 'd', 'd']);
  expect(known.map((x) => x.item.title)).toEqual(['a']);
});
