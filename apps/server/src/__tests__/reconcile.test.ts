import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import type { HomeEntry, ItemDetail } from '@relay/shared';
// The app comes first: its modules refer to each other and load in that order.
import { done, report, world, type World, type WorldOptions } from './flow-world.js';
import { execCommand, type CommandRunner } from '../git/index.js';
import { noticeMerged } from '../scheduler/finish.js';

let w: World;
const start = async (o?: WorldOptions) => (w = await world(o));
afterEach(async () => { await w?.close(); });

const item = (title: string, lane = 'A') => ({ title, accept: [`${title}能用`], lane });
const engine = () => w.handle.engine;
const look = (seen = new Map<string, string>()) => noticeMerged(engine(), seen);
const numbered = (n: number) => w.items().find((x) => x.number === n)!;
const drop = (id: string) => w.handle.app.inject({ method: 'DELETE', url: `/api/sessions/${id}` });

/** A commit in the main folder, on main. */
function onMain(name: string, message: string, env: Record<string, string> = {}): string {
  writeFileSync(join(w.cwd, name), `${name} ${message}\n`);
  w.git('add', '-A');
  for (const [k, v] of Object.entries(env)) process.env[k] = v;
  try { w.git('commit', '-qm', message); } finally { for (const k of Object.keys(env)) delete process.env[k]; }
  return w.git('rev-parse', 'HEAD');
}

/** Two lanes whose chat was deleted, with the numbers and the way into main of a real project. */
async function abandoned(): Promise<{ picked: string }> {
  await start();
  const list = [1, 5, 6, 7, 10, 13, 8, 11];
  const chat = await w.begin(list.map((n) => item(`需求${n}`, n === 8 || n === 11 ? 'B' : 'A')));
  const raw = w.db.db;
  const ids = w.items().map((x) => x.id);
  ids.forEach((id, i) => raw.prepare('UPDATE items SET number = ? WHERE id = ?').run(100 + i, id));
  ids.forEach((id, i) => raw.prepare('UPDATE items SET number = ? WHERE id = ?').run(list[i], id));
  for (const n of list) w.commit(w.lane(n === 8 || n === 11 ? 'B' : 'A'), `f${n}.txt`, `${n}\n`, n);
  const [a, b] = [w.lane('A'), w.lane('B')];
  expect((await drop(chat)).statusCode).toBe(200);
  expect(w.lane('A')).toMatchObject({ session_id: null, status: 'interrupted' });

  // Another lane brings all of it into main, the second one's commits as copies under its own number too.
  w.git('checkout', '-q', '-b', 'other', a.branch_name!);
  let picked = '';
  for (const [n, own] of [[8, 15], [11, 16]]) {
    w.git('cherry-pick', w.git('log', '--format=%H', `--grep=Relay-Item: ${n}$`, b.branch_name!));
    w.git('commit', '-q', '--amend', '-m', `改 f${n}.txt\n\nRelay-Item: ${n}\nRelay-Item: ${own}`);
    if (n === 8) picked = w.git('rev-parse', 'HEAD');
  }
  w.git('checkout', '-q', 'main');
  return { picked };
}

