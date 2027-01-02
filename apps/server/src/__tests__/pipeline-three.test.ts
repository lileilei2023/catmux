// Pipelines in three parts, behind the test switch: closed by default, chosen per project, written by a model.

import { afterEach, beforeEach, expect, it } from 'vitest';
import { STARTS, newPlanStep, putCell, startDefinition, takeCell, validateDefinition, whyNot, type Definition, type PipelineProposal, type PlanGroup } from '@relay/shared';
import { world, type World } from './flow-world.js';

let w: World;
beforeEach(async () => { w = await world(); });
afterEach(async () => { delete process.env.SAIDONE_PIPELINE_PREVIEW; await w.close(); });
const on = () => { process.env.SAIDONE_PIPELINE_PREVIEW = '1'; };
const url = (rest: string) => `/api/projects/${w.projectId}/${rest}`;
const definitions = async (): Promise<Definition[]> => (await w.get(`/api/definitions?projectId=${w.projectId}`)).definitions;
const save = (extra: object = {}) => w.post('/api/definitions', { project_id: w.projectId, ...startDefinition('research'), name: '调研', ...extra });
const choose = (definition_id: string | null) => w.handle.app.inject({ method: 'PUT', url: url('definition'), payload: { definition_id } });
const chosen = async () => (await w.get(url('definition'))).definition_id;
const answer = (x: object) => '看完了。\n\n```relay-pipeline\n' + JSON.stringify({ notes: [], pipelines: [x] }) + '\n```';
const proposal = () => w.cards('pipeline_ready').at(-1)?.payload.proposal as PipelineProposal | undefined;
const apply = () => w.post(url('pipelines/apply'), { need_id: w.cards('pipeline_ready').at(-1)?.id });

it('shows nothing and saves nothing of it while the switch is off', async () => {
  expect(await w.get('/api/pipeline-preview')).toEqual({ open: false });
  const refused = await save();
  expect(refused.statusCode).toBe(400);
  expect(refused.json().error).toContain('还没有开放');
  expect((await w.post('/api/my-blocks', { name: '查', project_id: null, block: { kind: 'ask', prompt: '查' } })).json().error).toContain('还没有开放');
  expect((await choose('x')).statusCode).toBe(409);
  expect((await w.post(url('pipelines/assist'), { text: '加调研', definition: { draft: startDefinition('blank') } })).statusCode).toBe(409);
  expect(await definitions()).toEqual([]);
});

it('is chosen for a project and given up again, leaving the old pipeline as it was', async () => {
  on();
  for (const start of STARTS) expect(validateDefinition(startDefinition(start.id))).toEqual([]);
  const made: Definition = (await save()).json();
  const before = w.db.getProject(w.projectId)!;
  expect((await choose(made.id)).statusCode).toBe(200);
  expect(await chosen()).toBe(made.id);
  expect(w.db.getProject(w.projectId)).toMatchObject({ pipeline_id: before.pipeline_id, workflow_template: before.workflow_template });
  await choose(null);
  expect(await chosen()).toBeNull();
  // A template may leave a request open; a project cannot run that.
  const open = (await save({ project_id: null, plan: [newPlanStep('ask'), newPlanStep('split')] })).json();
  expect((await choose(open.id)).statusCode).toBe(400);
});

it('places blocks by the rules a save goes by', () => {
  const draft = startDefinition('research');
  const split = draft.plan.at(-1)!;
  const wait = newPlanStep('wait');
  const group = draft.plan[0] as PlanGroup;
  const refused = (plan: typeof draft.plan) => whyNot(draft, { ...draft, plan });
  expect(refused(putCell(draft.plan, wait, { ref: group.id, pos: 'par' }))).toBe('「停下来等我」不能放进「同时做」的组里');
  expect(refused(putCell(draft.plan, wait, { ref: split.id, pos: 'after' }))).toBe('「拆成需求」要放在拆需求前的最后');
  expect(refused(putCell(draft.plan, wait, { ref: split.id, pos: 'before' }))).toBeNull();
  // One left of a group is on its own again.
  expect(takeCell(draft.plan, group.steps[0].id)).toMatchObject({ plan: [{ id: group.steps[1].id }, {}, {}], renamed: [group.id, group.steps[1].id] });
  // Moved out of its group and put before it.
  expect(putCell(draft.plan, group.steps[0], { ref: group.id, pos: 'before' }).map((x) => x.kind)).toEqual(['ask', 'ask', 'wait', 'split']);
});

it('keeps a block of the user until it is taken from the box', async () => {
  on();
  const made = (await w.post('/api/my-blocks', { name: '查', project_id: null, block: { kind: 'ask', prompt: '查' } })).json();
  expect((await w.handle.app.inject({ method: 'DELETE', url: `/api/my-blocks/${made.id}` })).statusCode).toBe(200);
  expect((await w.get('/api/my-blocks')).blocks).toEqual([]);
});

it('takes a plan with things side by side from a model, and saves it only once agreed to', async () => {
  on();
  const draft = startDefinition('blank');
  const res = await w.post(url('pipelines/assist'), { text: '开工前两家同时调研', definition: { draft } });
  expect(res.statusCode).toBe(202);
  const { session_id } = res.json();
  expect(w.chat.to(session_id)[0]).toMatch(/开工前两家同时调研[\s\S]*"kind":"group"/);
  const plan = [
    { kind: 'group', steps: [{ kind: 'ask', name: '现状', agent: 'claude', prompt: '看代码' }, { kind: 'ask', name: '方案', agent: 'codex', prompt: '看做法' }], gather: { name: '计划' } },
    { kind: 'split' },
  ];
  w.chat.say(session_id, answer({ name: '先调研', why: '加了调研', plan, lane: draft.lane, train: draft.train }));
  await w.wait(proposal);
  expect(proposal()!.pipelines[0].plan![0]).toMatchObject({ kind: 'group', gather: { name: '计划' }, steps: [{ name: '现状' }, { name: '方案' }] });
  expect(await definitions()).toEqual([]);
  const out = await apply();
  expect(out.statusCode).toBe(200);
  const [made] = await definitions();
  expect(made).toMatchObject({ id: out.json().pipeline_id, name: '先调研', project_id: w.projectId, version: 1 });

  // A change to the saved one keeps it one; changed by hand meanwhile, it is not overwritten.
  const change = async () => {
    const again = (await w.post(url('pipelines/assist'), { text: '去掉调研', definition: { id: made.id, draft: made } })).json().session_id;
    w.chat.say(again, answer({ name: '先调研', plan: [{ kind: 'split' }], lane: made.lane, train: made.train }));
    await w.wait(proposal);
  };
  await change();
  await save({ id: made.id, name: '先调研', plan: [] });
  expect((await apply()).statusCode).toBe(409);
  expect((await definitions())[0]).toMatchObject({ version: 2, plan: [] });
}, 30_000);

it('says what keeps an answer from being used', async () => {
  on();
  const draft = startDefinition('blank');
  const { session_id } = (await w.post(url('pipelines/assist'), { text: '加一步', definition: { draft } })).json();
  w.chat.say(session_id, answer({ name: 'x', plan: [{ kind: 'wait' }], lane: draft.lane, train: draft.train }));
  expect(w.cards('pipeline_ready')).toHaveLength(0);
});
