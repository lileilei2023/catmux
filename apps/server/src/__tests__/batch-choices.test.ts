// A missing result, or a chat that cannot take a step right now, is said, and a
// person picks what happens. Nothing changes hands by itself.

import { afterEach, expect, it, vi } from 'vitest';
import type { BatchView } from '@relay/shared';
import { ask, batchWorld, both, records, type Codex } from './batch-world.js';
import type { World } from './flow-world.js';

let w: World;
let codex: Codex;
afterEach(async () => { await w?.close(); vi.unstubAllEnvs(); });

const view = (id: string) => w.get(`/api/batches/${id}`) as Promise<BatchView>;
const until = (id: string, fn: (v: BatchView) => boolean) => vi.waitFor(async () => {
  const v = await view(id);
  if (!fn(v)) throw new Error(`still waiting: ${JSON.stringify(v.steps.map((x) => [x.id, x.state, x.waiting, x.attempts.at(-1)?.error]))}`);
  return v;
}, { timeout: 10_000, interval: 25 });
const settle = () => new Promise((r) => setTimeout(r, 300));
const claude = (id: string) => ask(id, { agent: 'same' });

async function begin(plan = [both(ask('甲'), ask('乙'))], session: object = {}) {
  const made = await batchWorld({ app: { engine: { confirmMs: 5_000, graceMs: 200 } } });
  ({ w, codex } = made);
  vi.stubEnv('CLAUDE_CONFIG_DIR', `${w.home}/.claude`);
  made.define(plan);
  const chat = (await w.post('/api/sessions', { project_id: w.projectId, prompt: '看看' })).json().session.id as string;
  w.chat.say(chat, '看过了');
  w.db.updateSession(chat, session);
  const id = (await w.post('/api/batches', { sessionId: chat, request: '加进度条' })).json().id as string;
  return { id, chat };
}
const choose = (id: string, stepId: string, choice: string, attempt = 1) => w.post(`/api/batches/${id}/choose`, { stepId, attempt, choice });
const cards = () => w.cards('batch_step');

async function oneMissing() {
  const made = await begin();
  await w.wait(() => codex.jobs.size === 2);
  codex.die('请做甲', '额度用完了');
  codex.finish('请做乙', '乙好');
  const v = await until(made.id, (x) => x.steps[0].state === 'failed' && x.steps[1].state === 'passed');
  await settle();
  return { ...made, v };
}

it('does not gather while one is missing, and offers the three ways on', async () => {
  const { v } = await oneMissing();
  expect(codex.jobs.size).toBe(2);
  expect(v.status).toBe('waiting');
  expect(v.steps[0]).toMatchObject({ choices: ['retry', 'switch', 'skip'], attempts: [{ error: expect.stringContaining('额度用完了') }] });
  expect(cards()).toHaveLength(1);
  expect(cards()[0].payload).toMatchObject({ stepId: '甲', attempt: 1, choices: ['retry', 'switch', 'skip'] });
}, 30_000);

it('tries again, once however often it is clicked', async () => {
  const { id } = await oneMissing();
  expect((await choose(id, '甲', 'retry')).statusCode).toBe(200);
  expect((await choose(id, '甲', 'retry')).statusCode).toBe(200);
  expect((await choose(id, '甲', 'skip')).statusCode).toBe(409);
  await w.wait(() => codex.jobs.size === 3);
  await settle();
  expect(codex.jobs.size).toBe(3);
  expect((await view(id)).steps[0].attempts.map((x) => x.agent)).toEqual(['codex', 'codex']);
  expect(cards()).toHaveLength(0);
}, 30_000);

it('hands it to the other side when that is picked, from the card', async () => {
  const { id, chat } = await oneMissing();
  const res = await w.post(`/api/needs-you/${cards()[0].id}/resolve`, { resolution: { decision: 'answer', answer: 'switch' } });
  expect(res.statusCode).toBe(200);
  await w.wait(() => w.chat.to(chat).some((x) => x.includes('saidone-readonly')));
  expect((await view(id)).steps[0].attempts.map((x) => x.agent)).toEqual(['codex', 'claude']);
  expect(codex.jobs.size).toBe(2);
}, 30_000);

it('goes on with what there is, and the gathered result says who is missing', async () => {
  const { id } = await oneMissing();
  expect((await choose(id, '甲', 'skip')).statusCode).toBe(200);
  await w.wait(() => codex.jobs.size === 3);
  expect((await choose(id, '甲', 'skip')).statusCode).toBe(200);
  expect(codex.doing('你在汇总')[0].job.prompt).toMatch(/缺少这些.*甲（Codex 没有跑完：额度用完了/);
  codex.finish('你在汇总', '只有乙的结论');
  const done = await until(id, (v) => v.status === 'done');
  expect(done.steps[2].attempts[0].result).toMatch(/^> 缺少：甲（Codex 没有跑完：额度用完了）[\s\S]*只有乙的结论$/);
  expect(codex.jobs.size).toBe(3);
}, 30_000);

it('has nothing to go on with when none brought a result', async () => {
  const { id } = await begin();
  await w.wait(() => codex.jobs.size === 2);
  codex.die('请做', '断了');
  const v = await until(id, (x) => x.steps[0].state === 'failed' && x.steps[1].state === 'failed');
  expect(v.steps[0].choices).toEqual(['retry', 'switch']);
  expect((await choose(id, '甲', 'skip')).statusCode).toBe(409);
}, 30_000);

it.each([
  ['busy', { status: 'running' }, '源对话正在忙', 0],
  ['asking something', { status: 'needs_you' }, '在等你回答', 0],
  ['interrupted', { status: 'interrupted' }, '中断了', 0],
  ['archived', { archived: true }, '已归档', 1],
  ['a Codex chat', { agent_cli: 'codex' }, '源对话是 Codex', 1],
  ['an Antigravity chat', { agent_cli: 'agy' }, '源对话是 Antigravity', 1],
])('says what it waits for when the chat is %s, and gives the step to nobody else', async (_case, session, why, asked) => {
  const { id, chat } = await begin([claude('甲')], session);
  await settle();
  const v = await view(id);
  expect(v.status).toBe('waiting');
  expect(v.steps[0]).toMatchObject({ state: 'waiting', waiting: expect.stringContaining(why), choices: ['switch'] });
  expect(w.chat.to(chat)).toHaveLength(1);
  expect(codex.jobs.size).toBe(0);
  expect(cards()).toHaveLength(asked);
  expect((await choose(id, '甲', 'switch')).statusCode).toBe(200);
  await w.wait(() => codex.jobs.size === 1);
}, 30_000);

it('goes on by itself once the chat is free', async () => {
  const { id, chat } = await begin([claude('甲')], { status: 'running' });
  await settle();
  w.chat.say(chat, '忙完了');
  await w.wait(() => w.chat.to(chat).length === 2);
  expect((await view(id)).steps[0].waiting).toBeNull();
}, 30_000);

it('says that a running subagent was lost when the chat was interrupted, and asks', async () => {
  const { id, chat } = await begin([claude('甲')]);
  const cc = records(w, chat);
  const [sent] = await w.wait(() => (cc.dispatched().length ? cc.dispatched() : null));
  cc.took(sent.text); cc.call(sent);
  await settle();
  w.db.updateSession(chat, { status: 'interrupted' });
  const v = await until(id, (x) => x.steps[0].state === 'failed');
  expect(v.steps[0]).toMatchObject({ choices: ['retry', 'switch'], attempts: [{ error: expect.stringContaining('中断') }] });
  await w.wait(() => cards().length === 1);
}, 30_000);
