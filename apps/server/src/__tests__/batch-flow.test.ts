// From a message to lanes: the chat says a change is wanted, the research runs,
// the person nods at the plan, and only then is it split.

import { afterEach, expect, it, vi } from 'vitest';
import type { BatchView, NeedsYouItem } from '@relay/shared';
import { ask, batchWorld, both, records, type Codex } from './batch-world.js';
import { Chat, plan, type World } from './flow-world.js';

let w: World;
let codex: Codex;
afterEach(async () => { await w?.close(); vi.unstubAllEnvs(); delete (Chat.prototype as { persistent?: boolean }).persistent; });

const brief = (task = '') => `这个要改代码。\n\n\`\`\`relay-brief\n${JSON.stringify({ task })}\n\`\`\``;
const until = <T>(fn: () => Promise<T | null | undefined | false>) => vi.waitFor(async () => { const x = await fn(); if (!x) throw new Error('still waiting'); return x; }, { timeout: 20_000, interval: 25 });
const settle = () => new Promise((r) => setTimeout(r, 300));
const batches = async () => (await w.get(`/api/batches?projectId=${w.projectId}`)).batches as BatchView[];
const cards = () => w.cards('batch_approve') as NeedsYouItem[];
const click = (card: NeedsYouItem, decision = 'accept') => w.post(`/api/needs-you/${card.id}/resolve`, { resolution: { decision } });
const steps = [both(ask('甲'), ask('乙')), { id: 'nod', kind: 'wait' as const, on: true }, { id: 'split', kind: 'split' as const, on: true }];

async function start() {
  // As with tmux: a chat goes on while Saidone is away.
  Object.defineProperty(Chat.prototype, 'persistent', { value: true, configurable: true });
  const made = await batchWorld({ app: { engine: { confirmMs: 5_000, graceMs: 2_000 } } });
  ({ w, codex } = made);
  vi.stubEnv('CLAUDE_CONFIG_DIR', `${w.home}/.claude`);
  return made.define(steps);
}
const open = async (text = '给导出加个进度条', flow = 'auto') => (await w.post('/api/sessions', { project_id: w.projectId, prompt: text, flow })).json().session.id as string;

/** Up to the card: both have handed in and the gathering is done. */
async function toCard(chat: string, n = 1) {
  await w.wait(() => codex.jobs.size === 2 * n + n - 1);
  codex.finish('请做', '查到了');
  await w.wait(() => codex.jobs.size === 3 * n);
  codex.finish('你在汇总', `定稿${n}：用事件推送\n\n## 分歧\n无`);
  return w.wait(() => cards()[0]);
}

it('starts research from a message of the usual kind, and not from a question', async () => {
  await start();
  const chat = await open('导出是怎么实现的？');
  expect(w.chat.to(chat)[0]).toContain('```relay-brief');
  w.chat.say(chat, '是逐条写文件的。');
  await settle();
  expect(await batches()).toHaveLength(0);
  expect(codex.jobs.size).toBe(0);

  expect((await w.post(`/api/sessions/${chat}/messages`, { text: '那给它加个进度条', flow: 'auto' })).statusCode).toBe(200);
  w.chat.say(chat, brief('给 export.js 的导出加进度条，不改输出格式'));
  await w.wait(() => codex.jobs.size === 2);
  // There was talk before: the summary the chat wrote, with the words themselves.
  expect((await batches())[0]).toMatchObject({ request: '那给它加个进度条', brief: '给 export.js 的导出加进度条，不改输出格式' });
  expect(codex.doing('请做甲')[0].job.prompt).toMatch(/给 export\.js[\s\S]*用户原话：\n那给它加个进度条/);
}, 30_000);

it('uses the words themselves in a new conversation', async () => {
  await start();
  const chat = await open();
  w.chat.say(chat, brief('模型自己改写的版本'));
  await w.wait(() => codex.jobs.size === 2);
  expect((await batches())[0]).toMatchObject({ request: '给导出加个进度条', brief: null });
  expect(codex.doing('请做甲')[0].job.prompt).not.toContain('改写');
}, 30_000);

it('does not record a list that jumps over the research, and says why', async () => {
  await start();
  const chat = await open();
  w.chat.say(chat, plan([{ title: '进度条', accept: [] }]));
  await settle();
  expect(w.items()).toHaveLength(0);
  expect(w.lanes()).toHaveLength(0);
  expect(w.notes(chat).join()).toContain('要先调研');
}, 30_000);

