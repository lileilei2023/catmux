import { existsSync } from 'node:fs';
import { afterEach, expect, it } from 'vitest';
import { BUILTIN_PIPELINES, type HistoryResponse, type ItemDetail, type Run, type TrainDetail, type TrainView } from '@relay/shared';
// The app comes first: its modules refer to each other and load in that order.
import { done, report, world, type World, type WorldOptions } from './flow-world.js';
import { noticeMerged } from '../scheduler/finish.js';
import { stagesOf } from '../scheduler/record.js';

let w: World;
const start = async (o?: WorldOptions) => (w = await world(o));
afterEach(async () => { await w?.close(); });

const item = (title: string, lane: string) => ({ title, accept: [`${title}能用`], lane });
const open = async (): Promise<TrainView[]> => (await w.get(`/api/trains/open?projectId=${w.projectId}`)).trains;
const past = (query = ''): Promise<HistoryResponse> => w.get(`/api/history?projectId=${w.projectId}&q=${encodeURIComponent(query)}`);
const engine = () => w.handle.engine;

it('follows a train from boarding to history, with what went wrong on the way', async () => {
  await start({ config: { testCmd: 'test ! -e bad.txt', releaseCmd: 'true' } });
  const chat = await w.begin([item('甲', 'A'), item('乙', 'B')]);
  w.commit(w.lane('B'), 'b.txt', 'b\n', 2);
  w.chat.mutter(chat, report(done(2), 'B'));
  await w.wait(() => w.flow.listRuns({ taskId: w.lane('B').id }).some((x) => x.block === 'merge' && x.status === 'passed'));

  let [view] = await open();
  expect(view).toMatchObject({ phase: 'boarding', step: '还有 1 条 lane 没做完', pipeline: '直接做', cautions: [], waiting_since: null });
  expect(view.lanes.map((x) => [x.key, x.state])).toEqual([['A', 'building'], ['B', 'aboard']]);
  expect(view.stages.map((x) => x.state)).toEqual(['todo', 'todo', 'todo', 'todo']);
  expect(view.lanes[1].stages.every((x) => x.state === 'passed')).toBe(true);

  // A fails its check once and is repaired.
  w.commit(w.lane('A'), 'bad.txt', 'x\n', 1);
  w.chat.say(chat, report(done(1), 'A'));
  await w.wait(() => w.lane('A').status === 'repairing');
  [view] = await open();
  expect(view.lanes[0].stages.find((x) => x.kind === 'check')).toMatchObject({ state: 'todo', failures: 1 });
  await w.wait(() => w.chat.to(chat).length === 3);
  w.git('-C', w.lane('A').worktree_path!, 'rm', '-q', 'bad.txt');
  w.commit(w.lane('A'), 'a.txt', 'a\n', 1);
  w.chat.say(chat, report(done(1), 'A'));
  const card = await w.confirmed();
  [view] = await open();
  expect(view).toMatchObject({ phase: 'asking', step: '等你确认发车', waiting_since: card.created_at });
  expect((await past()).total).toBe(0);

  await w.depart();
  await w.wait(() => w.train().released_at && (w.train().block_index ?? 0) >= 4);
  expect(await open()).toEqual([]);
  const detail: TrainDetail = await w.get(`/api/trains/${w.train().id}`);
  expect(detail).toMatchObject({ phase: 'done', step: '已发布', release_command: 'true', cautions: [{ level: 'info', text: '中途失败过 1 次' }] });
  expect(detail.stages.map((x) => [x.kind, x.state])).toEqual([['check', 'passed'], ['confirm', 'passed'], ['merge', 'passed'], ['release', 'passed']]);
  expect(detail.stages[3].run_id).toBeTruthy();
  expect(detail.checks.find((x) => x.label === '单元测试')?.status).toBe('pass');
  expect(detail.needs.map((x) => x.status)).toEqual(['resolved']);
  expect(detail.ended_at).toBeGreaterThanOrEqual(detail.train.created_at);

  const all = await past();
  expect(all.total).toBe(1);
  expect(all.entries[0]).toMatchObject({ kind: 'train', id: w.train().id, outcome: 'released', sha: w.train().merged_sha, branch: 'main' });
  expect(all.entries[0].items.map((x) => x.number)).toEqual([1, 2]);
  for (const query of ['#2', '乙', w.train().merged_sha!.slice(0, 8)]) expect((await past(query)).total).toBe(1);
  for (const query of ['#7', '丙', 'deadbee']) expect((await past(query)).total).toBe(0);
  expect((await w.handle.app.inject({ url: '/api/trains/none' })).statusCode).toBe(404);
});

