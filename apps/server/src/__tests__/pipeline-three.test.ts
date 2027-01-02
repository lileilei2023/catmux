// Pipelines with steps before requirements are split: saved and chosen like any other, written by a model.

import { afterEach, beforeEach, expect, it } from 'vitest';
import { BUILTIN_PIPELINES, newPlanStep, putCell, takeCell, validateDefinition, whyNot, type Pipeline, type PipelineProposal, type PlanCell, type PlanGroup } from '@relay/shared';
import { world, type World } from './flow-world.js';

let w: World;
beforeEach(async () => { w = await world(); });
afterEach(async () => { await w.close(); });
const url = (rest: string) => `/api/projects/${w.projectId}/${rest}`;
const { lane, train } = BUILTIN_PIPELINES[0];
const draft = (plan: PlanCell[] = structuredClone(BUILTIN_PIPELINES.find((p) => p.id === 'builtin:research_both')!.plan), name = '调研') => ({ name, plan, lane, train });
const own = async (): Promise<Pipeline[]> => ((await w.get(`/api/pipelines?projectId=${w.projectId}`)).pipelines as Pipeline[]).filter((x) => !x.id.startsWith('builtin:'));
const save = (extra: object = {}) => w.post('/api/pipelines', { project_id: w.projectId, ...draft(), ...extra });
const put = (id: string, extra: object) => w.handle.app.inject({ method: 'PUT', url: `/api/pipelines/${id}`, payload: { ...draft(), ...extra } });
const choose = (pipeline_id: string | null) => w.handle.app.inject({ method: 'PATCH', url: `/api/projects/${w.projectId}`, payload: { pipeline_id } });
const chosen = () => w.db.getProject(w.projectId)!.pipeline_id;
const answer = (x: object) => '看完了。\n\n```relay-pipeline\n' + JSON.stringify({ notes: [], pipelines: [x] }) + '\n```';
const proposal = () => w.cards('pipeline_ready').at(-1)?.payload.proposal as PipelineProposal | undefined;
const apply = () => w.post(url('pipelines/apply'), { need_id: w.cards('pipeline_ready').at(-1)?.id });

it('is chosen for a project and deleted like any other pipeline', async () => {
  const made: Pipeline = (await save()).json();
  expect((await choose(made.id)).statusCode).toBe(200);
  expect(chosen()).toBe(made.id);
  // A template may leave a request open; a project cannot run that.
  const open = (await save({ project_id: null, plan: [newPlanStep('ask'), newPlanStep('split')] })).json();
  expect((await choose(open.id)).statusCode).toBe(400);
  await w.handle.app.inject({ method: 'DELETE', url: `/api/pipelines/${made.id}` });
  expect(chosen()).toBeNull();
});

it('places blocks by the rules a save goes by', () => {
  const research = draft();
  const split = research.plan.at(-1)!;
  const wait = newPlanStep('wait');
  const group = research.plan[0] as PlanGroup;
  const refused = (plan: PlanCell[]) => whyNot(research, { ...research, plan });
  expect(refused(putCell(research.plan, wait, { ref: group.id, pos: 'par' }))).toBe('「停下来等我」不能放进「同时做」的组里');
  expect(refused(putCell(research.plan, wait, { ref: split.id, pos: 'after' }))).toBe('「拆成需求」要放在拆需求前的最后');
  expect(refused(putCell(research.plan, wait, { ref: split.id, pos: 'before' }))).toBeNull();
  // One left of a group is on its own again.
  expect(takeCell(research.plan, group.steps[0].id)).toMatchObject({ plan: [{ id: group.steps[1].id }, {}, {}], renamed: [group.id, group.steps[1].id] });
  // Moved out of its group and put before it.
  expect(putCell(research.plan, group.steps[0], { ref: group.id, pos: 'before' }).map((x) => x.kind)).toEqual(['ask', 'ask', 'wait', 'split']);
});

it('keeps a block of the user until it is taken from the box', async () => {
  const made = (await w.post('/api/my-blocks', { name: '查', project_id: null, block: { kind: 'ask', prompt: '查' } })).json();
  expect((await w.handle.app.inject({ method: 'DELETE', url: `/api/my-blocks/${made.id}` })).statusCode).toBe(200);
  expect((await w.get('/api/my-blocks')).blocks).toEqual([]);
});

it('takes a plan with things side by side from a model, and saves it only once agreed to', async () => {
  const blank = draft([newPlanStep('split')], '我的流水线');
  const res = await w.post(url('pipelines/assist'), { text: '开工前两家同时调研', definition: { draft: blank } });
  expect(res.statusCode).toBe(202);
  const { session_id } = res.json();
  expect(w.chat.to(session_id)[0]).toMatch(/开工前两家同时调研[\s\S]*"kind":"group"/);
  const plan = [
    { kind: 'group', steps: [{ kind: 'ask', name: '现状', agent: 'claude', prompt: '看代码' }, { kind: 'ask', name: '方案', agent: 'codex', prompt: '看做法' }], gather: { name: '计划' } },
    { kind: 'split' },
  ];
  w.chat.say(session_id, answer({ name: '先调研', why: '加了调研', plan, lane: blank.lane, train: blank.train }));
  await w.wait(proposal);
  expect(proposal()!.pipelines[0].plan![0]).toMatchObject({ kind: 'group', gather: { name: '计划' }, steps: [{ name: '现状' }, { name: '方案' }] });
  expect(await own()).toEqual([]);
  const out = await apply();
  expect(out.statusCode).toBe(200);
  const [made] = await own();
  expect(made).toMatchObject({ id: out.json().pipeline_id, name: '先调研', project_id: w.projectId });

  // A change to the saved one keeps it one; changed by hand meanwhile, it is not overwritten.
  const change = async () => {
    const again = (await w.post(url('pipelines/assist'), { text: '去掉调研', definition: { id: made.id, draft: made } })).json().session_id;
    w.chat.say(again, answer({ name: '先调研', plan: [{ kind: 'split' }], lane: made.lane, train: made.train }));
    await w.wait(proposal);
  };
  await change();
  await new Promise((r) => setTimeout(r, 5));
  await put(made.id, { name: '先调研', plan: [] });
  expect((await apply()).statusCode).toBe(409);
  expect((await own())[0]).toMatchObject({ id: made.id, plan: [] });
}, 30_000);

it('says what keeps an answer from being used', async () => {
  const blank = draft([newPlanStep('split')]);
  const { session_id } = (await w.post(url('pipelines/assist'), { text: '加一步', definition: { draft: blank } })).json();
  w.chat.say(session_id, answer({ name: 'x', plan: [{ kind: 'wait' }], lane: blank.lane, train: blank.train }));
  expect(w.cards('pipeline_ready')).toHaveLength(0);
});

it('keeps to the one step that was asked about, also with steps before the split', async () => {
  const made: Pipeline = (await save()).json();
  const res = await w.post(url('pipelines/assist'), { pipeline_id: made.id, text: '只在改了前端时跑', step: { column: 'lane', index: 2 } });
  expect(res.statusCode, res.body).toBe(202);
  expect(w.chat.to(res.json().session_id)[0]).toMatch(/只改「每条 lane」的第 3 步「检查」：只在改了前端时跑[\s\S]*"kind":"group"/);
});
