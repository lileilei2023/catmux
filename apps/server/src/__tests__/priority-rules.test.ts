import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { done, plan, report, world, type World, type WorldOptions } from './flow-world.js';
import type { Departure, HomeEntry, Item, PoolState, Priority, Task, TrainDetail } from '@relay/shared';

let w: World;
const open = async (o?: WorldOptions) => (w = await world(o));
afterEach(async () => { await w?.close(); });

const add = async (title: string, priority: Priority, extra: object = {}): Promise<Item> => {
  const item = (await w.post('/api/items', { project_id: w.projectId, title, accept: [`${title}能用`], priority })).json() as Item;
  return Object.keys(extra).length ? w.flow.updateItem(item.id, extra)! : item;
};
const tick = () => w.handle.automation.tick();
const asks = (priority?: Priority) => w.cards('batch_ready').filter((x) => !priority || x.payload.priority === priority);
const why = async (item: Item) => ((await w.get('/api/home')).entries as HomeEntry[]).find((x) => x.item.id === item.id)!.step;
const configure = (config: object) => w.db.updateProject(w.projectId, { config: { ...w.db.getProject(w.projectId)!.config, ...config } });
const start = async (ids: string[]) => { const res = await w.post('/api/items/start', { ids }); expect(res.statusCode, res.body).toBe(202); return res.json() as { tasks: Task[]; session?: { id: string } }; };
const chats = () => w.db.listSessions({ projectId: w.projectId });
const live = { config: { testCmd: 'true', releaseCmd: 'ls >> "$HOME/released"' } };

it('asks once for P0 at once, for P1 when enough came together, and never for P2', async () => {
  await open();
  const p2 = await add('慢慢来', 'P2');
  const first = await add('一', 'P1');
  await tick();
  expect(asks()).toHaveLength(0);
  expect(await why(p2)).toBe('P2 只积累，已攒 1/10 条');
  expect(await why(first)).toBe('P1 已攒 1/5 条');
  for (const x of ['二', '三']) await add(x, 'P1');
  await tick();
  expect(asks()).toHaveLength(0);
  expect(await why(first)).toBe('P1 已攒 3/5 条');
  for (const x of ['四', '五']) await add(x, 'P1');
  await tick(); await tick();
  expect(asks()).toHaveLength(1);
  expect(asks('P1')[0]).toMatchObject({ title: 'P1 攒了 5 条，可以一起开始', payload: { itemIds: expect.arrayContaining([first.id]) } });
  expect(await why(first)).toBe('P1 已攒 5/5 条，等你点开始');
  // Reminding is all it does with a subscription.
  expect(chats()).toHaveLength(0);
  await w.restart(); await tick();
  expect(asks()).toHaveLength(1);

  const urgent = await add('急', 'P0');
  await tick();
  expect(asks('P0')[0].title).toBe('有一条 P0，要立即开始');
  expect(await why(urgent)).toBe('P0，等你点开始');

  // "Not now" is an answer, also after a restart. Only something new is asked about again.
  for (const card of asks()) await w.post(`/api/needs-you/${card.id}/resolve`, { resolution: { decision: 'dismiss' }, status: 'dismissed' });
  await tick(); await w.restart(); await tick();
  expect(asks()).toHaveLength(0);
  expect(await why(urgent)).toBe('P0，提醒过了，你还没开始');
  await add('六', 'P1');
  await tick();
  expect(asks('P1')).toHaveLength(0);
  await add('也急', 'P0');
  await tick();
  expect(asks('P0')[0].payload.itemIds).toHaveLength(2);

  // One click starts the batch in one chat; the question goes with it.
  await start(asks('P0')[0].payload.itemIds as string[]);
  await tick();
  expect(asks('P0')).toHaveLength(0);
  expect(chats()).toHaveLength(1);
  configure({ p1Batch: 2 });
  await w.restart(); await tick();
  expect(asks('P1')).toHaveLength(0);
}, 30_000);

it('withdraws a question whose requirements are gone, and asks nothing when told not to', async () => {
  await open({ config: { p1Batch: 2 } });
  const [a, b] = [await add('甲', 'P1'), await add('乙', 'P1')];
  await tick();
  expect(asks('P1')).toHaveLength(1);
  await w.handle.app.inject({ method: 'PATCH', url: `/api/items/${b.id}`, payload: { status: 'cancelled' } });
  await tick();
  expect(asks()).toHaveLength(0);
  await add('丙', 'P1');
  await tick();
  expect(asks('P1')).toHaveLength(1);
  configure({ rules: 'off' });
  await tick();
  expect(asks()).toHaveLength(0);
  expect(await why(a)).toBe('还没开始');
});

it('counts no outsider\'s issue until it was confirmed', async () => {
  await open();
  const item = await add('外面的', 'P00', { source: 'issue', issue_number: 7, issue_author: 'stranger', external: true });
  await tick();
  expect(asks()).toHaveLength(0);
  expect(await why(item)).toBe('外部的人提的，等你确认');
  await w.handle.app.inject({ method: 'PATCH', url: `/api/items/${item.id}`, payload: { confirmed: true } });
  await tick();
  expect(asks('P00')).toHaveLength(1);
});

