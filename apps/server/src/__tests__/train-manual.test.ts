import { existsSync, writeFileSync } from 'node:fs';
import { afterEach, expect, it, vi } from 'vitest';
import { BUILTIN_PIPELINES, type EjectResult, type RevertResult, type Task, type TrainDetail, type TrainManual } from '@relay/shared';
// The app comes first: its modules refer to each other and load in that order.
import { done, report, world, type World, type WorldOptions } from './flow-world.js';
import { heldTrain } from '../scheduler/train-manual.js';

// Several trains in one test, next to all the other test files.
vi.setConfig({ testTimeout: 40_000 });

let w: World;
const start = async (o?: WorldOptions) => (w = await world(o));
afterEach(async () => { await w?.close(); });

const item = (title: string, lane: string) => ({ title, accept: [`${title}能用`], lane });
const post = async <T = { error: string; files?: string[] }>(what: string, trainId = w.train().id) => {
  const res = await w.post(`/api/trains/${trainId}/${what}`);
  return { code: res.statusCode, body: res.json() as T };
};
const onTrain = (name: string, train = w.train()) => { try { return w.git('show', `${train.branch_name}:${name}`); } catch { return null; } };
const head = () => w.git('rev-parse', w.train().branch_name);
const revert = async <T = RevertResult>(trainId: string, task_id?: string) => {
  const res = await w.post(`/api/trains/${trainId}/revert`, task_id ? { task_id } : {});
  return { code: res.statusCode, body: res.json() as T };
};
const landed = async () => {
  await w.confirmed();
  const { id } = w.db.listTrains(w.projectId)[0];
  expect((await w.post(`/api/trains/${id}/depart`)).statusCode).toBe(200);
  await w.wait(() => w.handle.engine.trainOver(w.db.getTrain(id)!));
  return w.db.getTrain(id)!;
};
const traces = (trainId = w.train().id) => w.blocks(trainId).filter((x) => !x.block).map((x) => [x.title, x.status]);

type Files = Record<string, string>;
/** Lanes with these files, one after the other aboard. */
async function board(lanes: Array<[key: string, files: Files]>): Promise<string> {
  const chat = await w.begin(lanes.map(([key]) => item(key, key)));
  await boardInto(chat, lanes);
  return chat;
}
async function boardInto(chat: string, lanes: Array<[string, Files]>, from = 1): Promise<void> {
  for (const [i, [key, files]] of lanes.entries()) {
    for (const [name, text] of Object.entries(files)) w.commit(w.lane(key), name, text, i + from);
    w.chat.mutter(chat, report(done(i + from), key));
    if (i === lanes.length - 1) w.chat.say(chat, '好了');
    await w.wait(() => w.lane(key).status === 'boarded');
  }
}
const checks = () => w.blocks(w.train().id).filter((x) => x.block === 'check' && x.status !== 'interrupted').length;

