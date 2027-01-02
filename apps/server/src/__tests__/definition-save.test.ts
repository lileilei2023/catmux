// A save over a pipeline changes that one; blocks of the user are saved by name. Nothing is merged or removed.

import { afterEach, beforeEach, expect, it } from 'vitest';
import { BUILTIN_PIPELINES, type MyBlock, type Pipeline } from '@relay/shared';
import { world, type World } from './flow-world.js';

const train = BUILTIN_PIPELINES[0];
let w: World;
beforeEach(async () => { w = await world(); });
afterEach(async () => { await w.close(); });

const body = (extra: object = {}) => ({ project_id: w.projectId, name: '日常', lane: train.lane, train: train.train, ...extra });
const step = (command: string) => ({ project_id: w.projectId, name: '构建', block: { kind: 'custom', command, onFail: 'stop' } });
const own = async (): Promise<Pipeline[]> => ((await w.get(`/api/pipelines?projectId=${w.projectId}`)).pipelines as Pipeline[]).filter((x) => !x.id.startsWith('builtin:'));
const blocks = async (): Promise<MyBlock[]> => (await w.get(`/api/my-blocks?projectId=${w.projectId}`)).blocks;
const count = () => w.db.db.prepare('SELECT COUNT(*) AS n FROM pipelines').get();
const put = (id: string, payload: object) => w.handle.app.inject({ method: 'PUT', url: `/api/pipelines/${id}`, payload });

it('changes the pipeline that is saved over, and makes no second one', async () => {
  const first = await w.post('/api/pipelines', body());
  const second = await put(first.json().id, body({ name: ' 日常 ', description: '新的', train: [], lane: train.lane.filter((x) => x.kind !== 'merge') }));
  expect([first.statusCode, second.statusCode]).toEqual([201, 200]);
  expect(second.json()).toMatchObject({ id: first.json().id, name: '日常', description: '新的', train: [] });
  expect(await own()).toEqual([second.json()]);
  // A template of the same name belongs to somebody else.
  const shared = (await w.post('/api/pipelines', body({ project_id: null }))).json();
  expect(shared.id).not.toBe(first.json().id);
  // Sent back as it was given out, nothing is new about it.
  expect((await put(shared.id, body({ project_id: null, lane: shared.lane, train: shared.train }))).json()).toMatchObject({ id: shared.id, lane: shared.lane, train: shared.train, plan: [] });
  expect(await own()).toHaveLength(2);
});

it('keeps one block of the user per name, and refuses what it does not know', async () => {
  const first = (await w.post('/api/my-blocks', step('make'))).json();
  const second = await w.post('/api/my-blocks', step('make all'));
  expect(second.statusCode).toBe(200);
  expect(second.json()).toMatchObject({ id: first.id, block: { command: 'make all' } });
  expect(await blocks()).toEqual([second.json()]);
  const closed = await w.post('/api/my-blocks', { ...step('x'), block: { kind: 'custom', command: 'x', criteria: 1 } });
  expect([closed.statusCode, closed.json().error]).toEqual([400, '「构建」的设置「criteria」不认识']);
  // What was not open before is taken now: a step for the AI, and steps before the split.
  const asked = await w.post('/api/my-blocks', { ...step('x'), name: '查', block: { kind: 'ask', prompt: '查一下' } });
  expect([asked.statusCode, asked.json().block]).toMatchObject([201, { kind: 'ask', prompt: '查一下' }]);
  const plan = await w.post('/api/pipelines', body({ plan: [{ kind: 'split', on: true }] }));
  expect([plan.statusCode, plan.json().plan]).toMatchObject([201, [{ kind: 'split', on: true }]]);
  expect(await own()).toEqual([plan.json()]);
});

it('changes only the one that is named when several have the name already', async () => {
  const content = { name: '日常', lane: train.lane, train: train.train };
  const twins = [w.flow.createPipeline(w.projectId, content), w.flow.createPipeline(w.projectId, content)];
  // A save by name is no longer a save over: it makes another one, and the others stay.
  const res = await w.post('/api/pipelines', body({ description: '新的' }));
  expect(res.statusCode).toBe(201);
  expect(twins.map((x) => x.id)).not.toContain(res.json().id);
  expect((await own()).slice(0, 2)).toEqual(twins);
  const chosen = await put(twins[1].id, body({ description: '新的' }));
  expect(chosen.statusCode).toBe(200);
  expect((await own()).map((x) => x.description)).toEqual(['', '新的', '新的']);
  expect((await put('def_none', body())).statusCode).toBe(404);
});

it('asks which block is meant when several have the name already', async () => {
  const first = (await w.post('/api/my-blocks', step('make'))).json();
  w.db.db.prepare('INSERT INTO my_blocks VALUES (?, ?, ?, ?, ?, ?)').run('blk_twin', w.projectId, '构建', JSON.stringify(first.block), Date.now() + 1, Date.now() + 1);
  const twins = await blocks();
  const res = await w.post('/api/my-blocks', step('make all'));
  expect(res.statusCode).toBe(409);
  expect(res.json().choices.map((x: MyBlock) => x.id)).toEqual(twins.map((x) => x.id));
  expect(await blocks()).toEqual(twins);
  const chosen = await w.post('/api/my-blocks', { ...step('make all'), id: 'blk_twin' });
  expect(chosen.statusCode).toBe(200);
  expect((await blocks()).map((x) => (x.block as { command?: string }).command)).toEqual(['make', 'make all']);
  expect((await w.post('/api/my-blocks', { ...step('x'), id: 'blk_none' })).statusCode).toBe(404);
});

it('never removes or merges the pipelines there are', async () => {
  for (let i = 0; i < 2; i += 1) expect((await w.post('/api/pipelines', body())).statusCode).toBe(201);
  const before = count();
  const old = (await w.get(`/api/pipelines?projectId=${w.projectId}`)).pipelines;
  // The second way of saving there was is gone.
  expect((await w.post('/api/definitions', body())).statusCode).toBe(404);
  await w.post('/api/my-blocks', step('make'));
  expect(count()).toEqual(before);
  expect((await w.get(`/api/pipelines?projectId=${w.projectId}`)).pipelines).toEqual(old);
});