it('closes what another lane brought into main, and leaves the one that was taken back', async () => {
  const { picked } = await abandoned();
  w.git('merge', '-q', '--no-ff', '-m', 'Merge pull request #42 from o/other', 'other');
  w.git('revert', '--no-edit', picked);
  await look();

  expect(w.items().filter((x) => x.status === 'done').map((x) => x.number).sort((x, y) => x - y)).toEqual([1, 5, 6, 7, 10, 11, 13]);
  expect(['done', 'cancelled']).not.toContain(numbered(8).status);
  expect(numbered(5).note).toMatch(/^已合进 main，由 PR #42 带入（提交 [0-9a-f]{8}「改 f5.txt」）$/);
  expect(w.lane('A').status).toBe('done');
  expect(w.lane('B').status).not.toBe('done');
  for (const lane of w.lanes()) expect(existsSync(lane.worktree_path!)).toBe(true);
  const home: HomeEntry[] = (await w.get('/api/home')).entries;
  expect(home.filter((x) => x.group === 'done')).toHaveLength(7);

  // Taking the revert back brings the change back.
  w.git('revert', '--no-edit', 'HEAD');
  await look();
  expect(numbered(8)).toMatchObject({ status: 'done' });
  expect(w.lane('B').status).toBe('done');
});

it('reopens what it had closed when the commit is reverted later, and closes it again after a new commit', async () => {
  const { picked } = await abandoned();
  const seen = new Map<string, string>();
  w.git('merge', '-q', '--ff-only', 'other');
  await look(seen);
  expect(w.items().every((x) => x.status === 'done')).toBe(true);
  expect(numbered(8).note).toMatch(/^已合进 main，由提交 [0-9a-f]{8}「改 f8.txt」带入$/);
  w.git('revert', '--no-edit', picked);
  await look(seen);
  expect(numbered(8)).toMatchObject({ status: 'blocked', closed_at: null, note: expect.stringContaining('撤回') });
  expect(w.lane('B').status).toBe('frozen');
  expect(numbered(11).status).toBe('done');
  onMain('f8.txt', '再做一次\n\nRelay-Item: 8');
  await look(seen);
  expect(numbered(8).status).toBe('done');
});

it('sees through the revert of a whole merge', async () => {
  await abandoned();
  w.git('merge', '-q', '--no-ff', '-m', 'merge other', 'other');
  w.git('revert', '--no-edit', '-m', '1', 'HEAD');
  await look();
  expect(w.items().some((x) => x.status === 'done')).toBe(false);
  w.git('revert', '--no-edit', 'HEAD');
  await look();
  expect(w.items().every((x) => x.status === 'done')).toBe(true);
});

it('does not count a revert that names the requirement, nor commits older than it', async () => {
  await start();
  onMain('old.txt', '旧编号\n\nRelay-Item: 1');
  onMain('old2.txt', '旧编号\n\nRelay-Item: 2', { GIT_AUTHOR_DATE: '2020-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2020-01-01T00:00:00Z' });
  await new Promise((r) => setTimeout(r, 1100));
  for (const title of ['甲', '乙', '丙']) await w.post('/api/items', { project_id: w.projectId, title });
  const sha = onMain('c.txt', '丙\n\nRelay-Item: #3');
  w.git('revert', '--no-edit', sha);
  w.git('commit', '-q', '--amend', '-m', `Revert "丙"\n\nThis reverts commit ${sha}.\n\nRelay-Item: 3`);
  await look();
  expect(w.items().map((x) => x.status)).toEqual(['todo', 'todo', 'todo']);
  onMain('b.txt', '乙\n\nCo-Authored-By: X <x@example.invalid>\nRelay-Item: 2');
  await look();
  expect(w.items().map((x) => x.status)).toEqual(['todo', 'done', 'todo']);
});

it('waits for all commits of a requirement, and does not close what a chat is still building', async () => {
  await start();
  const chat = await w.begin([item('甲'), item('乙')]);
  const lane = w.lane('A');
  w.commit(lane, 'a1.txt', '1\n', 1);
  w.commit(lane, 'b.txt', 'b\n', 2);
  const middle = w.git('rev-parse', lane.branch_name!);
  w.commit(lane, 'a2.txt', '2\n', 1);
  w.git('merge', '-q', '--ff-only', middle);
  await look();
  expect(w.items().map((x) => x.status)).toEqual(['doing', 'doing']);
  await drop(chat);
  await look();
  expect(numbered(1).status).not.toBe('done');
  expect(numbered(2).status).toBe('done');
  expect(w.lane('A').status).not.toBe('done');
  w.git('cherry-pick', lane.branch_name!);
  await look();
  expect(numbered(1).status).toBe('done');
  expect(w.lane('A').status).toBe('done');
});

it('keeps finished requirements finished when the rest of the lane goes on', async () => {
  await start();
  const chat = await w.begin([item('甲'), item('乙')]);
  const lane = w.lane('A');
  w.commit(lane, 'a.txt', 'x\n', 1);
  w.chat.say(chat, report([{ id: 1, status: 'blocked', verify: '缺密钥' }, { id: 2, status: 'blocked', verify: '缺密钥' }], 'A'));
  await w.wait(() => w.lane('A').status === 'frozen');
  w.git('merge', '-q', '--ff-only', lane.branch_name!);
  await look();
  expect(w.items().map((x) => x.status)).toEqual(['done', 'blocked']);
  expect(w.cards('lane_blocked')).toHaveLength(1);
  expect((await w.post(`/api/tasks/${lane.id}/retry`)).statusCode).toBe(200);
  expect(w.items().map((x) => x.status)).toEqual(['done', 'doing']);
  await w.wait(() => w.chat.to(chat).length === 3);
  expect(w.chat.to(chat)[2]).not.toContain('\n#1 ');
  w.commit(lane, 'b.txt', 'b\n', 2);
  w.chat.say(chat, report(done(2), 'A'));
  await w.wait(() => w.lane('A').status === 'boarded');
  expect(w.items().map((x) => x.status)).toEqual(['done', 'ready']);
  const detail: ItemDetail = await w.get(`/api/items/${numbered(2).id}`);
  expect(detail.lane_items.map((x) => x.number)).toEqual([1]);
});

it('does not take back a lane that was merged and reverted as a whole for a finished one', async () => {
  await start({ pipeline: 'builtin:changes_only' });
  const chat = await w.begin([item('甲'), item('乙')]);
  const lane = w.lane('A');
  w.commit(lane, 'a.txt', 'x\n', 1);
  const first = w.git('rev-parse', lane.branch_name!);
  w.commit(lane, 'b.txt', 'b\n', 2);
  w.chat.say(chat, report(done(1, 2), 'A'));
  await w.wait(() => w.lane('A').status === 'pr_ready');
  w.git('merge', '-q', '--no-ff', '-m', 'by hand', lane.branch_name!);
  w.git('revert', '--no-edit', first);
  await look();
  expect(w.items().map((x) => x.status)).toEqual(['ready', 'done']);
  expect(w.lane('A').status).toBe('pr_ready');
});

it('keeps the numbers of two projects apart', async () => {
  await start();
  const other = w.db.createProject({ name: 'Q', cwd: w.home, config: {} }).id;
  for (const id of [other, w.projectId]) await w.post('/api/items', { project_id: id, title: '同号' });
  onMain('a.txt', '这个项目的\n\nRelay-Item: 1');
  await look();
  expect([...w.items(), ...w.flow.listItems({ projectId: other })].map((x) => x.status)).toEqual(['done', 'todo']);
});

it('reads the history once while the repository stays the same', async () => {
  await abandoned();
  w.git('merge', '-q', '--ff-only', 'other');
  await w.post('/api/items', { project_id: w.projectId, title: '还没做' });
  const calls: string[][] = [];
  const runner: CommandRunner = (cmd, args, options) => { calls.push(args); return execCommand(cmd, args, options); };
  engine().git = () => ({ runner });
  const logs = () => calls.filter((x) => x.includes('log')).length;
  const seen = new Map<string, string>();
  await look(seen);
  expect(numbered(5).status).toBe('done');
  const before = logs();
  expect(before).toBeGreaterThan(0);
  await look(seen); await look(seen);
  expect(logs()).toBe(before);
  onMain('n.txt', '新的\n\nRelay-Item: 14');
  await look(seen);
  expect(logs()).toBeGreaterThan(before);
  expect(numbered(14).status).toBe('done');
});

it('looks once when Saidone starts', async () => {
  await abandoned();
  w.git('merge', '-q', '--ff-only', 'other');
  await w.restart();
  await w.wait(() => w.items().every((x) => x.status === 'done'));
});

// ---- A chat that goes away ----

const entryOf = async (n: number): Promise<HomeEntry> => (await w.get('/api/home')).entries.find((x: HomeEntry) => x.item.number === n);
const branches = () => w.git('for-each-ref', '--format=%(refname)', 'refs/heads');

it('hands what a deleted chat leaves unfinished to the user, and says so beforehand', async () => {
  await start();
  const chat = await w.begin([item('甲'), item('乙'), item('丙', 'B')]);
  const pool = (await w.post('/api/items', { project_id: w.projectId, title: '还没开始' })).json();
  w.commit(w.lane('B'), 'c.txt', 'c\n', 3);
  w.chat.mutter(chat, report(done(3), 'B'));
  await w.wait(() => w.lane('B').status === 'boarded');
  const [lane, before] = [w.lane('A'), branches()];
  const asked = await w.get(`/api/sessions/${chat}/unfinished`);
  expect(asked.items.map((x: { number: number }) => x.number)).toEqual([1, 2]);

  expect((await drop(chat)).statusCode).toBe(200);
  for (const n of [1, 2]) {
    const entry = await entryOf(n);
    expect(entry).toMatchObject({ group: 'needs_you', item: { status: 'blocked', note: expect.stringMatching(/^来源对话「.+」已删除/) } });
    expect(entry.needs_you).toHaveLength(1);
  }
  expect(w.cards('lane_blocked')).toHaveLength(1);
  expect(numbered(3).status).toBe('ready');
  expect(w.flow.getItem(pool.id)!.status).toBe('todo');
  expect(w.lane('A')).toMatchObject({ status: 'interrupted', session_id: null, worktree_path: lane.worktree_path, branch_name: lane.branch_name });
  expect(w.flow.listRuns({ taskId: lane.id }).some((x) => x.status === 'running' || x.status === 'waiting')).toBe(false);
  expect(existsSync(lane.worktree_path!)).toBe(true);
  expect(branches()).toBe(before);
  // The train does not wait for it any more.
  await w.confirmed();

  // Trying again opens a new chat in the same worktree.
  expect((await w.post(`/api/tasks/${lane.id}/retry`)).statusCode).toBe(200);
  const now = w.lane('A');
  expect(now).toMatchObject({ worktree_path: lane.worktree_path, status: 'running' });
  expect(now.session_id).toBeTruthy();
  expect(w.chat.to(now.session_id!)[0]).toContain(lane.worktree_path);
  expect(w.cards('lane_blocked')).toHaveLength(0);
  expect((await w.get(`/api/sessions/none/unfinished`)).error).toBeTruthy();
});

it('stops a lane whose check is running when its chat is deleted', async () => {
  await start({ config: { testCmd: 'sleep 1' } });
  const chat = await w.begin([item('甲')]);
  w.commit(w.lane('A'), 'a.txt', 'a\n', 1);
  w.chat.say(chat, report(done(1)));
  await w.wait(() => w.lane('A').status === 'verifying');
  await drop(chat);
  expect((await entryOf(1)).group).toBe('needs_you');
  await new Promise((r) => setTimeout(r, 1600));
  expect(w.lane('A').status).toBe('interrupted');
  expect((await w.post(`/api/tasks/${w.lane('A').id}/retry`)).statusCode).toBe(200);
  await w.wait(() => w.lane('A').status === 'boarded');
});

it('changes nothing when deleting a chat fails halfway', async () => {
  await start();
  const chat = await w.begin([item('甲'), item('乙')]);
  const state = () => JSON.stringify([w.lanes(), w.items(), w.db.getSession(chat), w.db.listEvents(chat).length, w.db.listNeedsYou({}), w.flow.listRuns({})]);
  const before = state();
  w.db.db.exec("CREATE TRIGGER fails BEFORE UPDATE ON items WHEN NEW.number = 2 BEGIN SELECT RAISE(ABORT, 'disk full'); END");
  expect((await drop(chat)).statusCode).toBe(500);
  expect(state()).toBe(before);
  w.db.db.exec('DROP TRIGGER fails');
  expect((await drop(chat)).statusCode).toBe(200);
  expect(w.items().map((x) => x.status)).toEqual(['blocked', 'blocked']);
});

it('finds what earlier versions left behind when Saidone starts, after asking git', async () => {
  await start();
  const chat = await w.begin([item('甲'), item('乙'), item('丙', 'B')]);
  for (const [key, n] of [['A', 1], ['A', 2], ['B', 3]] as const) w.commit(w.lane(key), `f${n}.txt`, `${n}\n`, n);
  const lanes = [w.lane('A'), w.lane('B')];
  // As it was written before: the chat and its cards are gone, the requirements still say "doing".
  w.db.db.prepare('DELETE FROM sessions WHERE id = ?').run(chat);
  w.db.db.prepare('DELETE FROM needs_you').run();
  w.db.db.prepare("UPDATE tasks SET session_id = NULL, status = 'interrupted'").run();
  w.git('merge', '-q', '--ff-only', `${lanes[0].branch_name}~1`);
  await w.restart();
  await w.wait(() => w.items().every((x) => x.status !== 'doing'));
  expect(w.items().map((x) => x.status)).toEqual(['done', 'blocked', 'blocked']);
  expect(w.cards('lane_blocked').map((x) => x.task_id).sort()).toEqual(lanes.map((x) => x.id).sort());
  expect(w.db.listNeedsYou({}).length).toBe(2);
  expect((await entryOf(2))).toMatchObject({ group: 'needs_you', item: { note: expect.stringContaining('来源对话已删除') } });
  for (const lane of lanes) expect(existsSync(lane.worktree_path!)).toBe(true);
  // Once is enough.
  await w.restart();
  await engine().recovering;
  expect(w.db.listNeedsYou({}).length).toBe(2);
});

it('does not touch the lanes of a living chat when Saidone starts', async () => {
  await start();
  await w.begin([item('甲')]);
  await w.restart();
  await engine().recovering;
  expect(w.items()[0].status).toBe('doing');
  engine().setTask(w.lane('A').id, { status: 'interrupted' });
  await w.restart();
  await engine().recovering;
  expect(w.items()[0]).toMatchObject({ status: 'blocked', note: expect.stringContaining('lane 中断了') });
});

/** As if the chat had said nothing for that long. */
async function quietFor(taskId: string, ms: number): Promise<void> {
  await engine().noticeQuiet();
  const state = (engine() as unknown as { quiet: Map<string, { since: number }> }).quiet.get(taskId);
  if (state) state.since = Date.now() - ms;
  await engine().noticeQuiet();
}

it('takes the commits for a report when a chat finished without one', async () => {
  await start();
  const chat = await w.begin([item('甲'), item('乙')]);
  const task = w.lane('A');
  w.commit(task, 'a.txt', 'a\n', 1);
  w.chat.say(chat, '第一项好了');
  await quietFor(task.id, 61_000);
  expect(w.lane('A').status).toBe('running');
  expect(w.cards('lane_blocked')).toHaveLength(0);
  w.commit(task, 'b.txt', 'b\n', 2);
  await quietFor(task.id, 61_000);
  await w.wait(() => w.lane('A').status === 'boarded');
  expect(numbered(2).verify).toContain('按提交');
});

it('asks the user when a chat stands still with requirements left, once', async () => {
  await start();
  const chat = await w.begin([item('甲')]);
  w.chat.say(chat, '我先停一下');
  await quietFor(w.lane('A').id, 11 * 60_000);
  await engine().noticeQuiet();
  expect(w.cards('lane_blocked')).toHaveLength(1);
  expect(w.cards('lane_blocked')[0].payload.detail).toContain('#1');
});