it('takes one lane off, checks and asks again, and brings its work back when it is sent on', async () => {
  await start({ config: { testCmd: 'true' } });
  await board([['A', { 'a.txt': 'A\n', 'a2.txt': 'A2\n' }], ['B', { 'b.txt': 'B\n' }]]);
  const first = await w.confirmed();
  const old = w.lane('A');
  const [checked, before] = [checks(), head()];

  const plan: TrainManual = await w.get(`/api/trains/${w.train().id}/manual`);
  expect(plan.fixed).toBeNull();
  expect(plan.lanes.map((x) => [x.key, x.items.map((i) => i.number)])).toEqual([['A', [1]], ['B', [2]]]);

  const res = await post<EjectResult>(`eject/${old.id}`);
  expect(res.code).toBe(200);
  expect([onTrain('a.txt'), onTrain('a2.txt'), onTrain('b.txt')]).toEqual(['one', null, 'B']);
  // Nothing was rewritten, and the message names what was taken back but no requirement.
  w.git('merge-base', '--is-ancestor', before, head());
  const message = w.git('log', '-1', '--format=%B', w.train().branch_name);
  expect(message.match(/This reverts commit [0-9a-f]{40}\./g)).toHaveLength(2);
  expect(message).not.toContain('Relay-Item');
  expect(w.lane('B').status).toBe('boarded');
  expect(w.items().map((x) => [x.status, x.train_id])).toEqual([['blocked', null], ['ready', w.train().id]]);
  expect(w.items()[0].note).toContain('移出');
  expect(traces()).toEqual([['移出 lane A', 'passed']]);

  const again = await w.wait(() => w.cards('confirm_departure').find((x) => x.id !== first.id));
  expect(w.db.getNeedsYou(first.id)?.status).toBe('resolved');
  expect(checks()).toBe(checked + 1);
  expect(w.onMain('b.txt')).toBeNull();

  // Sent on again: a fresh worktree, checked, and really back, as two commits of its own.
  expect((await w.post(`/api/tasks/${old.id}/retry`)).statusCode).toBe(200);
  await w.wait(() => w.lane('A').status === 'boarded');
  expect([onTrain('a.txt'), onTrain('a2.txt'), onTrain('b.txt')]).toEqual(['A', 'A2', 'B']);
  expect(w.items()[0]).toMatchObject({ status: 'ready', train_id: w.train().id });
  await w.wait(() => w.cards('confirm_departure').find((x) => x.id !== again.id));
  await w.depart();
  await w.wait(() => w.items().every((x) => x.status === 'done'));
  expect([w.onMain('a.txt'), w.onMain('a2.txt'), w.onMain('b.txt')]).toEqual(['A', 'A2', 'B']);
  const detail: TrainDetail = await w.get(`/api/trains/${w.train().id}`);
  expect(detail.runs.some((x) => x.title === '移出 lane A' && x.summary?.includes('#1 A'))).toBe(true);
});

it('brings the work back on another train, after the one it was taken off has merged', async () => {
  await start({ config: { testCmd: 'true' } });
  await board([['A', { 'a.txt': 'A\n' }], ['B', { 'b.txt': 'B\n' }]]);
  await w.confirmed();
  const a = w.lane('A');
  expect((await post(`eject/${a.id}`)).code).toBe(200);
  await w.confirmed();
  await w.depart();
  await w.wait(() => w.train().merged_sha && w.lane('B').status === 'done');
  expect([w.onMain('a.txt'), w.onMain('b.txt')]).toEqual(['one', 'B']);
  const landed = w.train().id;
  await w.post(`/api/tasks/${a.id}/retry`);
  await w.wait(() => w.lane('A').status === 'boarded');
  expect(w.lane('A').train_id).not.toBe(landed);
  expect(onTrain('a.txt', w.db.getTrain(w.lane('A').train_id!)!)).toBe('A');
});

it('leaves the train alone when the lane is tangled up with another, and names the files', async () => {
  await start({ config: { testCmd: 'true' } });
  const chat = await w.begin([item('A', 'A'), item('B', 'B')]);
  await boardInto(chat, [['A', { 'a.txt': 'A\n' }]]);
  w.git('-C', w.lane('B').worktree_path!, 'merge', '-q', '--no-edit', w.train().branch_name);
  await boardInto(chat, [['B', { 'a.txt': 'A and B\n' }]], 2);
  const card = await w.confirmed();
  const before = head();
  const res = await post(`eject/${w.lane('A').id}`);
  expect(res.code).toBe(409);
  expect(res.body.files).toEqual(['a.txt']);
  expect(res.body.error).toContain('a.txt');
  expect([head(), w.lane('A').status, w.cards('confirm_departure')[0].id]).toEqual([before, 'boarded', card.id]);
  expect(traces()).toEqual([]);
});

it('does not take newer work of the main branch back together with a lane that brought it along', async () => {
  await start({ config: { testCmd: 'true' } });
  const chat = await w.begin([item('A', 'A'), item('B', 'B')]);
  await boardInto(chat, [['B', { 'b.txt': 'B\n' }]], 2);
  w.git('commit', '-q', '--allow-empty', '-m', 'x');
  w.commit({ worktree_path: w.cwd } as Task, 'other.txt', 'other\n');
  w.git('-C', w.lane('A').worktree_path!, 'merge', '-q', '--no-edit', 'main');
  await boardInto(chat, [['A', { 'new.txt': 'A\n' }]]);
  await w.confirmed();
  expect(onTrain('other.txt')).toBe('other');
  expect((await post(`eject/${w.lane('A').id}`)).code).toBe(200);
  expect([onTrain('other.txt'), onTrain('new.txt'), onTrain('b.txt')]).toEqual(['other', null, 'B']);
});

