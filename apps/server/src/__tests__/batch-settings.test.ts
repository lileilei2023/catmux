// Every setting of a step before the split changes what is sent out or run.

import { afterEach, expect, it, vi } from 'vitest';
import type { PlanCell, PlanStep } from '@relay/shared';
import { codexCommand } from '../runners/codex-exec.js';
import { ask, batchWorld, records, type Codex } from './batch-world.js';
import type { World } from './flow-world.js';

let w: World;
let codex: Codex;
afterEach(async () => { await w?.close(); vi.unstubAllEnvs(); });

async function run(plan: PlanCell[], config: object = {}, chatModel?: string) {
  const made = await batchWorld({ config, app: { engine: { confirmMs: 5_000 } } });
  ({ w, codex } = made);
  vi.stubEnv('CLAUDE_CONFIG_DIR', `${w.home}/.claude`);
  made.define(plan);
  const chat = (await w.post('/api/sessions', { project_id: w.projectId, prompt: '看看' })).json().session.id as string;
  w.chat.say(chat, '看过了');
  if (chatModel) w.db.updateSession(chat, { model: chatModel });
  const id = (await w.post('/api/batches', { sessionId: chat, request: '加进度条' })).json().id as string;
  return { chat, id, cc: records(w, chat) };
}
const claude = (patch: Partial<PlanStep>) => ask('甲', { agent: 'claude', ...patch });
const dispatched = async (cc: ReturnType<typeof records>) => (await w.wait(() => (cc.dispatched().length ? cc.dispatched() : null)))[0];
const job = async () => (await w.wait(() => (codex.jobs.size ? [...codex.jobs.values()] : null)))[0].job;

it.each([
  ['a model', { codexModel: 'gpt-6.2-sol' }, { model: 'gpt-6.2-sol' }],
  ['high effort', { codexEffort: 'high' as const }, { effort: 'high' }],
  ['xhigh effort', { codexEffort: 'xhigh' as const }, { effort: 'xhigh' }],
  // The device cannot be asked here, so max stays below it, as for a Codex chat.
  ['max effort', { codexEffort: 'max' as const }, { effort: 'xhigh' }],
])('gives Codex %s', async (_name, patch, want) => {
  await run([ask('甲', patch)]);
  expect(await job()).toMatchObject(want);
}, 30_000);

it('leaves Codex to its own settings when the step names none, and puts named ones on the command line', async () => {
  await run([ask('甲')]);
  const made = await job();
  expect(made.model).toBeUndefined();
  expect(made.effort).toBeUndefined();
  const line = (patch: object) => codexCommand({ ...made, ...patch });
  expect(line({})).not.toContain(' -m ');
  for (const resumeThread of [undefined, 'abc']) expect(line({ model: 'gpt-6.2-sol', effort: 'xhigh', resumeThread })).toMatch(/ -m 'gpt-6\.2-sol' -c model_reasoning_effort=xhigh /);
}, 30_000);

it('gives the gathering its own Codex model and effort', async () => {
  await run([{ id: 'g', kind: 'group', on: true, steps: [ask('甲'), ask('乙')], gather: { id: 'sum', agent: 'codex', codexModel: 'gpt-6.2-sol', codexEffort: 'low', prompt: '只列差别' } }]);
  await w.wait(() => codex.jobs.size === 2);
  codex.finish('请做', '好');
  await w.wait(() => codex.jobs.size === 3);
  expect(codex.doing('你在汇总')[0].job).toMatchObject({ model: 'gpt-6.2-sol', effort: 'low', prompt: expect.stringContaining('只列差别') });
}, 30_000);

const project = { laneModel: 'claude-opus-5-5', laneEffort: 'low' };
it.each([
  ['the project\'s, for Claude with no model named', {}, project, 'saidone-claude-opus-5-5-readonly', 'low'],
  ['the default, when the project sets none', {}, { laneModel: undefined }, 'saidone-sonnet-readonly', 'medium'],
  ['the chat\'s own, for "same"', { agent: 'same' as const }, project, 'saidone-readonly', null],
  ['the step\'s, when it names one', { model: 'haiku' as const, effort: 'max' as const }, project, 'saidone-haiku-readonly', 'max'],
  ['the step\'s effort over the project\'s', { effort: 'high' as const }, project, 'saidone-claude-opus-5-5-readonly', 'high'],
])('asks Claude for %s', async (_name, patch, config, type, effort) => {
  const { cc } = await run([claude(patch)], config);
  const sent = await dispatched(cc);
  expect(sent.type).toBe(type);
  if (effort) expect(sent.text).toContain(`effort 写 ${effort}`);
  else expect(sent.text).not.toContain('effort 写');
}, 30_000);