it('takes a P00 to main and out by itself on a train of its own, past one that is waiting', async () => {
  await open(live);
  // An ordinary train stands ready and is still being added to.
  const chat = await w.begin([{ title: '普通', accept: [], lane: 'A' }, { title: '还在做', accept: [], lane: 'B' }]);
  w.commit(w.lane('A'), 'normal.txt', 'n\n', 1);
  w.chat.say(chat, report(done(1), 'A'));
  await w.wait(() => w.lane('A').status === 'boarded');
  const usual = w.train();

  const [one, two] = [await add('线上挂了', 'P00'), await add('也挂了', 'P00')];
  await tick();
  expect(asks('P00')[0].payload.itemIds).toHaveLength(2);
  const { tasks } = await start([one.id, two.id]);
  // Each on its own: neither waits for the other.
  expect(tasks).toHaveLength(2);
  const trains = tasks.map((x) => w.db.getTask(x.id)!.train_id!);
  expect(new Set([...trains, usual.id]).size).toBe(3);
  expect(trains.map((id) => w.db.getTrain(id)!.express)).toEqual([true, true]);
  const lane = w.db.getTask(tasks[0].id)!;
  w.commit(lane, 'hotfix.txt', 'x\n', one.number);
  w.chat.say(lane.session_id!, report(done(one.number)));
  await w.wait(() => w.handle.engine.trainOver(w.db.getTrain(trains[0])!));
  expect(w.onMain('hotfix.txt')).toBe('x');
  // Nothing of the others went along.
  expect(w.onMain('normal.txt')).toBeNull();
  expect(readFileSync(join(w.home, 'released'), 'utf8')).toBe('a.txt\nhotfix.txt\n');
  expect(w.cards('confirm_departure')).toHaveLength(0);
  const view: TrainDetail = await w.get(`/api/trains/${trains[0]}`);
  expect(view.runs.find((x) => x.block === 'confirm')).toMatchObject({ status: 'passed', summary: expect.stringContaining('按 P00 规则自动放行') });
  expect(view.cautions.map((x) => x.text)).toContain('按 P00 规则自动上线，没有经过人工确认');
  expect(w.db.getTrain(usual.id)!.merged_sha).toBeNull();
  // What boards later still takes the ordinary train, and still asks.
  w.commit(w.lane('B'), 'b.txt', 'b\n', 2);
  w.chat.say(chat, report(done(2), 'B'));
  await w.confirmed();
  expect(w.lane('B').train_id).toBe(usual.id);
  await w.post(`/api/trains/${usual.id}/depart`);
  await w.wait(() => w.onMain('normal.txt') === 'n' && w.onMain('hotfix.txt') === 'x');
}, 60_000);

async function p00(extra: object = {}): Promise<{ item: Item; lane: Task }> {
  const item = await add('急', 'P00', extra);
  const { tasks } = await start([item.id]);
  const lane = w.db.getTask(tasks[0].id)!;
  w.commit(lane, 'hotfix.txt', 'x\n', item.number);
  w.chat.say(lane.session_id!, report(done(item.number)));
  return { item, lane };
}

it('asks before a P00 leaves without checks, and says why', async () => {
  await open({ config: { releaseCmd: 'touch "$HOME/released"' } });
  await p00();
  const card = await w.confirmed();
  expect(card.payload.detail).toContain('P00 没有自动上线：没有配置检查命令');
  expect((await w.get(`/api/trains/${w.train().id}/departure`) as Departure).asks_because).toEqual(['没有配置检查命令']);
  expect(w.onMain('hotfix.txt')).toBeNull();
  // A person may still send it.
  await w.depart();
  await w.wait(() => existsSync(join(w.home, 'released')));
}, 30_000);

it('asks before an outsider\'s P00 leaves, even though the user started it, and in a pipeline that never asks', async () => {
  await open(live);
  const p = w.flow.getPipeline('builtin:train')!;
  const own = w.flow.createPipeline(w.projectId, { name: '不问', lane: p.lane, train: p.train.filter((x) => x.kind !== 'confirm') });
  w.db.updateProject(w.projectId, { pipeline_id: own.id });
  await p00({ source: 'issue', issue_number: 7, issue_author: 'stranger', external: true });
  const card = await w.confirmed();
  expect(card.payload.detail).toContain('是外部的人提的，还没确认过');
  expect(w.onMain('hotfix.txt')).toBeNull();
  await w.restart();
  await new Promise((r) => setTimeout(r, 200));
  expect(w.onMain('hotfix.txt')).toBeNull();
}, 30_000);

