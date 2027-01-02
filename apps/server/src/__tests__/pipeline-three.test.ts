// Pipelines in three parts, behind the test switch: closed by default, chosen per project.

import { afterEach, beforeEach, expect, it } from 'vitest';
import { STARTS, newPlanStep, putCell, startDefinition, takeCell, validateDefinition, whyNot, type Definition, type PlanGroup } from '@relay/shared';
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
it('shows nothing and saves nothing of it while the switch is off', async () => {
  expect(await w.get('/api/pipeline-preview')).toEqual({ open: false });
  const refused = await save();
  expect(refused.statusCode).toBe(400);
  expect(refused.json().error).toContain('还没有开放');
  expect((await w.post('/api/my-blocks', { name: '查', project_id: null, block: { kind: 'ask', prompt: '查' } })).json().error).toContain('还没有开放');
  expect((await choose('x')).statusCode).toBe(409);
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