it('asks before a train leaves that a lane was taken off, also where the pipeline never asks', async () => {
  await start({ config: { testCmd: 'true' } });
  const chat = await w.begin([item('A', 'A'), item('B', 'B'), item('C', 'C')]);
  const [train] = BUILTIN_PIPELINES;
  const silent = { ...train, train: train.train.map((x) => (x.kind === 'confirm' ? { ...x, on: false } : x)) };
  w.flow.pinPipeline('trains', w.train().id, silent);
  for (const x of w.lanes()) w.flow.pinPipeline('tasks', x.id, silent);
  await boardInto(chat, [['A', { 'a.txt': 'A\n' }], ['B', { 'b.txt': 'B\n' }]]);
  expect((await post(`eject/${w.lane('A').id}`)).code).toBe(200);
  await boardInto(chat, [['C', { 'c.txt': 'C\n' }]], 3);
  await w.confirmed();
  expect(w.onMain('b.txt')).toBeNull();
  await w.depart();
  await w.wait(() => w.train().merged_sha);
  expect([w.onMain('a.txt'), w.onMain('b.txt'), w.onMain('c.txt')]).toEqual(['one', 'B', 'C']);
});

it('calls a train off: the pull request closes, the branch stays, and every lane can board anew', async () => {
  await start({ github: true, config: { testCmd: 'true' } });
  const chat = await w.begin([item('A', 'A'), item('B', 'B'), item('C', 'C')]);
  await boardInto(chat, [['A', { 'a.txt': 'A\n' }], ['B', { 'b.txt': 'B\n' }]]);
  // C is still being built, on top of what is aboard.
  w.git('-C', w.lane('C').worktree_path!, 'merge', '-q', '--no-edit', w.train().branch_name);
  expect((await post('publish-pr')).code).toBe(200);
  const old = w.train();
  const pr = w.gh.prs.find((x) => x.head === old.branch_name)!;
  expect(pr.state).toBe('OPEN');

  expect((await post('cancel')).code).toBe(200);
  expect(pr.state).toBe('CLOSED');
  expect(w.db.getTrain(old.id)?.status).toBe('aborted');
  expect(w.git('rev-parse', '--verify', old.branch_name)).toBeTruthy();
  expect(w.handle.engine.trainPullRequest(old)?.state).toBe('closed');
  expect(w.items().map((x) => x.status)).toEqual(['blocked', 'blocked', 'doing']);
  expect(traces(old.id)).toEqual([['取消班车', 'passed']]);
  const detail: TrainDetail = await w.get(`/api/trains/${old.id}`);
  expect(detail.phase).toBe('cancelled');
  expect(detail.lanes.map((x) => x.items.map((i) => i.number))).toEqual([[1], [2], [3]]);

  // A alone: nothing of B comes along. C alone after that: nothing of B either.
  await w.post(`/api/tasks/${w.lane('A').id}/retry`);
  await w.wait(() => w.lane('A').status === 'boarded');
  const next = w.db.getTrain(w.lane('A').train_id!)!;
  expect(next.id).not.toBe(old.id);
  expect([onTrain('a.txt', next), onTrain('b.txt', next)]).toEqual(['A', null]);
  w.commit(w.lane('C'), 'c.txt', 'C\n', 3);
  w.chat.say(chat, report(done(3), 'C'));
  await w.wait(() => w.lane('C').status === 'boarded');
  expect(w.lane('C').train_id).toBe(next.id);
  expect([onTrain('a.txt', next), onTrain('b.txt', next), onTrain('c.txt', next)]).toEqual(['A', null, 'C']);
  // The new commits are in new pull requests: the old ones are merged for good.
  expect(w.gh.prs.filter((x) => x.title === 'A').map((x) => x.state)).toEqual(['MERGED', 'MERGED']);
  expect(new Set(w.gh.prs.filter((x) => x.title === 'A').map((x) => x.head)).size).toBe(2);
});

