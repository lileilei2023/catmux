// Saving under the same name changes what is there; nothing is merged or removed.

import { afterEach, beforeEach, expect, it } from 'vitest';
import { BUILTIN_PIPELINES, type Definition, type MyBlock } from '@relay/shared';
import { world, type World } from './flow-world.js';

const train = BUILTIN_PIPELINES[0];
let w: World;
beforeEach(async () => { w = await world(); });
afterEach(async () => { await w.close(); });

const body = (extra: object = {}) => ({ project_id: w.projectId, name: '日常', lane: train.lane, train: train.train, ...extra });
const step = (command: string) => ({ project_id: w.projectId, name: '构建', block: { kind: 'custom', command, onFail: 'stop' } });
const definitions = async (): Promise<Definition[]> => (await w.get(`/api/definitions?projectId=${w.projectId}`)).definitions;
const blocks = async (): Promise<MyBlock[]> => (await w.get(`/api/my-blocks?projectId=${w.projectId}`)).blocks;
const count = () => w.db.db.prepare('SELECT COUNT(*) AS n FROM pipelines').get();

it('keeps one definition per name and owner, with the newest content', async () => {
  const first = await w.post('/api/definitions', body());
  const second = await w.post('/api/definitions', body({ name: ' 日常 ', description: '新的', train: [] , lane: train.lane.filter((x) => x.kind !== 'merge') }));
  expect([first.statusCode, second.statusCode]).toEqual([201, 200]);
  expect(second.json()).toMatchObject({ id: first.json().id, version: 2, description: '新的', train: [] });
  expect(await definitions()).toEqual([second.json()]);
  // A template of the same name belongs to somebody else.
  const shared = (await w.post('/api/definitions', body({ project_id: null }))).json();
  expect(shared.id).not.toBe(first.json().id);
  // Sent back with its numbers, nothing is new about it.
  expect((await w.post('/api/definitions', body({ project_id: null, lane: shared.lane, train: shared.train }))).json()).toMatchObject({ id: shared.id, version: 1 });
  expect(await definitions()).toHaveLength(2);
});

it('keeps one block of the user per name, and refuses what is not open', async () => {
  const first = (await w.post('/api/my-blocks', step('make'))).json();
  const second = await w.post('/api/my-blocks', step('make all'));
  expect(second.statusCode).toBe(200);
  expect(second.json()).toMatchObject({ id: first.id, block: { command: 'make all' } });
  expect(await blocks()).toEqual([second.json()]);
  const closed = await w.post('/api/my-blocks', { ...step('x'), block: { kind: 'ask', prompt: '查一下' } });
  expect([closed.statusCode, closed.json().error]).toEqual([400, '「构建」还没有开放']);
  const plan = await w.post('/api/definitions', body({ plan: [{ kind: 'split', on: true }] }));
  expect([plan.statusCode, plan.json().error]).toEqual([400, '「拆成需求」还没有开放']);
  expect(await definitions()).toEqual([]);
});

it('asks which one is meant when several have the name already', async () => {
  const store = w.flow.definitions;
  const content = { plan: [], lane: train.lane, train: train.train };
  const twins = [store.create(w.projectId, '日常', '', content), store.create(w.projectId, '日常', '', content)];
  const res = await w.post('/api/definitions', body({ description: '新的' }));
  expect(res.statusCode).toBe(409);
  expect(res.json().choices.map((x: Definition) => x.id)).toEqual(twins.map((x) => x.id));
  expect(await definitions()).toEqual(twins);
  const chosen = await w.post('/api/definitions', body({ id: twins[1].id, description: '新的' }));
  expect(chosen.statusCode).toBe(200);
  expect((await definitions()).map((x) => x.description)).toEqual(['', '新的']);
  expect((await w.post('/api/definitions', body({ id: 'def_none' }))).statusCode).toBe(404);
});

it('never removes or merges the pipelines there are', async () => {
  for (let i = 0; i < 2; i += 1) expect((await w.post('/api/pipelines', body())).statusCode).toBe(201);
  const before = count();
  const old = (await w.get(`/api/pipelines?projectId=${w.projectId}`)).pipelines;
  await w.post('/api/definitions', body());
  await w.post('/api/definitions', body());
  await w.post('/api/my-blocks', step('make'));
  expect(count()).toEqual(before);
  expect((await w.get(`/api/pipelines?projectId=${w.projectId}`)).pipelines).toEqual(old);
});