it('stops a P00 whose checks fail, before anything is merged', async () => {
  await open({ config: { testCmd: 'test ! -f hotfix.txt', releaseCmd: 'touch "$HOME/released"' } });
  const { item, lane } = await p00();
  // Fixed once in its chat, like any other lane.
  await w.wait(() => w.chat.to(lane.session_id!).length === 2);
  w.chat.say(lane.session_id!, report(done(item.number)));
  await w.wait(() => w.cards('lane_blocked')[0]);
  expect(w.onMain('hotfix.txt')).toBeNull();
  expect(existsSync(join(w.home, 'released'))).toBe(false);
}, 30_000);

it('does not mix a P00 into a lane its chat is building, nor anything into the P00\'s', async () => {
  await open(live);
  const chat = await w.begin([{ title: '普通', accept: [], lane: 'A' }]);
  const item = await add('急', 'P00');
  const res = (await w.post('/api/items/start', { ids: [item.id], session_id: chat })).json();
  expect(res.tasks[0].id).not.toBe(w.lane('A').id);
  await w.wait(() => w.lane(`P00-${item.number}`)?.worktree_path);
  w.chat.say(chat, plan([{ title: '再来一个', accept: [], lane: `P00-${item.number}` }]));
  await w.wait(() => w.items().length === 3 && w.items()[2].task_id);
  expect(w.flow.listItems({ taskId: res.tasks[0].id }).map((x) => x.id)).toEqual([item.id]);
}, 30_000);

it('starts by itself only with an API key, one batch at a time, and not twice after a restart', async () => {
  await open({ api: true, config: { ...live.config, p1Batch: 2, rules: 'auto' } });
  expect((await w.get(`/api/projects/${w.projectId}/pool`) as PoolState)).toMatchObject({ mode: 'auto', auto_blocked: null });
  const [a, b] = [await add('甲', 'P1'), await add('乙', 'P1')];
  const urgent = await add('急', 'P0');
  await tick();
  expect(asks()).toHaveLength(0);
  // P0 and P1 are two batches; the second one waits for the first.
  expect(w.api.starts).toHaveLength(1);
  expect(w.db.listTasks({ projectId: w.projectId }).map((x) => [x.runner_mode, x.context?.auto])).toEqual([['api_sdk', true], ['api_sdk', true]]);
  expect(await why(a)).toContain('前面还有一条在做');
  await tick();
  expect(w.db.listTasks({ projectId: w.projectId })).toHaveLength(2);
  const first = w.flow.getItem(urgent.id)!;
  const lane = w.db.getTask(first.task_id!)!;
  w.commit(lane, 'p0.txt', 'x\n', urgent.number);
  w.api.say(lane.session_id!, report(done(urgent.number)));
  // P0 takes the next ordinary train, which asks as always.
  await w.confirmed();
  expect(w.onMain('p0.txt')).toBeNull();
  await w.restart();
  await tick(); await tick();
  expect(w.db.listTasks({ projectId: w.projectId })).toHaveLength(2);
  expect(w.api.starts).toHaveLength(1);
  expect(w.api.starts[0].prompt).toMatch(/甲[\s\S]*乙/);
  expect(w.flow.getItem(b.id)!.status).toBe('doing');
  expect(w.chat.starts).toHaveLength(0);
}, 40_000);

it('takes a P00 all the way without anybody when it may start by itself', async () => {
  await open({ api: true, config: { ...live.config, rules: 'auto' } });
  const item = await add('急', 'P00');
  await tick();
  const lane = w.db.getTask(w.flow.getItem(item.id)!.task_id!)!;
  // Its turn ends without a word: asked for once.
  w.api.say(lane.session_id!, '好了');
  await w.wait(() => w.api.to(lane.session_id!).length === 2);
  w.commit(lane, 'hotfix.txt', 'x\n', item.number);
  w.api.say(lane.session_id!, report(done(item.number)));
  await w.wait(() => w.train().released_at);
  expect(w.onMain('hotfix.txt')).toBe('x');
  expect(w.cards()).toHaveLength(0);
}, 30_000);

it('only reminds where it may not work by itself', async () => {
  await open({ config: { rules: 'auto' } });
  const item = await add('急', 'P0');
  await tick();
  expect(asks('P0')).toHaveLength(1);
  expect(chats()).toHaveLength(0);
  expect(await why(item)).toBe('P0，等你点开始');
  configure({ rules: 'remind' });
  const res = await w.handle.app.inject({ method: 'PATCH', url: `/api/projects/${w.projectId}`, payload: { config: { rules: 'auto' } } });
  expect(res.statusCode).toBe(409);
  expect(res.json().error).toContain('没有配置 API Key');
});

it('stops once when it could not start by itself, instead of trying again and again', async () => {
  await open({ api: true, config: { rules: 'auto', setupCmd: 'exit 3' } });
  const item = await add('急', 'P0');
  await tick(); await tick(); await tick();
  expect(w.cards('lane_blocked')).toHaveLength(1);
  expect(w.api.starts).toHaveLength(0);
  expect(w.flow.getItem(item.id)!.status).toBe('blocked');
});
