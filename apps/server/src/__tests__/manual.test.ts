import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import type { ItemDetail } from '@relay/shared';
// The app comes first: its modules refer to each other and load in that order.
import { done, report, world, type World, type WorldOptions } from './flow-world.js';

let w: World;
const start = async (o?: WorldOptions) => (w = await world(o));
afterEach(async () => { await w?.close(); });

const item = (title: string, lane = 'A') => ({ title, accept: [`${title}能用`], lane });
const numbered = (n: number) => w.items().find((x) => x.number === n)!;
const act = (n: number, what: 'complete' | 'release' | 'handover', body: object = {}) => w.post(`/api/items/${numbered(n).id}/${what}`, body);
const detail = (n: number): Promise<ItemDetail> => w.get(`/api/items/${numbered(n).id}`);
const refused = async (n: number) => Object.fromEntries((await detail(n)).actions.map((x) => [x.action, x.refused]));
const stop = (id: string) => w.chat.say(id, '先到这里。');
const state = () => JSON.stringify([w.lanes().map(({ updated_at: _, ...x }) => x), w.items().map(({ updated_at: _, ...x }) => x), w.cards(), w.items().map((x) => w.flow.listItemLog(x.id)),
  w.flow.listRuns({}), w.db.listSessions({ projectId: w.projectId }).map((x) => x.id)]);
/** Whatever is refused leaves everything as it was. */
async function refuses(n: number, what: Parameters<typeof act>[1], body: object, code: number, text: string) {
  const before = state();
  const res = await act(n, what, body);
  expect([res.statusCode, res.json().error]).toEqual([code, expect.stringContaining(text)]);
  expect(state()).toBe(before);
  return res.json();
}

it('marks a requirement as done with the user\'s reason, once, and lets the rest of the lane go on', async () => {
  await start();
  const chat = await w.begin([item('甲'), item('乙')]);
  const lane = w.lane('A');
  expect(await refused(1)).toMatchObject({ complete: null, pool: null, handover: expect.stringContaining('还在做') });
  await refuses(1, 'complete', { note: '  ' }, 400, '为什么算完成');
  // Two clicks at once count as one.
  const both = await Promise.all([act(1, 'complete', { note: '线上已经有了' }), act(1, 'complete', { note: '线上已经有了' })]);
  expect(both.map((x) => x.statusCode).sort()).toEqual([200, 409]);
  expect(numbered(1)).toMatchObject({ status: 'done', note: '线上已经有了', closed_at: expect.any(Number) });
  await refuses(1, 'complete', { note: '再来' }, 409, '已经完成');
  await refuses(1, 'release', {}, 409, '已经完成');
  await refuses(1, 'handover', {}, 409, '已经完成');
  const one = await detail(1);
  expect(one.actions).toEqual([]);
  expect(one.log).toMatchObject([{ action: 'complete', note: '线上已经有了', at: expect.any(Number) }]);

  w.commit(lane, 'b.txt', 'b\n', 2);
  w.chat.say(chat, report(done(2)));
  await w.wait(() => w.lane('A').status === 'boarded');
  expect(w.items().map((x) => x.status)).toEqual(['done', 'ready']);
  // Waiting for the departure it can be marked, but its code cannot be taken off.
  await w.confirmed();
  expect(await refused(2)).toEqual({ complete: null, pool: expect.stringContaining('代码已经在'), handover: expect.stringContaining('代码已经在') });
  await refuses(2, 'release', {}, 409, '代码已经在');
  expect((await act(2, 'complete', { note: '看过了' })).statusCode).toBe(200);
  await w.depart();
  await w.wait(() => w.train().merged_sha && w.lane('A').status === 'done');
  expect(numbered(2).note).toBe('看过了');
});

it('closes the lane with its last requirement and keeps worktree and branch', async () => {
  await start();
  const chat = await w.begin([item('甲')]);
  const lane = w.lane('A');
  w.chat.say(chat, report([{ id: 1, status: 'blocked', verify: '缺密钥' }]));
  await w.wait(() => w.cards('lane_blocked')[0]);
  expect((await act(1, 'complete', { note: '不需要了' })).statusCode).toBe(200);
  expect(w.lane('A').status).toBe('done');
  expect(w.cards()).toEqual([]);
  expect(existsSync(lane.worktree_path!)).toBe(true);
  expect(w.git('rev-parse', lane.branch_name!)).toBeTruthy();
  // And nothing comes back when Relay starts again.
  await w.restart();
  await w.handle.engine.recovering;
  expect(numbered(1).note).toBe('不需要了');
});