it('changes nothing when GitHub does not answer or refuses to close', async () => {
  await start({ github: true, config: { testCmd: 'true' } });
  await board([['A', { 'a.txt': 'A\n' }], ['B', { 'b.txt': 'B\n' }]]);
  const card = await w.confirmed();
  const before = head();
  const same = () => expect([head(), w.train().status === 'aborted', w.lane('A').status, w.cards('confirm_departure')[0]?.id, w.handle.engine.trainPullRequest(w.train())?.state])
    .toEqual([before, false, 'boarded', card.id, 'open']);
  w.gh.fails = (args) => (args[1] === 'view' ? 'HTTP 502' : null);
  for (const what of [`eject/${w.lane('A').id}`, 'cancel']) {
    const res = await post(what);
    expect([res.code, res.body.error]).toEqual([409, expect.stringContaining('什么都没有改')]);
    same();
  }
  w.gh.fails = (args) => (args[1] === 'close' ? 'HTTP 403' : null);
  expect((await post('cancel')).body.error).toContain('HTTP 403');
  same();
  expect(traces()).toEqual([['取消班车', 'failed']]);
  w.gh.fails = null;
  expect((await post('cancel')).code).toBe(200);
});

it('writes a failed push down and does not merge on GitHub before the branch there is in step', async () => {
  await start({ github: true, config: { testCmd: 'true' } });
  await board([['A', { 'a.txt': 'A\n' }], ['B', { 'b.txt': 'B\n' }]]);
  const first = await w.confirmed();
  w.gh.fails = (args) => (args[0] === 'api' ? 'HTTP 500' : null);
  expect((await post(`eject/${w.lane('A').id}`)).code).toBe(200);
  expect(w.handle.engine.trainPullRequest(w.train())?.sync_error).toContain('HTTP 500');
  w.gh.fails = null;
  await w.wait(() => w.cards('confirm_departure').find((x) => x.id !== first.id));
  await w.depart();
  await w.wait(() => w.train().merged_sha);
  expect([w.sh(w.origin, 'show', 'main:a.txt'), w.sh(w.origin, 'show', 'main:b.txt')]).toEqual(['one', 'B']);
});

it('says why a train that was merged, here or on GitHub, cannot be changed', async () => {
  await start({ github: true, config: { testCmd: 'true' } });
  await board([['A', { 'a.txt': 'A\n' }]]);
  await w.confirmed();
  w.gh.merge(w.gh.prs.find((x) => x.head === w.train().branch_name)!.number);
  expect((await post('cancel')).body.error).toContain('已经在 GitHub 上合并');
  await w.wait(() => w.train().merged_sha);
  await w.wait(() => w.items()[0].status === 'done');
  for (const what of [`eject/${w.lane('A').id}`, 'cancel']) {
    const res = await post(what);
    expect([res.code, res.body.error]).toEqual([409, expect.stringContaining('已经合进 main')]);
  }
  expect((await w.get(`/api/trains/${w.train().id}/manual`)).fixed).toContain('已经合进 main');
});

it('cannot be changed while it is being released', async () => {
  await start({ config: { testCmd: 'true', releaseCmd: 'while [ ! -e ../../../go ]; do sleep 0.05; done' } });
  await board([['A', { 'a.txt': 'A\n' }]]);
  await w.confirmed();
  await w.depart();
  await w.wait(() => w.blocks(w.train().id).some((x) => x.block === 'release' && x.status === 'running'));
  expect((await post('cancel')).body.error).toContain('正在发布');
  writeFileSync(`${w.cwd}/go`, '');
  await w.wait(() => w.train().released_at);
});