it('lets only the button of the current plan through', async () => {
  await start();
  const chat = await open();
  w.chat.say(chat, brief());
  const first = await toCard(chat);
  expect(first).toMatchObject({ kind: 'review', payload: { detail: expect.stringContaining('定稿1') } });
  // Saying so in the chat is not the button.
  await w.post(`/api/sessions/${chat}/messages`, { text: '可以，开始吧', flow: 'auto' });
  w.chat.say(chat, '好的');
  await settle();
  expect(w.chat.to(chat)).toHaveLength(2);

  const [batch] = await batches();
  expect((await w.post(`/api/batches/${batch.id}/retry`, { stepId: 'sum' })).statusCode).toBe(200);
  await w.wait(() => codex.jobs.size === 4);
  expect((await click(first)).statusCode).toBe(409);
  codex.finish('你在汇总', '定稿2：改用轮询');
  const second = await w.wait(() => cards()[0]);
  expect(second.id).not.toBe(first.id);
  expect(second.payload).toMatchObject({ plan: expect.stringContaining('定稿2'), missing: null });
  const old = await click(first);
  expect(old.statusCode).toBe(409);
  expect(old.json().error).toContain('计划已经换了新版本');
  await settle();
  expect(w.chat.to(chat)).toHaveLength(2);
  expect((await click(second)).statusCode).toBe(200);
  expect((await click(second)).statusCode).toBe(200);
  await w.wait(() => w.chat.to(chat).length === 3);
  await settle();
  expect(w.chat.to(chat)).toHaveLength(3);
  expect(w.chat.to(chat)[2]).toContain('relay-plan');
}, 30_000);

it('makes ordinary lanes once, carrying the plan, whatever restarts on the way', async () => {
  await start();
  const chat = await open();
  w.chat.say(chat, brief());
  await toCard(chat);
  await w.restart();
  await settle();
  expect(cards()).toHaveLength(1);
  const cc = records(w, chat);
  expect((await click(cards()[0])).statusCode).toBe(200);
  const sent = await w.wait(() => w.chat.to(chat).find((x) => x.includes('计划已经由用户点头')));
  cc.took(sent);
  // Saidone goes away before the list arrives.
  await w.restart();
  await settle();
  expect(w.chat.to(chat)).toHaveLength(0);
  w.db.updateSession(chat, { status: 'running' });
  // The list is in the chat, and Saidone goes away before the turn is over.
  w.db.appendEvent({ session_id: chat, kind: 'assistant', payload: { text: plan([{ title: '进度条', accept: ['能看到进度'], lane: 'A' }]) } });
  expect(w.lanes()).toHaveLength(0);
  w.db.updateSession(chat, { status: 'idle' });
  await w.restart();
  await w.wait(() => w.lanes().length === 1, 20_000);
  await w.restart();
  await settle();
  expect(w.lanes()).toHaveLength(1);
  expect(w.items()).toHaveLength(1);
  expect((await batches())[0].status).toBe('done');
  const lane = w.lane('A');
  expect(lane.description).toContain('定稿1：用事件推送');
  // An ordinary lane: it is prepared and handed to the chat like any other.
  await w.wait(() => w.lane('A').worktree_path);
  await w.wait(() => w.db.listEvents(chat).some((e) => e.payload.relay === true && String(e.payload.text).includes('定稿1') && String(e.payload.text).includes('工作树：')));
}, 60_000);

it('sends the split once and asks when it never arrived', async () => {
  await start();
  const chat = await open();
  w.chat.say(chat, brief());
  await toCard(chat);
  await click(cards()[0]);
  await w.wait(() => w.chat.to(chat).length === 2);
  await w.restart();
  const v = await until(async () => { const [x] = await batches(); return x.steps.at(-1)!.state === 'failed' ? x : null; });
  expect(v.steps.at(-1)).toMatchObject({ choices: ['retry'], attempts: [{ error: expect.stringContaining('没有回车') }] });
  expect(w.chat.to(chat)).toHaveLength(0);
}, 60_000);

it('still takes the list when it comes after the chat seemed to be done without one', async () => {
  await start();
  const chat = await open();
  w.chat.say(chat, brief());
  await toCard(chat);
  await click(cards()[0]);
  await w.wait(() => w.chat.to(chat).length === 2);
  records(w, chat).took(w.chat.to(chat)[1]);
  // The turn that was ending when the message went in reads as the end of it.
  w.chat.say(chat, '汇总子代理已完成。');
  await until(async () => (await batches())[0].steps.at(-1)!.state === 'failed');
  expect(w.cards('batch_step')).toHaveLength(1);
  w.chat.say(chat, plan([{ title: '进度条', accept: [] }]));
  await w.wait(() => w.lanes().length === 1);
  expect((await batches())[0].status).toBe('done');
  expect(w.cards('batch_step')).toHaveLength(0);
}, 60_000);