it('checks the commit against main', async () => {
  await start();
  await w.begin([item('甲'), item('乙'), item('丙')]);
  const lane = w.lane('A');
  w.commit(lane, 'a.txt', 'x\n', 1);
  const mine = w.git('rev-parse', lane.branch_name!);
  await refuses(1, 'complete', { note: '好了', commit: 'zzz' }, 400, '十六进制');
  await refuses(1, 'complete', { note: '好了', commit: 'deadbeef' }, 409, '找不到提交');
  expect(await refuses(1, 'complete', { note: '好了', commit: mine.slice(0, 9) }, 409, '不在 main 里')).toMatchObject({ code: 'COMMIT_NOT_ON_MAIN' });
  expect((await act(1, 'complete', { note: '好了', commit: mine.slice(0, 9), anyway: true })).statusCode).toBe(200);
  expect(numbered(1).commit_sha).toBe(mine);
  expect((await detail(1)).log[0].detail).toContain('不在 main 里，仍按你说的');

  writeFileSync(join(w.cwd, 'm.txt'), 'm\n');
  w.git('add', '-A'); w.git('commit', '-qm', '直接改的');
  const there = w.git('rev-parse', 'HEAD');
  expect((await act(2, 'complete', { note: '好了', commit: there })).statusCode).toBe(200);
  expect((await detail(2)).log[0].detail).toContain('已核对，在 main 里');
  w.git('revert', '--no-edit', there);
  await refuses(3, 'complete', { note: '好了', commit: there }, 409, '撤回');
});

it('puts a requirement back into the pool, from where it starts afresh', async () => {
  await start();
  const chat = await w.begin([item('甲'), item('乙')]);
  const lane = w.lane('A');
  w.commit(lane, 'a.txt', 'x\n', 1);
  expect(numbered(1).train_id).toBeTruthy();
  const both = await Promise.all([act(1, 'release', { note: '先放放' }), act(1, 'release', { note: '先放放' })]);
  expect(both.map((x) => x.statusCode)).toEqual([200, 409]);
  expect(numbered(1)).toMatchObject({ status: 'todo', task_id: null, train_id: null, verify: null, commit_sha: null });
  await refuses(1, 'release', {}, 409, '已经在需求池里');
  await refuses(1, 'handover', {}, 409, '还没有开始');
  const one = await detail(1);
  expect(one.actions).toEqual([{ action: 'complete', refused: null }]);
  expect(one.log).toMatchObject([{ action: 'pool', note: '先放放', detail: expect.stringContaining(lane.branch_name!) }]);
  expect(w.lane('A')).toMatchObject({ status: 'running', worktree_path: lane.worktree_path });
  // The last one takes the lane's reason to exist, not its work.
  expect((await act(2, 'release')).statusCode).toBe(200);
  expect(w.lane('A')).toMatchObject({ status: 'interrupted', train_id: null });
  expect(existsSync(join(lane.worktree_path!, 'a.txt'))).toBe(true);
  expect(w.git('log', '--format=%s', '-1', lane.branch_name!)).toBe('改 a.txt');
  stop(chat);
  expect((await w.post('/api/items/start', { ids: [numbered(1).id] })).statusCode).toBe(202);
  await w.wait(() => numbered(1).status === 'doing');
  expect(numbered(1).task_id).not.toBe(lane.id);
});

it('keeps the text of an issue that goes back to the pool', async () => {
  await start({ github: true });
  w.gh.issues = [{ number: 7, title: '登录坏了', body: '点了没反应', labels: [], state: 'open', user: { login: 'o' }, author_association: 'OWNER' }];
  await w.post(`/api/projects/${w.projectId}/sync-issues`);
  const chat = await w.say('你好'); stop(chat);
  expect((await w.post('/api/items/start', { ids: [w.items()[0].id], session_id: chat })).statusCode).toBe(202);
  await w.wait(() => w.chat.to(chat).length === 2);
  const lane = w.lanes().find((x) => x.worktree_path)!;
  expect((await act(1, 'release')).statusCode).toBe(200);
  const shell = w.db.getTask(numbered(1).task_id!)!;
  expect(shell).toMatchObject({ github_issue_num: 7, description: '点了没反应', block_index: null });
  expect(shell.id).not.toBe(lane.id);
  expect((await w.get(`/api/projects/${w.projectId}/pool`)).items ?? w.items()).toHaveLength(1);
  await refuses(1, 'release', {}, 409, '已经在需求池里');
  stop(chat);
  expect((await w.post('/api/items/start', { ids: [numbered(1).id], session_id: chat })).statusCode).toBe(202);
  await w.wait(() => w.chat.to(chat).length === 3);
  expect(w.chat.to(chat)[2]).toContain('点了没反应');
});

