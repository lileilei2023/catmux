import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import type { PipelineBlock } from '@relay/shared';
import { done, report, world, type World, type WorldOptions } from './flow-world.js';

let w: World;
const start = async (o?: WorldOptions) => (w = await world(o));
afterEach(async () => { await w?.close(); });

const item = (title: string) => ({ title, accept: [`${title}能用`], lane: 'A' });
const blocks = (...kinds: string[]) => kinds.map((kind) => ({ kind, on: true })) as PipelineBlock[];
const LANE = ['prepare', 'develop', 'check', 'open_pr', 'merge'];
const make = (name: string, prompt: string, lane = LANE, train = ['check', 'confirm', 'merge']) =>
  w.flow.createPipeline(w.projectId, { name, description: '', lane: blocks(...lane).map((x) => (x.kind === 'develop' ? { ...x, prompt } : x)), train: blocks(...train) });
const use = (id: string) => w.db.updateProject(w.projectId, { pipeline_id: id });
const swap = (task: string, pipeline_id: string) => w.post(`/api/tasks/${task}/pipeline`, { pipeline_id });
const blocked = (...ids: number[]) => report(ids.map((id) => ({ id, status: 'blocked', verify: '本线程只准改说明文字，需改走日常' })));

it('sends a stopped lane on by another pipeline, from developing, in the same worktree', async () => {
  await start();
  const quick = make('快速', '只改说明文字'); const daily = make('日常', '只做本组需求');
  use(quick.id);
  const chat = await w.begin([item('甲'), item('乙')]);
  const lane = w.lane('A');
  w.chat.say(chat, blocked(1, 2));
  const card = await w.wait(() => w.cards('lane_blocked')[0]);
  expect(card.payload.pipelineId).toBe(quick.id);
  // Each requirement has its own reason, without the number and title in front.
  expect(w.items().map((x) => x.note)).toEqual(Array(2).fill('本线程只准改说明文字，需改走日常'));
  // The chat has one line of it, and the rest to unfold.
  const said = w.db.listEvents(chat).filter((x) => x.payload.code === 'relay_flow').at(-1)!;
  expect(String(said.payload.message).length).toBeLessThan(100);
  expect(said.payload.detail).toBe(card.payload.detail);

  expect((await swap(lane.id, quick.id)).statusCode).toBe(409);
  expect((await swap(lane.id, 'pip_none')).statusCode).toBe(404);
  expect(w.cards('lane_blocked')).toHaveLength(1);
  // Two clicks at once count as one.
  const both = await Promise.all([swap(lane.id, daily.id), swap(lane.id, daily.id)]);
  expect(both.map((x) => x.statusCode).sort()).toEqual([200, 409]);
  await w.wait(() => w.chat.to(chat).length === 3);
  const told = w.chat.to(chat)[2];
  expect(told).toContain('从「快速」换成「日常」');
  expect(told).toContain('流水线对开发的要求：只做本组需求');
  expect(told).not.toContain('只改说明文字');
  expect(w.cards('lane_blocked')).toEqual([]);
  expect(w.lane('A')).toMatchObject({ id: lane.id, worktree_path: lane.worktree_path, train_id: lane.train_id });
  expect(w.flow.listItemLog(w.items()[0].id)).toMatchObject([{ action: 'pipeline', detail: expect.stringContaining('「日常」') }]);

  w.commit(lane, 'x.txt', 'x\n', 1); w.commit(lane, 'y.txt', 'y\n', 2);
  w.chat.say(chat, report(done(1, 2)));
  await w.wait(() => w.lane('A').status === 'boarded');
});

it('changes to a pipeline without a train, but not when the work of others would come along', async () => {
  await start();
  const quick = make('快速', '只改说明文字'); const alone = make('单独', '随便改', ['prepare', 'develop', 'check'], []);
  use(quick.id);
  const a = await w.begin([item('甲')]);
  w.chat.say(a, blocked(1));
  await w.wait(() => w.cards('lane_blocked')[0]);
  expect((await swap(w.lane('A').id, alone.id)).statusCode).toBe(200);
  await w.wait(() => w.chat.to(a).length === 3);
  expect(w.lane('A').train_id).toBeNull();
  expect(w.items()[0].train_id).toBeNull();

  const b = await w.begin([item('乙')]);
  const first = w.lane('A');
  w.commit(first, 'b.txt', 'b\n', 2);
  w.chat.say(b, report(done(2)));
  await w.wait(() => w.db.getTask(first.id)!.status === 'boarded');
  const c = await w.begin([item('丙')]);
  const second = w.lane('A');
  w.chat.say(c, blocked(3));
  await w.wait(() => w.cards('lane_blocked')[0]);
  const res = await swap(second.id, alone.id);
  expect([res.statusCode, res.json().code]).toEqual([409, 'ON_TRAIN']);
  expect(w.db.getTask(second.id)!.status).toBe('frozen');
});