it('says beforehand that a train without a confirmation leaves by itself, and that a stopped lane stays behind', async () => {
  await start({ config: { testCmd: 'true' } });
  const chat = await w.begin([item('甲', 'A'), item('乙', 'B')]);
  const train = BUILTIN_PIPELINES[0];
  w.flow.pinPipeline('trains', w.train().id, { ...train, train: train.train.map((x) => (x.kind === 'confirm' ? { ...x, on: false } : x)) });
  w.chat.mutter(chat, report([{ id: 2, status: 'blocked', verify: '缺密钥' }], 'B'));
  await w.wait(() => w.lane('B').status === 'frozen');
  const [view] = await open();
  expect(view.lanes.map((x) => x.state)).toEqual(['building', 'stopped']);
  expect(view.cautions.map((x) => x.text)).toEqual(expect.arrayContaining(['有 1 条 lane 停下了，发车不会带上', '没有「确认」，全部上车后会自动合进 main，不会先问你']));
});

it('closes lanes the user merged by hand, dates them by the merge, and leaves the worktree alone', async () => {
  await start({ pipeline: 'builtin:changes_only' });
  const chat = await w.begin([item('甲', 'A'), item('乙', 'B'), item('丙', 'C')]);
  for (const [key, id] of [['A', 1], ['B', 2], ['C', 3]] as const) w.commit(w.lane(key), `${key}.txt`, `${key}\n`, id);
  w.chat.say(chat, report(done(1), 'A') + '\n' + report(done(2), 'B') + '\n' + report(done(3), 'C'));
  await w.wait(() => ['A', 'B', 'C'].every((x) => w.lane(x).status === 'pr_ready'));
  const seen = new Map<string, string>();
  await noticeMerged(engine(), seen);
  expect(w.items().map((x) => x.status)).toEqual(['ready', 'ready', 'ready']);

  // A is merged as it is. B is merged and its branch and worktree are thrown away. C still waits.
  const [a, b] = [w.lane('A'), w.lane('B')];
  const at = Math.floor(Date.now() / 1000) * 1000 + 1000;
  await new Promise((r) => setTimeout(r, at - Date.now() + 20));
  w.git('merge', '-q', '--no-ff', '-m', 'by hand', a.branch_name!);
  const merge = w.git('rev-parse', 'main');
  w.git('merge', '-q', '--no-ff', '-m', 'by hand too', b.branch_name!);
  w.git('worktree', 'remove', b.worktree_path!);
  w.git('branch', '-D', b.branch_name!);
  await noticeMerged(engine(), seen);

  expect(w.items().map((x) => x.status)).toEqual(['done', 'done', 'ready']);
  expect(w.items()[0]).toMatchObject({ note: '已合进 main（不是 Saidone 合的）', closed_at: Number(w.git('show', '-s', '--format=%ct', merge)) * 1000 });
  expect(existsSync(a.worktree_path!)).toBe(true);
  expect(w.lane('A').candidate_sha).toBe(merge);
  const found = await past(merge.slice(0, 7));
  expect(found.entries).toMatchObject([{ kind: 'lane', outcome: 'merged', sha: merge, cautions: [{ level: 'warn', text: '没跑过检查命令' }] }]);
  const detail: ItemDetail = await w.get(`/api/items/${w.items()[0].id}`);
  expect(detail.stops).toEqual([]);
});

it('does not take a lane without commits for a merged one', async () => {
  await start({ pipeline: 'builtin:changes_only' });
  await w.begin([item('甲', 'A')]);
  const lane = w.lane('A');
  engine().setTask(lane.id, { status: 'pr_ready' });
  engine().setItem(w.items()[0].id, { status: 'ready' });
  await noticeMerged(engine(), new Map());
  expect(w.lane('A').status).toBe('pr_ready');
});

it('gives each of two checks its own result', () => {
  const run = (block: string, status: string, summary = '') => ({ kind: 'block', block, status, summary, started_at: 1, ended_at: 2, log_ref: null }) as unknown as Run;
  const blocks = (['check', 'review', 'check'] as const).map((kind) => ({ kind, on: true }));
  const runs = [run('check', 'failed'), run('check', 'passed', 'first'), run('review', 'passed'), run('check', 'running', 'second')];
  expect(stagesOf(blocks, runs, 2).map((x) => [x.state, x.summary, x.failures])).toEqual([['passed', 'first', 1], ['passed', '', 0], ['running', 'second', 0]]);
  expect(stagesOf(blocks, runs.slice(0, 2), 0)[0].state).toBe('todo');
  expect(stagesOf(blocks, [], 3)[0]).toMatchObject({ state: 'skipped', summary: '没有留下记录' });
});