it('takes in the result of what was asked, also when the project changed since', async () => {
  const { id, cc } = await run([claude({})], project);
  const sent = await dispatched(cc);
  w.db.updateProject(w.projectId, { config: { ...w.db.getProject(w.projectId)!.config, laneModel: 'haiku' } });
  cc.took(sent.text); cc.call(sent); cc.finish(sent, '好');
  await w.wait(() => w.flow.definitions.getBatch(id)!.status === 'done');
}, 30_000);

it('names the step and passes on what it asks for', async () => {
  const { cc } = await run([claude({ name: '查调用方', prompt: '重点看导出' })], project);
  const sent = await dispatched(cc);
  expect(sent.text).toContain('description 写 "查调用方"');
  const { readFileSync } = await import('node:fs');
  expect(readFileSync(sent.task, 'utf8')).toMatch(/你在做「查调用方」[\s\S]*重点看导出/);
}, 30_000);

it('shows the name and words of a wait on its card, and those of the split in what the chat is told', async () => {
  const { chat, cc } = await run([ask('甲'), { id: 'nod', kind: 'wait', on: true, name: '先给我过目', prompt: '看看有没有漏' }, { id: 'split', kind: 'split', on: true, name: '分活', prompt: '界面和接口分开' }]);
  await job();
  codex.finish('请做', '结论');
  const card = await w.wait(() => w.cards('batch_approve')[0]);
  expect(card.title).toContain('先给我过目');
  expect(card.payload.detail).toContain('看看有没有漏');
  w.chat.say(chat, '好');
  await w.post(`/api/needs-you/${card.id}/resolve`, { resolution: { decision: 'accept' } });
  const sent = await w.wait(() => w.chat.to(chat).find((x) => x.includes('计划已经由用户点头')));
  expect(sent).toContain('拆的时候注意（用户在流水线里写的）：界面和接口分开');
  // The chat is lost before it answers: the card says which step it was.
  cc.took(sent);
  w.db.updateSession(chat, { status: 'interrupted' });
  expect((await w.wait(() => w.cards('batch_step')[0])).title).toContain('分活');
}, 30_000);

const grouped = (gather: object): PlanCell => ({ id: 'g', kind: 'group', on: true, steps: [ask('甲'), ask('乙')], gather: { id: 'sum', agent: 'codex', ...gather } });

it('uses the name of the gathered result in what is asked for, on the card and in the progress', async () => {
  const { id } = await run([grouped({ name: '改造方案' }), { id: 'nod', kind: 'wait', on: true }, { id: 'split', kind: 'split', on: true }]);
  await w.wait(() => codex.jobs.size === 2);
  codex.finish('请做', '好');
  await w.wait(() => codex.jobs.size === 3);
  expect(codex.doing('你在汇总')[0].job.prompt).toContain('叫「改造方案」');
  codex.finish('你在汇总', '结论');
  expect((await w.wait(() => w.cards('batch_approve')[0])).title).toContain('看一下「改造方案」');
  expect((await w.get(`/api/batches/${id}`)).steps.find((x: { id: string }) => x.id === 'sum').label).toBe('改造方案');
}, 30_000);

it('asks Claude to gather with the model and effort named for it', async () => {
  const { cc } = await run([grouped({ name: '方案', agent: 'claude', model: 'haiku', effort: 'high' })]);
  await w.wait(() => codex.jobs.size === 2);
  codex.finish('请做', '好');
  const sent = await dispatched(cc);
  expect(sent.type).toBe('saidone-haiku-readonly');
  expect(sent.text).toMatch(/description 写 "方案"，effort 写 high/);
}, 30_000);

it('leaves out a step, and a wait, that is switched off', async () => {
  await run([
    { id: 'g', kind: 'group', on: true, steps: [ask('甲'), ask('乙'), ask('丙', { on: false })], gather: { id: 'sum', agent: 'codex' } },
    { id: 'nod', kind: 'wait', on: false }, { id: 'split', kind: 'split', on: true },
  ]);
  await w.wait(() => codex.jobs.size === 2);
  codex.finish('请做', '好');
  await w.wait(() => codex.jobs.size === 3);
  expect(codex.doing('请做丙')).toEqual([]);
  codex.finish('你在汇总', '结论');
  await w.wait(() => w.chat.to(w.db.listSessions()[0].id).some((x) => x.includes('计划已经由用户点头')));
  expect(w.cards('batch_approve')).toEqual([]);
}, 30_000);