it('tells the next lane where the work was written before, and not about what is on main', async () => {
  await start();
  const chat = await w.begin([item('甲'), item('乙')]);
  const old = w.lane('A');
  w.commit(old, 'x.txt', 'x\n', 1); w.commit(old, 'x2.txt', 'x\n', 1); w.commit(old, 'y.txt', 'y\n', 2);
  w.chat.say(chat, '先到这里。');
  await w.wait(() => w.db.getSession(chat)!.status === 'idle');
  for (const x of w.items()) expect((await w.post(`/api/items/${x.id}/release`)).statusCode).toBe(200);
  // The second one has reached main by another way.
  w.git('cherry-pick', w.git('rev-parse', old.branch_name!)); 
  const daily = make('日常', '只做本组需求');
  const launch = { agent_cli: 'claude', model: null, effort: 'default', fast_mode: false, permission_mode: 'full_access', pipeline_id: daily.id };
  const ids = w.items().map((x) => x.id);
  expect((await w.post('/api/items/start-batch', { groups: [{ ids, prompt: '做' }], launch: { ...launch, pipeline_id: 'pip_none' } })).statusCode).toBe(409);
  const res = await w.post('/api/items/start-batch', { groups: [{ ids, prompt: '做' }], launch });
  expect(res.statusCode).toBe(202);
  const task = w.db.getTask(res.json().tasks[0].id)!;
  expect(w.flow.pinnedPipeline('tasks', task.id)?.id).toBe(daily.id);
  const prompt = w.chat.starts.at(-1)!.prompt!;
  expect(prompt).toContain(`分支 ${old.branch_name}（#1、#2）`);
  expect(prompt).toContain('cherry-pick');
  // Oldest first, so that they can be taken over in this order.
  expect(prompt.indexOf('改 x.txt')).toBeLessThan(prompt.indexOf('改 x2.txt'));
  expect(prompt.indexOf('改 x2.txt')).toBeLessThan(prompt.indexOf('改 y.txt'));
});

it('finds nothing where nothing was written, or only on main', async () => {
  await start();
  writeFileSync(join(w.cwd, 'm.txt'), 'm\n');
  w.git('add', '.'); w.git('commit', '-qm', '改 m\n\nRelay-Item: 1');
  const chat = await w.begin([item('甲')]);
  expect(w.chat.to(chat)[1]).not.toContain('以前已经有人写过');
});

it('does not make up a requirement for a lane that was emptied, when Relay starts again', async () => {
  await start();
  const chat = await w.begin([item('甲'), item('乙')]);
  w.chat.say(chat, blocked(1, 2));
  await w.wait(() => w.cards('lane_blocked')[0]);
  for (const x of w.items()) expect((await w.post(`/api/items/${x.id}/release`)).statusCode).toBe(200);
  await w.restart();
  await w.handle.engine.recovering;
  expect(w.items().map((x) => [x.number, x.status])).toEqual([[1, 'todo'], [2, 'todo']]);
  expect(w.cards('lane_blocked')).toEqual([]);
});

it('changes what is ahead of a lane at work, without stopping it', async () => {
  await start();
  const long = make('严谨', '都要验', LANE, ['check', 'review', 'confirm', 'merge']); const quick = make('快修', '只跑相关的');
  const alone = make('单独', 'x', ['prepare', 'develop', 'check'], []);
  use(long.id);
  const chat = await w.begin([item('甲')]);
  const lane = w.lane('A');
  expect((await swap(lane.id, alone.id)).statusCode).toBe(409);
  expect((await swap(lane.id, quick.id)).statusCode).toBe(200);
  expect((await swap(lane.id, quick.id)).statusCode).toBe(409);
  expect(w.lane('A')).toMatchObject({ status: 'running', block_index: lane.block_index });
  expect(w.chat.to(chat)).toHaveLength(2);
  w.commit(lane, 'x.txt', 'x\n', 1);
  w.chat.say(chat, report(done(1)));
  // The train goes by the same one: nothing is reviewed.
  await w.confirmed();
  expect(w.blocks(w.train().id).map((x) => x.block)).not.toContain('review');
});