it('finishes taking a lane off after a restart, before and after the branch was moved', async () => {
  await start({ config: { testCmd: 'true' } });
  await board([['A', { 'a.txt': 'A\n' }], ['B', { 'b.txt': 'B\n' }], ['C', { 'c.txt': 'C\n' }]]);
  await w.confirmed();
  const cut = async (key: string, moved: boolean) => {
    const { engine } = w.handle;
    const [lane, train, before] = [w.lane(key), w.train(), head()];
    // Gone in the moment the plan is written down.
    const set = w.flow.setState.bind(w.flow);
    w.flow.setState = (projectId, name, value) => { set(projectId, name, value); if (value && name.startsWith('train_manual:')) engine.stopped = true; };
    await post(`eject/${lane.id}`);
    expect([w.lane(key).status, head(), heldTrain(engine, train)]).toEqual(['boarded', before, true]);
    const op = w.flow.getState<{ to: string }>(w.projectId, `train_manual:${train.id}`)!;
    if (moved) w.git('update-ref', `refs/heads/${train.branch_name}`, op.to);
    await w.restart();
    await w.get('/api/trains');
    await w.wait(() => w.lane(key).status === 'frozen');
    expect(heldTrain(w.handle.engine, train)).toBe(false);
  };
  await cut('A', false);
  await cut('B', true);
  expect([onTrain('a.txt'), onTrain('b.txt'), onTrain('c.txt')]).toEqual(['one', null, 'C']);
  expect(traces()).toEqual([['移出 lane A', 'passed'], ['移出 lane B', 'passed']]);
  await w.wait(() => w.cards('confirm_departure')[0]);
  await w.post(`/api/tasks/${w.lane('B').id}/retry`);
  await w.wait(() => w.lane('B').status === 'boarded');
  expect(onTrain('b.txt')).toBe('B');
});

it('finishes calling a train off after a restart, also when GitHub had closed it already', async () => {
  await start({ github: true, config: { testCmd: 'true' } });
  await board([['A', { 'a.txt': 'A\n' }]]);
  await w.confirmed();
  const train = w.train();
  w.gh.after = async (args) => { if (args[1] === 'close') w.handle.engine.stopped = true; };
  await post('cancel');
  w.gh.after = null;
  expect([w.train().status === 'aborted', w.lane('A').status, w.gh.prs.find((x) => x.head === train.branch_name)!.state]).toEqual([false, 'boarded', 'CLOSED']);
  await w.restart();
  await w.get('/api/trains');
  await w.wait(() => w.train().status === 'aborted');
  expect(w.items()[0].status).toBe('blocked');
  await w.post(`/api/tasks/${w.lane('A').id}/retry`);
  await w.wait(() => w.lane('A').status === 'boarded');
  await w.wait(() => !w.lane('A').worktree_path);
  expect(existsSync(`${w.cwd}/.relay/worktrees/${w.lane('A').id}`)).toBe(false);
});

it('takes one lane of a merged train back through a train of its own, and lets the requirement start again', async () => {
  // Taking A back removes its assertions as well; that must not count as gaming the checks.
  await start({ github: true, config: { testCmd: 'true' } });
  const chat = await board([['A', { 'a.txt': 'A\n', 'a.test.js': "expect(1).toBe(1);\nexpect(2).toBe(2);\n" }], ['B', { 'b.txt': 'B\n' }]]);
  const train = await landed();
  const main = w.git('rev-parse', 'main');
  const a = w.items()[0].task_id!;
  const plan: TrainManual = await w.get(`/api/trains/${train.id}/manual`);
  expect(plan.kept).toBeNull();
  expect(plan.lanes[0].commits.map((x) => x.subject).sort()).toEqual(['改 a.test.js', '改 a.txt']);

  // Two clicks at once, and a third one later.
  const [one, two] = await Promise.all([revert(train.id, a), revert(train.id, a)]);
  expect([one.code, two.code, one.body.existing, two.body.existing]).toEqual([200, 200, false, true]);
  expect(two.body.item.id).toBe(one.body.item.id);
  expect((await revert(train.id, a)).body.existing).toBe(true);
  expect(w.items()).toHaveLength(3);

  await w.confirmed();
  // Nothing has happened to the main branch or to the requirement yet.
  expect([w.git('rev-parse', 'main'), w.items()[0].status]).toEqual([main, 'done']);
  const back = w.db.getTask(one.body.task.id)!;
  const message = w.git('log', '-1', '--format=%B', back.context!.revert!.head);
  for (const x of plan.lanes[0].commits) expect(message).toContain(`This reverts commit ${x.sha}.`);
  expect(message).not.toContain('Relay-Item');

  await landed();
  w.git('merge-base', '--is-ancestor', main, 'main');
  expect([w.onMain('a.txt'), w.onMain('a.test.js'), w.onMain('b.txt')]).toEqual(['one', null, 'B']);
  expect(w.items().map((x) => x.status)).toEqual(['cancelled', 'done', 'done']);
  expect(w.items()[0].note).toContain('已撤回');
  expect(traces(train.id)).toEqual([['撤回 lane A', 'passed'], ['撤回已合进主干', 'passed']]);
  expect((await revert(train.id, a)).body.existing).toBe(true);

  // Started again, the work really comes back.
  const item = w.items()[0];
  expect((await w.handle.app.inject({ method: 'PATCH', url: `/api/items/${item.id}`, payload: { status: 'todo' } })).statusCode).toBe(200);
  expect((await w.post('/api/items/start', { ids: [item.id], session_id: chat })).statusCode).toBe(202);
  const lane = await w.wait(() => { const x = w.db.getTask(w.items()[0].task_id ?? ''); return x?.worktree_path && w.handle.engine.blockOf(x)?.kind === 'develop' ? x : null; });
  await w.wait(() => !w.flow.outbox(lane.id));
  w.commit(lane, 'a.txt', 'A\n', 1);
  w.chat.say(chat, report(done(1), 'A'));
  await w.wait(() => w.db.getTask(lane.id)?.status === 'boarded');
  await landed();
  expect(w.onMain('a.txt')).toBe('A');
});