it('gives the lane to a chat that is there already, with its worktree and commits', async () => {
  await start();
  const chat = await w.begin([item('甲'), item('乙')]);
  const lane = w.lane('A');
  w.commit(lane, 'a.txt', 'x\n', 1);
  const other = await w.say('别的事'); stop(other);
  await refuses(1, 'handover', { session_id: other }, 409, '原来的对话还在做');
  stop(chat);
  await refuses(1, 'handover', { session_id: chat }, 409, '已经在这个对话里');
  await refuses(1, 'handover', { session_id: 'none' }, 404, '对话不存在');
  await w.handle.app.inject({ method: 'PATCH', url: `/api/sessions/${other}`, payload: { archived: true } });
  await refuses(1, 'handover', { session_id: other }, 409, '已归档');
  await w.handle.app.inject({ method: 'PATCH', url: `/api/sessions/${other}`, payload: { archived: false } });

  const both = await Promise.all([1, 2].map(() => act(1, 'handover', { session_id: other, note: '先看测试' })));
  expect(both.map((x) => x.statusCode).sort()).toEqual([200, 409]);
  await w.wait(() => w.chat.to(other).length === 2);
  const said = w.chat.to(other)[1];
  for (const x of [lane.worktree_path!, '改 a.txt', '先看测试', '#1 甲', '#2 乙']) expect(said).toContain(x);
  expect(w.lanes()).toHaveLength(1);
  expect(w.lane('A')).toMatchObject({ id: lane.id, session_id: other, branch_name: lane.branch_name, worktree_path: lane.worktree_path });
  for (const n of [1, 2]) expect((await detail(n)).log).toMatchObject([{ action: 'handover', note: '先看测试', detail: expect.stringContaining('#1、#2') }]);
  // The chat before has no say in it any more.
  w.chat.say(chat, report(done(1, 2)));
  expect(w.items().map((x) => x.verify)).toEqual([null, null]);
  w.commit(lane, 'b.txt', 'b\n', 2);
  w.chat.say(other, report(done(1, 2)));
  await w.wait(() => w.lane('A').status === 'boarded');
});

it('opens a new chat for a lane whose own is gone, or changes nothing when that fails', async () => {
  await start();
  const chat = await w.begin([item('甲')]);
  const lane = w.lane('A');
  w.commit(lane, 'a.txt', 'x\n', 1);
  await w.handle.app.inject({ method: 'DELETE', url: `/api/sessions/${chat}` });
  expect(await refused(1)).toEqual({ complete: null, pool: null, handover: null });
  const real = w.chat.start.bind(w.chat);
  w.chat.start = async () => { throw new Error('没有登录'); };
  await refuses(1, 'handover', {}, 502, '没有登录');
  expect(w.cards('lane_blocked')).toHaveLength(1);

  // While the chat is being opened nothing else gets in between.
  let go: (() => void) | undefined;
  w.chat.start = async (input, cb) => { await new Promise<void>((r) => { go = r; }); return real(input, cb); };
  const first = act(1, 'handover', { note: '接着做' });
  await w.wait(() => w.handle.engine.handing.size && w.lane('A').session_id && go);
  for (const [what, body] of [['handover', {}], ['release', {}], ['complete', { note: 'x' }]] as const) await refuses(1, what, body, 409, '正在换对话接手');
  go!();
  const res = await first;
  expect(res.statusCode).toBe(200);
  const next = res.json().session_id;
  expect(w.lane('A')).toMatchObject({ id: lane.id, session_id: next, worktree_path: lane.worktree_path, status: 'running' });
  expect(w.chat.to(next)[0]).toContain('改 a.txt');
  expect(w.cards()).toEqual([]);
  await refuses(1, 'handover', {}, 409, '原来的对话还在做');
  w.chat.say(next, report(done(1)));
  await w.wait(() => w.lane('A').status === 'boarded');
});

it('refuses what would cross a merge or a release', async () => {
  await start({ config: { releaseCmd: 'sleep 2' } });
  const chat = await w.begin([item('甲')]);
  w.commit(w.lane('A'), 'a.txt', 'x\n', 1);
  w.chat.say(chat, report(done(1)));
  await w.confirmed();
  await w.depart();
  const engine = w.handle.engine;
  await w.wait(() => engine.trainBlocks(w.train())[w.train().block_index ?? 0]?.kind === 'release');
  const reason = `「${w.train().name}」正在合并或发布`;
  expect(await refused(1)).toEqual({ complete: expect.stringContaining(reason), pool: expect.stringContaining(reason), handover: expect.stringContaining(reason) });
  for (const [what, body] of [['complete', { note: 'x' }], ['release', {}], ['handover', {}]] as const) {
    const res = await act(1, what, body);
    expect([res.statusCode, res.json().error]).toEqual([409, expect.stringContaining(reason)]);
  }
  expect(w.flow.listItemLog(numbered(1).id)).toEqual([]);
  await w.wait(() => numbered(1).status === 'done');
  expect(numbered(1).note).toBe('已发布');

  // A lane on its way into the train.
  const two = await w.begin([item('乙', 'B')]);
  engine.setTask(w.lane('B').id, { status: 'verifying', block_index: engine.blocksOf(w.lane('B')).findIndex((x) => x.kind === 'merge') });
  for (const [what, body] of [['complete', { note: 'x' }], ['release', {}], ['handover', {}]] as const) await refuses(2, what, body, 409, '正在合进班车');
  expect(two).toBeTruthy();
});

it('writes all of an action or nothing', async () => {
  await start();
  const chat = await w.begin([item('甲')]);
  const other = await w.say('别的事'); stop(other); stop(chat);
  w.db.db.exec("CREATE TRIGGER fails BEFORE INSERT ON item_log BEGIN SELECT RAISE(ABORT, 'disk full'); END");
  await refuses(1, 'complete', { note: 'x' }, 409, 'disk full');
  await refuses(1, 'release', {}, 409, 'disk full');
  await refuses(1, 'handover', { session_id: other }, 409, 'disk full');
});
