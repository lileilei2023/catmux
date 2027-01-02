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

it('changes the pipeline that is saved over, and makes no second one', async () => {
  const first = (await w.post('/api/pipelines', body())).json();
  const res = await w.handle.app.inject({ method: 'PUT', url: `/api/pipelines/${first.id}`, payload: body({ description: '新的', train: [], lane: train.lane.filter((x) => x.kind !== 'merge') }) });
  expect(res.statusCode).toBe(200);
  expect(res.json()).toMatchObject({ id: first.id, description: '新的', train: [] });
  expect(await own()).toEqual([res.json()]);
  // A template of the same name belongs to somebody else.
  const shared = (await w.post('/api/pipelines', body({ project_id: null }))).json();
  expect(shared.id).not.toBe(first.id);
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
});

it('asks which block is meant when several have the name already', async () => {
  const add = () => w.db.db.prepare('INSERT INTO my_blocks VALUES (?, ?, ?, ?, ?, ?)');
  const first = (await w.post('/api/my-blocks', step('make'))).json();
  add().run('blk_twin', w.projectId, '构建', JSON.stringify(first.block), Date.now() + 1, Date.now() + 1);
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
  const before = await own();
  await w.post('/api/my-blocks', step('make'));
  expect((await w.post('/api/pipelines', body())).statusCode).toBe(201);
  expect((await own()).slice(0, 2)).toEqual(before);
  expect(await own()).toHaveLength(3);
});
