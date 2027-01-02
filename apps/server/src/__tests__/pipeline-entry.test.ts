// Every way into work goes by the pipeline the project uses: a message in a chat, a start from the pool, a
// departure by the clock and a change of pipeline. One without steps before the split walks its own.

import { afterEach, expect, it } from 'vitest';
import type { HomeEntry, Item, PipelineBlock } from '@relay/shared';
import { done, plan, report, world, type World } from './flow-world.js';

let w: World;
afterEach(async () => { await w?.close(); });

const blocks = (...kinds: string[]) => kinds.map((kind) => ({ kind, on: true })) as PipelineBlock[];
const item = (title: string, lane = 'A') => ({ title, accept: [], lane });
const kinds = (list: PipelineBlock[]) => list.filter((x) => x.on).map((x) => x.kind);
const make = (name: string, lane: string[], train: string[] = [], extra: object = {}) =>
  w.flow.createPipeline(w.projectId, { name, description: '', lane: blocks(...lane), train: blocks(...train), ...extra });
const use = (id: string) => w.handle.app.inject({ method: 'PATCH', url: `/api/projects/${w.projectId}`, payload: { pipeline_id: id } });
const pinned = (key: string) => w.flow.pinnedPipeline('tasks', w.lane(key).id)!;
const home = async () => (await w.get(`/api/home?projectId=${w.projectId}`)).entries as HomeEntry[];
const SHORT = ['prepare', 'develop', 'check'];

it('goes by it from a chat, and new requirements do not join a lane begun with the one before', async () => {
  w = await world();
  const first = make('甲线', SHORT); const second = make('乙线', [...SHORT, 'open_pr']);
  await use(first.id);
  const chat = await w.begin([item('甲')]);
  expect(pinned('A')).toMatchObject({ id: first.id, train: [] });
  await use(second.id);
  // The lane at work says which pipeline the project uses by now, and offers to go over.
  expect((await home())[0].newer).toMatchObject({ id: second.id, name: '乙线', other: true });
  w.chat.say(chat, plan([item('乙')]));
  await w.wait(() => w.lanes().length === 2);
  const [, next] = w.lanes();
  expect(next.lane_key).not.toBe('A');
  expect(w.flow.pinnedPipeline('tasks', next.id)).toMatchObject({ id: second.id });
  expect((await w.post('/api/tasks/newer-pipeline', { task_ids: [w.lane('A').id] })).statusCode).toBe(200);
  expect(pinned('A').id).toBe(second.id);
  expect((await home()).some((x) => x.newer)).toBe(false);
});

it('says why a lane cannot go over to the one in use', async () => {
  w = await world();
  const boards = make('上车', [...SHORT, 'merge'], ['merge']); const alone = make('单独', SHORT);
  await use(boards.id);
  await w.begin([item('甲')]);
  await use(alone.id);
  expect((await home())[0].newer).toMatchObject({ other: true, next: [], blocked: expect.stringContaining('不合并') });
  expect((await w.post('/api/tasks/newer-pipeline', { task_ids: [w.lane('A').id] })).statusCode).toBe(409);
});

it('goes by it when started from the pool, without steps before the split and without a train of another', async () => {
  w = await world();
  const own = make('自己的', SHORT, [], {
    plan: [{ id: 'q', kind: 'ask', on: true, name: '现状', prompt: '看代码' }, { id: 's', kind: 'split', on: true }],
  });
  await use(own.id);
  const made = (await w.post('/api/items', { project_id: w.projectId, title: '甲', accept: [] })).json() as Item;
  const res = await w.post('/api/items/start-batch', { groups: [{ ids: [made.id], prompt: '做' }], launch: { agent_cli: 'claude', model: null, effort: 'default', fast_mode: false, permission_mode: 'ask' } });
  expect(res.statusCode, res.body).toBeLessThan(300);
  const task = w.db.getTask(res.json().tasks[0].id)!;
  expect(w.flow.pinnedPipeline('tasks', task.id)).toMatchObject({ id: own.id, lane: own.lane, train: [] });
});

it('leaves by the clock with the train of the pipeline in use', async () => {
  w = await world({ config: { releaseCmd: 'true' } } as never);
  const without = make('没有班车', SHORT); const with_ = make('有班车', [...SHORT, 'merge'], ['check', 'merge']);
  const timetable = () => w.post('/api/departures', { project_id: w.projectId, cron_expr: '0 18 * * *', timezone: 'Asia/Shanghai' });
  await use(without.id);
  expect((await timetable()).statusCode).toBe(409);
  await use(with_.id);
  const time = (await timetable()).json();
  const chat = await w.begin([item('甲')]);
  w.commit(w.lane('A'), 'x.txt', 'x\n', 1);
  w.chat.say(chat, report(done(1)));
  await w.wait(() => w.lane('A').status === 'boarded');
  expect(kinds(w.flow.pinnedPipeline('tasks', w.lane('A').id)!.train)).toEqual(['check', 'merge']);
  await w.handle.automation.tick(w.flow.getDeparture(time.id)!.next_run_at! + 20_000);
  await w.wait(() => w.onMain('x.txt') === 'x');
}, 40_000);

it('changes to a pipeline with steps before the split, for a stopped lane and for the project', async () => {
  w = await world();
  const first = make('甲线', SHORT); const second = make('带调研', SHORT, [], {
    plan: [{ id: 's', kind: 'split', on: true }],
  });
  await use(first.id);
  const chat = await w.begin([item('甲')]);
  w.chat.say(chat, report([{ id: 1, status: 'blocked', verify: '要换一条流水线' }]));
  await w.wait(() => w.cards('lane_blocked')[0]);
  expect((await w.post(`/api/tasks/${w.lane('A').id}/pipeline`, { pipeline_id: second.id })).statusCode).toBe(200);
  expect(pinned('A').id).toBe(second.id);
  expect((await use(second.id)).statusCode).toBe(200);
  expect((await home()).some((x) => x.newer)).toBe(false);
});

it('follows a new name, names another pipeline with the same steps, and tells open pages when the choice changes', async () => {
  w = await world();
  const first = make('甲线', SHORT); const second = make('乙线', SHORT);
  await use(first.id);
  await w.begin([item('甲')]);
  const seen: string[] = [];
  const broadcast = w.handle.sse.broadcast.bind(w.handle.sse);
  w.handle.sse.broadcast = (x) => { seen.push(x.type); return broadcast(x); };
  await w.handle.app.inject({ method: 'PUT', url: `/api/pipelines/${first.id}`, payload: { name: '改名后', lane: first.lane, train: [] } });
  expect((await home())[0]).toMatchObject({ pipeline: { id: first.id, name: '改名后' } });
  expect((await home())[0].newer).toBeUndefined();
  await use(second.id);
  expect(seen.filter((x) => x === 'pipelines')).toHaveLength(2);
  expect((await home())[0].newer).toMatchObject({ id: second.id, other: true });
  expect((await w.post('/api/tasks/newer-pipeline', { task_ids: [w.lane('A').id] })).statusCode).toBe(200);
  expect(pinned('A').id).toBe(second.id);
});