it('takes a whole train back, lanes that build on each other included, and always waits for a person', async () => {
  await start({ config: { testCmd: 'true', releaseCmd: 'echo out >> ../../../released' } });
  const chat = await w.begin([item('A', 'A'), item('B', 'B')]);
  await boardInto(chat, [['A', { 'a.txt': 'A\n' }]]);
  w.git('-C', w.lane('B').worktree_path!, 'merge', '-q', '--no-edit', w.train().branch_name);
  const [train] = BUILTIN_PIPELINES;
  const silent = { ...train, train: train.train.map((x) => (x.kind === 'confirm' ? { ...x, on: false } : x)) };
  w.flow.pinPipeline('trains', w.train().id, silent);
  for (const x of w.lanes()) w.flow.pinPipeline('tasks', x.id, silent);
  for (const [name, text] of [['a.txt', 'A and B\n'], ['b.txt', 'B\n']]) w.commit(w.lane('B'), name, text, 2);
  w.chat.say(chat, report(done(2), 'B'));
  const old = await w.wait(() => (w.handle.engine.trainOver(w.train()) ? w.train() : null));
  w.commit({ worktree_path: w.cwd } as Task, 'later.txt', 'later\n');

  const made = await revert(old.id);
  expect(made.code).toBe(200);
  await w.confirmed();
  expect(w.onMain('a.txt')).toBe('A and B');
  expect(w.git('show', 'HEAD:b.txt')).toBe('B');
  await landed();
  expect([w.onMain('a.txt'), w.onMain('b.txt'), w.onMain('later.txt')]).toEqual(['one', null, 'later']);
  expect(w.items().map((x) => x.status)).toEqual(['cancelled', 'cancelled', 'done']);
  expect((await revert<{ error: string }>(w.db.listTrains(w.projectId)[0].id)).body.error).toContain('重新开始原需求');
});

it('leaves nothing behind when later work is in the way, and names the files', async () => {
  await start({ config: { testCmd: 'true' } });
  await board([['A', { 'a.txt': 'A\n' }]]);
  expect((await revert(w.train().id)).code).toBe(409);
  const train = await landed();
  w.commit({ worktree_path: w.cwd } as Task, 'a.txt', 'someone else\n');
  const refs = w.git('for-each-ref');
  const res = await revert<{ error: string; files: string[] }>(train.id);
  expect([res.code, res.body.files]).toEqual([409, ['a.txt']]);
  expect([w.git('for-each-ref'), w.items().length, w.lanes().length, w.db.listTrains(w.projectId).length]).toEqual([refs, 1, 1, 1]);
  expect([w.items()[0].status, traces(train.id)]).toEqual(['done', []]);
});
