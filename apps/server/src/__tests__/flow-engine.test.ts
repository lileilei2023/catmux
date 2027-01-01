import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import type { Departure, HomeEntry, ItemDetail } from '@relay/shared';
import { execCommand, type CommandRunner } from '../git/index.js';
import { attachScript, reportCodexEnd, reportEnd } from '../runners/tmux.js';
import type { CodexState } from '../runners/codex-exec.js';
import { hostExec } from '../runners/detached.js';
import { done, plan, report, world, type World, type WorldOptions } from './flow-world.js';

let w: World;
const open = async (o?: WorldOptions) => (w = await world(o));
afterEach(async () => { await w?.close(); });

const item = (title: string, lane: string, files?: string[]) => ({ title, accept: [`${title}能用`], lane, ...(files ? { files } : {}) });
const never = new Promise<never>(() => {});

it('returns unfinished requirements in place when an execution is abandoned, not when the conversation is archived', async () => {
  await open();
  const chat = await w.begin([item('保留现场', 'A'), item('已完成', 'A')]);
  const task = w.lane('A');
  const [unfinished, finished] = w.items();
  w.flow.updateItem(unfinished.id, { priority: 'P0', priority_by: 'user' });
  w.flow.updateItem(finished.id, { status: 'done', verify: '已验证' });
  w.commit(task, 'preserved.txt', '保留提交\n', unfinished.number);
  writeFileSync(join(task.worktree_path!, 'draft.txt'), '保留改动');
  const api = w.handle.app;
  const archived = await api.inject({ method: 'PATCH', url: `/api/sessions/${chat}`, payload: { archived: true } });
  expect(archived.statusCode).toBe(200);
  expect(w.flow.getItem(unfinished.id)).toMatchObject({ status: 'doing', task_id: task.id });
  w.handle.engine.pauseExecution(w.db.getTask(task.id)!, '先停下');
  const deleted = await api.inject({ method: 'DELETE', url: `/api/tasks/${task.id}` });
  expect(deleted.statusCode).toBe(200);
  expect(w.db.getTask(task.id)).toBeNull();
  expect(w.flow.getItem(unfinished.id)).toMatchObject({
    number: unfinished.number, title: unfinished.title, accept: unfinished.accept, source: 'chat', session_id: chat,
    priority: 'P0', priority_by: 'user', status: 'todo', task_id: null, train_id: null,
  });
  expect(w.flow.getItem(finished.id)).toMatchObject({ status: 'done', verify: '已验证' });
  const changed = await api.inject({ method: 'PATCH', url: `/api/items/${unfinished.id}`, payload: { priority: 'P1' } });
  expect(changed.statusCode).toBe(200);
  expect(readFileSync(join(task.worktree_path!, 'draft.txt'), 'utf8')).toBe('保留改动');
  expect(w.git('branch', '--list', task.branch_name!)).toContain(task.branch_name);
  expect(w.git('show', `${task.branch_name}:preserved.txt`)).toBe('保留提交');
});

it('does not put boarded requirements back into the pool when their task is closed', async () => {
  await open();
  const chat = await w.begin([item('已上车', 'A')]);
  const task = w.lane('A');
  w.commit(task, 'boarded.txt', 'boarded\n', 1);
  w.chat.say(chat, report(done(1)));
  await w.confirmed();
  const deleted = await w.handle.app.inject({ method: 'DELETE', url: `/api/tasks/${task.id}` });
  expect(deleted.statusCode).toBe(409);
  expect(w.items()[0]).toMatchObject({ number: 1, status: 'ready', train_id: task.train_id });
  expect(w.db.getTask(task.id)?.status).toBe('boarded');
});

it('distinguishes an external turn stop, an SSH reconnect, and CLI exits from a completed turn', async () => {
  await open();
  const chat = await w.begin([item('进行中的事项', 'A')]);
  const task = w.lane('A');
  const ctx = w.handle.engine.ctx;
  const host = w.db.createRemoteHost({ name: 'SSH test', host: 'relay.invalid', username: 'test' });
  const local = ctx.createRunnerCallbacks(w.db.getSession(chat)!);
  const ssh = ctx.createRunnerCallbacks({ ...w.db.getSession(chat)!, remote_host_id: host.id });
  const home = async () => (await w.get(`/api/home?projectId=${w.projectId}`)).entries[0] as HomeEntry;
  local.onStatus('idle');
  expect((await home()).group).toBe('active');
  ssh.onEvent({ kind: 'system', payload: { code: 'cli_connection_lost' } });
  expect(w.db.getTask(task.id)?.status).toBe('running');
  ssh.onEvent({ kind: 'system', payload: { code: 'cli_connection_restored' } });
  // A passing state: the chat keeps no line of it.
  expect(w.db.hasEventCode(chat, 'cli_connection_lost') || w.db.hasEventCode(chat, 'cli_connection_restored')).toBe(false);
  local.onEvent({ kind: 'system', payload: { code: 'codex_turn_aborted', message: 'stopped' } });
  expect((await home()).step).toContain('当前回合已中断');
  expect(w.db.getTask(task.id)?.status).toBe('interrupted');
  expect(w.items()[0].task_id).toBe(task.id);
  await w.handle.engine.retryLane(task.id);
  await w.wait(() => !w.flow.outbox(task.id));
  reportEnd(ssh, 'claude', null);
  expect((await home()).group).toBe('needs_you');
  expect((await home()).step).toContain('对话进程已中断');
  await w.handle.engine.retryLane(task.id);
  await w.wait(() => !w.flow.outbox(task.id));
  reportCodexEnd(local, { exitCode: 2 }, true);
  expect((await home()).step).toContain('异常退出');
});

it('marks an externally stopped detached Codex job as retryable, preserving its lane', async () => {
  let state: CodexState['state'] = 'running';
  await open({ app: { engine: { codex: { start: async () => {}, poll: async () => ({
    state, exitCode: state === 'running' ? null : 143, threadId: null, message: null, error: null, model: null, logRef: 'fake',
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, requests: 0 },
  }) } } } });
  // A detached lane does not send a development prompt back to the source chat.
  const chat = await w.say('做这些');
  w.chat.say(chat, plan([{ ...item('独立执行', 'A'), agent: 'codex' }]));
  const task = await w.wait(() => w.lane('A'));
  await w.wait(() => w.flow.listRuns({ taskId: task.id }).some((run) => run.agent === 'codex' && run.status === 'running'));
  state = 'exited';
  await w.wait(() => w.db.getTask(task.id)?.status === 'interrupted');
  expect(w.items()[0]).toMatchObject({ status: 'blocked', task_id: task.id });
  expect(w.flow.listRuns({ taskId: task.id }).find((run) => run.kind === 'agent')).toMatchObject({ status: 'interrupted' });
  expect(w.cards('lane_blocked')[0]?.payload.detail).toContain('独立 Codex 任务已停止，可重试');
});

it('reports a tmux session gone only on a confirmed executor answer', async () => {
  await open();
  const bin = join(w.home, 'bin', 'tmux');
  const script = attachScript({ socket: 'isolated-test', stateDir: w.home }, 'test');
  for (const [reason, gone] of [['no server running on /tmp/fake', true], ['cannot read configuration: Permission denied', false]] as const) {
    writeFileSync(bin, `#!/bin/sh\necho "${reason}" >&2\nexit 1\n`);
    const result = await execCommand('/bin/sh', ['-lc', script], { cwd: w.cwd });
    expect(result.stdout.includes('gone;')).toBe(gone);
    expect(result.exitCode).toBe(gone ? 0 : 1);
  }
});

it('returns an externally removed worktree to the pool and keeps branches and other jobs across restart', async () => {
  await open();
  await w.begin([item('删除执行现场', 'A'), item('仍在跑', 'B')]);
  const missing = w.lane('A');
  const running = w.lane('B');
  w.git('worktree', 'remove', missing.worktree_path!);
  await w.handle.engine.reconcileExecutions();
  expect(w.db.getTask(missing.id)).toBeNull();
  expect(w.db.getTask(running.id)?.status).toBe('running');
  expect(w.items().find(i => i.number === 1)).toMatchObject({ task_id: null, status: 'todo' });
  expect(w.git('branch', '--list', missing.branch_name!)).toContain(missing.branch_name);
  await w.restart();
  expect(w.items().find(i => i.number === 1)).toMatchObject({ task_id: null, status: 'todo' });
  expect(w.cards().some(card => card.task_id === missing.id)).toBe(false);
});

it('does not treat an unreachable executor as deleted, but reconciles a missing task or chat record', async () => {
  let networkDown = false;
  await open({ app: { engine: { hostExec: (host) => async (script, opts) =>
    host && networkDown ? { exitCode: 255, stdout: '', stderr: 'SSH disconnected' } : hostExec(null)(script, opts) } } });
  const chat = await w.begin([item('SSH 上的事项', 'A')]);
  const task = w.lane('A');
  const host = w.db.createRemoteHost({ name: 'SSH test', host: 'relay.invalid', username: 'test' });
  w.db.updateTask(task.id, { context: { ...task.context!, remoteHostId: host.id } });
  networkDown = true;
  w.git('worktree', 'remove', task.worktree_path!);
  await w.handle.engine.reconcileExecutions();
  expect(w.db.getTask(task.id)?.status).toBe('running');
  expect(w.items()[0].task_id).toBe(task.id);
  w.db.deleteSession(chat);
  await w.handle.engine.reconcileExecutions();
  expect(w.db.getTask(task.id)).toBeNull();
  expect(w.items()[0]).toMatchObject({ task_id: null, status: 'todo' });

  await w.begin([item('外部删任务记录', 'B')]);
  const other = w.lane('B');
  w.db.deleteTask(other.id);
  await w.handle.engine.reconcileExecutions();
  expect(w.items()[1]).toMatchObject({ task_id: null, status: 'todo' });
  expect(w.exists(other.worktree_path!)).toBe(true);
});

it('rolls back all execution cleanup on a database failure, then broadcasts only the committed retry', async () => {
  await open();
  const chat = await w.begin([item('事务测试', 'A')]);
  const task = w.lane('A');
  const req = w.items()[0];
  const engine = w.handle.engine;
  const run = w.flow.listRuns({ taskId: task.id }).find(x => x.block === 'develop')!;
  const card = w.db.createNeedsYou({ session_id: chat, task_id: task.id, kind: 'permission', title: 'test', payload: {} });
  const oldBox = { kind: 'text' as const, text: '不要发送' };
  w.flow.setOutbox(task.id, oldBox);
  const unsent = w.db.sendingForTasks([task.id], () => w.db.outbox(chat).add('队列中的任务消息'));
  const user = w.db.outbox(chat).add('无关的用户消息');
  const packets: string[] = [];
  w.handle.sse.listen(ev => {
    packets.push(ev.type);
    if (ev.type === 'task_deleted') {
      expect(w.db.getTask(task.id)).toBeNull();
      expect(w.flow.getItem(req.id)?.status).toBe('todo');
      expect(w.flow.getRun(run.id)?.status).toBe('interrupted');
      expect(w.db.getNeedsYou(card.id)?.status).toBe('dismissed');
      expect(w.db.outbox(chat).list().map(m => m.id)).toEqual([user]);
    }
  });
  w.db.db.exec(`CREATE TRIGGER inject_delete_failure BEFORE DELETE ON tasks
    BEGIN SELECT RAISE(ABORT, '故障注入'); END`);
  expect(() => engine.abandonTask(task.id)).toThrow('故障注入');
  expect(w.db.getTask(task.id)?.status).toBe('running');
  expect(w.flow.getItem(req.id)?.task_id).toBe(task.id);
  expect(w.flow.getRun(run.id)?.status).toBe('running');
  expect(w.flow.outbox(task.id)).toEqual(oldBox);
  expect(w.db.getNeedsYou(card.id)?.status).toBe('pending');
  expect(w.db.outbox(chat).list().map(m => m.id)).toEqual([unsent, user]);
  expect(packets).toEqual([]);
  w.db.db.exec('DROP TRIGGER inject_delete_failure');
  expect(engine.abandonTask(task.id)).toBe(true);
  expect(packets.filter(x => x === 'task_deleted')).toHaveLength(1);
  expect(engine.abandonTask(task.id)).toBe(false);
  expect(engine.report(chat, [{ id: req.number, status: 'done', verify: '迟来的回报' }])).toBe(false);
  expect(engine.setRun(run.id, { status: 'passed' }).status).toBe('interrupted');
  expect(w.flow.getItem(req.id)).toMatchObject({ status: 'todo', verify: null });
});

it('interrupts a task atomically and does not accept a late report from the stopped turn', async () => {
  await open();
  const chat = await w.begin([item('暂停的事项', 'A'), item('不能回滚的事项', 'A')]);
  const engine = w.handle.engine;
  const task = w.lane('A');
  const [current, complete] = w.items();
  w.flow.updateItem(complete.id, { status: 'done', verify: '原结果' });
  const box = w.db.sendingForTasks([task.id], () => w.db.outbox(chat).add('任务队列'));
  w.db.db.exec(`CREATE TRIGGER inject_pause_failure BEFORE INSERT ON needs_you
    BEGIN SELECT RAISE(ABORT, '暂停故障'); END`);
  expect(() => engine.pauseExecution(task, '暂停')).toThrow('暂停故障');
  expect(w.db.getTask(task.id)?.status).toBe('running');
  expect(w.flow.getItem(current.id)?.status).toBe('doing');
  expect(w.db.outbox(chat).list().map(m => m.id)).toEqual([box]);
  w.db.db.exec('DROP TRIGGER inject_pause_failure');
  engine.pauseExecution(task, '暂停');
  engine.pauseExecution(task, '重复暂停');
  expect(w.db.getTask(task.id)?.status).toBe('interrupted');
  expect(w.flow.getItem(current.id)).toMatchObject({ status: 'blocked', note: '暂停' });
  expect(w.flow.getItem(complete.id)).toMatchObject({ status: 'done', verify: '原结果' });
  expect(w.cards('lane_blocked')).toHaveLength(1);
  expect(w.db.outbox(chat).list()).toEqual([]);
  w.handle.engine.ctx.createRunnerCallbacks(w.db.getSession(chat)!).onStatus('idle');
  expect(engine.report(chat, [current.number, complete.number].map(id => ({ id, status: 'done' as const, verify: '迟来的回报' })))).toBe(false);
  expect(w.db.getTask(task.id)?.status).toBe('interrupted');
});

it('takes three requirements on two lanes from one message to main, without any GitHub', async () => {
  await open({ files: { 'notes.txt': 'x\n' }, config: { releaseCmd: 'cat a1.txt >> "$HOME/released"; pwd >> "$HOME/where"' } });
  // The user has work of their own in the main folder the whole time.
  writeFileSync(join(w.cwd, 'notes.txt'), 'mine\n');
  writeFileSync(join(w.cwd, 'draft.md'), 'mine too\n');
  const chat = await w.begin([item('甲', 'A', ['a1.txt']), item('乙', 'A'), item('丙', 'B')]);

  const brief = w.chat.to(chat)[1];
  const [a, b] = [w.lane('A'), w.lane('B')];
  expect(a.batch_id).toBe(b.batch_id);
  expect(a.worktree_path).not.toBe(b.worktree_path);
  for (const lane of [a, b]) expect(brief).toContain(lane.worktree_path!);
  expect(brief).toContain('要改的文件：a1.txt');
  expect(brief).toContain('#3 丙');
  expect(brief).toContain('Relay-Item');
  expect(brief).toContain('子代理');
  expect(w.db.listSessions({ projectId: w.projectId })).toHaveLength(1);

  // B is reported while A is still being built: it is checked and boards on its own.
  w.commit(b, 'c.txt', 'c\n', 3);
  w.chat.mutter(chat, report(done(3), 'B'));
  await w.wait(() => w.lane('B').status === 'boarded');
  expect(w.lane('A').status).toBe('running');
  expect(w.cards()).toHaveLength(0);

  w.commit(a, 'a1.txt', '1\n', 1);
  w.commit(a, 'a2.txt', '2\n', 2);
  w.chat.say(chat, report(done(1, 2), 'A'));
  const card = await w.confirmed();
  const train = w.train();
  expect(card.payload).toMatchObject({ reason: 'confirm_departure', trainId: train.id });

  const leaving: Departure = await w.get(`/api/trains/${train.id}/departure`);
  expect(leaving).toMatchObject({ github: false, target_branch: 'main', problems: [], others: [], later: [] });
  expect(leaving.items.map((x) => x.number)).toEqual([1, 2, 3]);
  expect(leaving.pull_requests.map((x) => x.kind).sort()).toEqual(['lane', 'lane', 'train']);
  expect(leaving.release_command).toContain('released');
  // Nothing was configured, and nobody claims that it passed.
  expect(leaving.checks.find((x) => x.label === '单元测试')?.status).toBe('skipped');
  expect(w.flow.listRuns({ taskId: a.id }).find((x) => x.block === 'check')).toMatchObject({ status: 'skipped', summary: '未配置检查命令，只做了范围和反作弊检查' });
  expect(w.onMain('a1.txt')).toBeNull();

  await w.depart();
  await w.wait(() => w.train().released_at);
  expect([w.onMain('a1.txt'), w.onMain('a2.txt'), w.onMain('c.txt')]).toEqual(['1', '2', 'c']);
  expect(readFileSync(join(w.home, 'released'), 'utf8')).toBe('1\n');
  expect(readFileSync(join(w.home, 'where'), 'utf8')).not.toBe(`${w.cwd}\n`);
  expect(w.items().map((x) => [x.status, x.commit_sha !== null])).toEqual([['done', true], ['done', true], ['done', true]]);
  expect(w.lanes().map((x) => x.status)).toEqual(['done', 'done']);

  // The main folder moved along, with the user's files as they were; nothing of ours is left.
  expect(readFileSync(join(w.cwd, 'a1.txt'), 'utf8')).toBe('1\n');
  expect(readFileSync(join(w.cwd, 'notes.txt'), 'utf8')).toBe('mine\n');
  expect(w.git('status', '--porcelain').split('\n').sort()).toEqual(['?? draft.md', 'M notes.txt']);
  await w.wait(() => w.git('branch', '--format=%(refname:short)') === 'main');
  expect(w.git('worktree', 'list').split('\n')).toHaveLength(1);
  expect(w.git('stash', 'list')).toBe('');
  expect(w.git('log', '--format=%B', 'main')).toContain('Relay-Item: 3');

  const detail: ItemDetail = await w.get(`/api/items/${w.items()[0].id}`);
  expect(detail.lane_items.map((x) => x.number)).toEqual([2]);
  expect(detail.runs.filter((x) => x.task_id).map((x) => [x.block, x.status])).toEqual([
    ['prepare', 'passed'], ['develop', 'passed'], ['check', 'skipped'], ['open_pr', 'passed'], ['merge', 'passed']]);
  expect(detail.runs.find((x) => x.block === 'develop')?.session_id).toBe(chat);
  expect(detail.runs.filter((x) => !x.task_id).map((x) => x.block)).toEqual(expect.arrayContaining(['check', 'confirm', 'merge', 'release']));
  const home: { entries: HomeEntry[] } = await w.get(`/api/home?projectId=${w.projectId}`);
  expect(home.entries.map((x) => [x.group, x.step, x.unseen])).toEqual(Array(3).fill(['done', '已发布', true]));
}, 40_000);

it('mirrors to GitHub: two lane pull requests and one for the train, closed by themselves', async () => {
  await open({ github: true });
  const chat = await w.begin([item(`看 ${w.cwd}/a.txt 和 ~/x`, 'A'), item('乙', 'B')]);
  w.commit(w.lane('A'), 'a1.txt', '1\n', 1);
  w.commit(w.lane('B'), 'b1.txt', '1\n', 2);
  w.chat.say(chat, report([{ id: 1, status: 'done', verify: `在 ${w.lane('A').worktree_path}/a1.txt 和 /Users/me/secret/log 看过，见 https://example.com/home/x` }, ...done(2)]));
  await w.confirmed();
  expect(w.gh.prs.map((x) => x.base === 'main')).toEqual([false, false, true]);
  const [one, two, train] = [...w.gh.prs].sort((a, b) => Number(b.title.includes('a.txt')) - Number(a.title.includes('a.txt')));
  await w.wait(() => (w.gh.exec(['pr', 'list', '--state', 'all']), one.state === 'MERGED' && two.state === 'MERGED'));
  expect(train).toMatchObject({ draft: true, state: 'OPEN' });

  // The repository may be public: no path of this machine gets out.
  for (const pr of w.gh.prs) {
    expect(pr.title + pr.body).not.toMatch(/\/Users|\/private|\/var\/|\/tmp|~\//);
    expect(pr.body).not.toContain('做这些');
  }
  expect(one.body).toContain('https://example.com/home/x');
  expect(one.body).toContain('在 a1.txt 和');
  expect(train.body).toContain(`#${one.number}`);

  // More work after the pull request was opened is pushed, not just claimed.
  const pr = w.flow.listPullRequests({ trainId: w.train().id }).find((x) => x.kind === 'train')!;
  expect(pr).toMatchObject({ remote_number: train.number, sync_error: null });
  expect(pr.pushed_sha).toBe(w.sh(w.origin, 'rev-parse', w.train().branch_name));

  await w.depart();
  await w.wait(() => w.items().every((x) => x.status === 'done'));
  expect(train.state).toBe('MERGED');
  expect(w.gh.calls.filter((x) => x[1] === 'merge')).toHaveLength(1);
  expect(w.gh.calls.flat()).not.toContain('--admin');
  expect(w.train()).toMatchObject({ status: 'merged', merged_sha: train.sha });
  expect(w.git('rev-parse', 'main')).toBe(train.sha);
  await w.wait(() => w.sh(w.origin, 'branch', '--format=%(refname:short)') === 'main');
  expect(w.gh.prs).toHaveLength(3);
}, 40_000);

it('notices a train merged on the website', async () => {
  await open({ github: true });
  const chat = await w.begin([item('甲', 'A')]);
  w.commit(w.lane('A'), 'a1.txt', '1\n', 1);
  w.chat.say(chat, report(done(1)));
  await w.confirmed();
  const [, train] = w.gh.prs;
  w.gh.merge(train.number);
  const pr = w.flow.listPullRequests({ trainId: w.train().id }).find((x) => x.kind === 'train')!;
  await w.post(`/api/pull-requests/${pr.id}/sync`);
  await w.wait(() => w.items()[0].status === 'done');
  expect(w.lanes()[0].status).toBe('done');
  expect(w.cards()).toHaveLength(0);
  expect(w.onMain('a1.txt')).toBe('1');
  expect(w.gh.calls.some((x) => x[1] === 'merge')).toBe(false);
}, 30_000);

it('stops and explains when GitHub refuses the merge, then goes on when asked again', async () => {
  await open({ github: true });
  const chat = await w.begin([item('甲', 'A')]);
  w.commit(w.lane('A'), 'a1.txt', '1\n', 1);
  w.chat.say(chat, report(done(1)));
  await w.confirmed();
  w.gh.refuses = 'the base branch policy prohibits the merge';
  await w.depart();
  const card = await w.wait(() => w.cards('confirm_departure').find((x) => x.payload.stopped));
  expect(card.payload.detail).toContain('policy prohibits');
  expect(w.onMain('a1.txt')).toBeNull();
  expect(w.train().status).toBe('open');
  // Neither a restart nor clearing the card presses the button.
  await w.post(`/api/needs-you/${card.id}/resolve`, { resolution: { decision: 'dismiss' }, status: 'dismissed' });
  await w.restart();
  await w.confirmed();
  expect(w.gh.calls.filter((x) => x[1] === 'merge')).toHaveLength(1);
  w.gh.refuses = null;
  await w.depart();
  await w.wait(() => w.items()[0].status === 'done');
}, 30_000);

it('sends the rest off when one lane fails', async () => {
  await open({ config: { testCmd: 'test ! -f broken' } });
  const chat = await w.begin([item('甲', 'A'), item('乙', 'B')]);
  w.commit(w.lane('A'), 'good', 'x\n', 1);
  w.commit(w.lane('B'), 'broken', 'x\n', 2);
  w.chat.say(chat, report(done(1), 'A') + '\n' + report(done(2), 'B'));
  await w.wait(() => w.lane('B').status === 'repairing' && w.chat.to(chat).length === 3);
  expect(w.chat.to(chat)[2]).toContain('failedChecks');
  await w.wait(() => w.lane('A').status === 'boarded');
  w.commit(w.lane('B'), 'still', 'x\n', 2);
  w.chat.say(chat, report(done(2), 'B'));
  const card = await w.wait(() => w.cards('lane_blocked')[0]);
  expect(card).toMatchObject({ task_id: w.lane('B').id });
  expect(w.chat.to(chat)).toHaveLength(3);

  await w.confirmed();
  const entries: HomeEntry[] = (await w.get('/api/home')).entries;
  expect(entries.find((x) => x.item.number === 2)).toMatchObject({ group: 'needs_you', needs_you: [{ id: card.id }] });
  await w.depart();
  await w.wait(() => w.items()[0].status === 'done');
  expect([w.onMain('good'), w.onMain('broken')]).toEqual(['x', null]);
  expect(w.items()[1].status).toBe('blocked');

  // Fixed by hand, the lane goes on from the failed check and takes the next train.
  rmSync(join(w.lane('B').worktree_path!, 'broken'));
  w.sh(w.lane('B').worktree_path!, 'commit', '-qam', '手动修好');
  expect((await w.post(`/api/tasks/${w.lane('B').id}/retry`)).statusCode).toBe(200);
  await w.wait(() => w.lane('B').status === 'boarded');
  expect(w.db.listTrains(w.projectId)).toHaveLength(2);
  expect(w.cards('lane_blocked')).toHaveLength(0);
}, 40_000);

it('has a conflict between lanes solved once in the chat, then boards', async () => {
  await open();
  const chat = await w.begin([item('甲', 'A'), item('乙', 'B')]);
  w.commit(w.lane('A'), 'a.txt', 'one 甲\n', 1);
  w.commit(w.lane('B'), 'a.txt', 'one 乙\n', 2);
  w.chat.say(chat, report(done(1, 2)));
  await w.wait(() => w.chat.to(chat).length === 3);
  const [first, second] = w.lane('A').status === 'boarded' ? ['A', 'B'] : ['B', 'A'];
  expect(w.lane(first).status).toBe('boarded');
  const lane = w.lane(second);
  expect(lane.status).toBe('repairing');
  expect(w.chat.to(chat)[2]).toContain('- a.txt');
  expect(w.chat.to(chat)[2]).toContain(`git merge ${w.train().branch_name}`);

  const dir = lane.worktree_path!;
  try { w.sh(dir, 'merge', w.train().branch_name); } catch { /* the conflict */ }
  writeFileSync(join(dir, 'a.txt'), 'one 甲 乙\n');
  w.sh(dir, 'commit', '-qam', '解决冲突');
  w.chat.say(chat, report(done(second === 'A' ? 1 : 2), second));
  await w.confirmed();
  await w.depart();
  await w.wait(() => w.items().every((x) => x.status === 'done'));
  expect(w.onMain('a.txt')).toBe('one 甲 乙');
}, 40_000);

it('sets a stuck requirement apart and takes the finished one along', async () => {
  await open();
  const chat = await w.begin([item('甲', 'A'), item('乙', 'A')]);
  w.commit(w.lane('A'), 'good', 'x\n', 1);
  w.commit(w.lane('A'), 'half', 'x\n', 2);
  w.chat.say(chat, report([...done(1), { id: 2, status: 'blocked', verify: '缺少密钥' }]));
  await w.confirmed();
  const card = w.cards('lane_blocked')[0];
  expect(card.payload.detail).toBe('缺少密钥');
  expect(w.items().map((x) => [x.status, x.note])).toEqual([['ready', expect.stringContaining('已上车')], ['blocked', '缺少密钥']]);
  await w.depart();
  await w.wait(() => w.onMain('good') === 'x');
  // Its half-finished commit did not ride along.
  expect(w.onMain('half')).toBeNull();

  // "Retry" gives it a lane of its own in the same chat.
  await w.post(`/api/tasks/${card.task_id}/retry`);
  await w.wait(() => w.chat.to(chat).length === 3);
  expect(w.chat.to(chat)[2]).toContain('#2 乙');
  expect(w.chat.to(chat)[2]).not.toContain('甲');
}, 30_000);

it('asks once for what has no evidence or no commit, and commits what was left lying', async () => {
  await open();
  const chat = await w.begin([item('甲', 'A'), item('乙', 'A')]);
  writeFileSync(join(w.lane('A').worktree_path!, 'loose.txt'), 'x\n');
  w.chat.say(chat, report([...done(1), { id: 2, status: 'done', verify: '' }]));
  await w.wait(() => w.chat.to(chat).length === 3);
  expect(w.chat.to(chat)[2]).toContain('#2 乙：没有验证结果');
  w.chat.say(chat, report(done(1, 2)));
  await w.confirmed();
  expect(w.items().every((x) => x.commit_sha)).toBe(true);
  expect(w.git('log', '--format=%B', w.train().branch_name)).toMatch(/Relay-Item: 1\nRelay-Item: 2/);

  // The second time round it is not asked again but set apart.
  await w.post(`/api/sessions/${chat}/messages`, { text: '再来' });
  w.chat.say(chat, plan([item('丙', 'A')]));
  await w.wait(() => w.chat.to(chat).length === 5);
  w.chat.say(chat, report(done(3)));
  await w.wait(() => w.chat.to(chat).length === 6);
  expect(w.chat.to(chat)[5]).toContain('没有对应的提交');
  w.chat.say(chat, report(done(3)));
  await w.wait(() => w.cards('lane_blocked')[0]);
  expect(w.chat.to(chat)).toHaveLength(6);

  // Settled in the chat instead of with the button: the new report counts.
  w.commit(w.lanes().at(-1)!, 'late', 'x\n', 3);
  w.chat.say(chat, report(done(3)));
  await w.wait(() => w.items()[2].status === 'ready');
  expect(w.cards('lane_blocked')).toHaveLength(0);
}, 30_000);

it('keeps the changes in the main folder and stops when they are in the way', async () => {
  await open();
  const chat = await w.begin([item('甲', 'A')]);
  w.commit(w.lane('A'), 'a.txt', 'two\n', 1);
  w.chat.say(chat, report(done(1)));
  await w.confirmed();
  writeFileSync(join(w.cwd, 'a.txt'), 'mine\n');
  const before = w.git('rev-parse', 'main');
  await w.depart();
  const card = await w.wait(() => w.cards('local_changes')[0]);
  expect(card.payload.files).toEqual(['a.txt']);
  expect(readFileSync(join(w.cwd, 'a.txt'), 'utf8')).toBe('mine\n');
  expect(w.git('rev-parse', 'main')).toBe(before);
  expect(w.git('stash', 'list')).toBe('');
  w.git('checkout', '-q', 'a.txt');
  await w.depart();
  await w.wait(() => w.items()[0].status === 'done');
  expect(readFileSync(join(w.cwd, 'a.txt'), 'utf8')).toBe('two\n');
}, 30_000);

it('builds two chats at once, starts from the newest main, and starts a queued batch in its own chat', async () => {
  await open({ files: { '.gitignore': 'node_modules/\n' }, config: { setupCmd: 'echo ok > node_ready' } });
  await w.post('/api/trains', { project_id: w.projectId });
  w.git('commit', '-q', '--allow-empty', '-m', 'x'); writeFileSync(join(w.cwd, 'later.txt'), 'x\n'); w.git('add', '.'); w.git('commit', '-qm', 'later');
  const one = await w.begin([item('甲', 'A')]);
  expect(w.exists(join(w.lanes()[0].worktree_path!, 'later.txt'))).toBe(true);
  expect(w.exists(join(w.lanes()[0].worktree_path!, 'node_ready'))).toBe(true);
  expect(w.db.listTrains(w.projectId)).toHaveLength(1);

  const two = await w.say('再做一个');
  w.chat.say(two, plan([item('乙', 'A')]));
  await w.wait(() => w.chat.to(two).length === 2);
  expect(w.lanes().map((x) => [x.session_id, x.status])).toEqual([[one, 'running'], [two, 'running']]);

  // Started from the list while that chat is busy: it waits, then goes out by itself.
  const queued = (await w.post('/api/items', { project_id: w.projectId, title: '丙', accept: ['能用'] })).json();
  await w.post(`/api/sessions/${two}/messages`, { text: '先聊点别的' });
  const started = await w.post('/api/items/start', { ids: [queued.id], session_id: two });
  expect(started.statusCode).toBe(202);
  await new Promise((r) => setTimeout(r, 400));
  expect(w.chat.to(two)).toHaveLength(3);
  w.chat.say(two, '聊完了');
  await w.wait(() => w.chat.to(two).length === 4);
  expect(w.chat.to(two)[3]).toContain('#3 丙');
}, 30_000);

it('keeps unrelated requirements in lanes of their own, and starts the one past the limit when a slot is free', async () => {
  await open({ config: { maxLanes: 1 } });
  const chat = await w.begin([item('甲', 'A', ['a1.txt']), item('乙', 'B', ['b1.txt']), item('丙', 'C', ['a1.txt'])]);
  // 丙 changes what 甲 changes and joins it; 乙 shares nothing and gets its own lane, which waits.
  expect(w.lanes().map((x) => [x.lane_key, w.flow.listItems({ taskId: x.id }).map((i) => i.title)])).toEqual([['A', ['甲', '丙']], ['B', ['乙']]]);
  const brief = w.chat.to(chat)[1];
  expect(brief).toContain('#1 甲');
  expect(brief).not.toContain('#2 乙');
  await new Promise((r) => setTimeout(r, 300));
  expect(w.chat.to(chat)).toHaveLength(2);

  const a = w.lane('A');
  w.commit(a, 'a1.txt', '1\n', 1);
  w.commit(a, 'a2.txt', '3\n', 3);
  w.chat.say(chat, report(done(1, 3), 'A'));
  await w.wait(() => w.chat.to(chat).length === 3);
  expect(w.chat.to(chat)[2]).toContain('#2 乙');
  expect(w.chat.to(chat)[2]).toContain(w.lane('B').worktree_path!);
}, 30_000);

it('goes back over nothing after a restart in the middle of any block', async () => {
  let hang: ((args: string[]) => boolean) | null = null;
  let stuck = false;
  const hold = async () => { hang = null; stuck = true; await never; };
  // The command itself finishes; Relay dies before it hears about it.
  const gitRunner: CommandRunner = async (cmd, args, o) => {
    const res = await execCommand(cmd, args, o);
    if (hang?.(args)) await hold();
    return res;
  };
  await open({ github: true, app: { gitRunner } });
  let ghHang: string | null = null;
  w.gh.after = async (args) => { if (ghHang && args[1] === ghHang) { ghHang = null; await hold(); } };
  const crash = async () => { await w.wait(() => stuck); stuck = false; await w.restart(); };
  w.db.updateProject(w.projectId, { config: { releaseCmd: 'echo run >> "$HOME/released"; sleep 1' } });

  // Prepare: the worktree exists, nobody wrote it down.
  hang = (args) => args.includes('worktree') && args.includes('add');
  const chat = await w.say('做');
  w.chat.say(chat, plan([item('甲', 'A')]));
  await crash();
  await w.wait(() => w.chat.to(chat).length === 1);
  expect(w.lanes()).toHaveLength(1);

  // Develop: the turn is cut off. Relay asks instead of guessing; "retry" goes on in the same chat.
  await w.restart();
  await w.wait(() => w.cards('lane_blocked')[0]);
  await w.post(`/api/tasks/${w.lanes()[0].id}/retry`);
  await w.wait(() => w.chat.to(chat).length === 1);
  expect(w.chat.starts[0].claudeSessionId).toBeTruthy();
  expect(w.cards('lane_blocked')).toHaveLength(0);

  // Open PR: GitHub has it, Relay does not know.
  w.commit(w.lanes()[0], 'a1.txt', '1\n', 1);
  ghHang = 'create';
  w.chat.say(chat, report(done(1)));
  // Merge onto the train: the branch moved, the record did not.
  await crash();
  hang = (args) => args.includes('update-ref') && args.some((x) => x.startsWith('refs/heads/train/'));
  await w.wait(() => stuck || w.lanes()[0].status === 'boarded');
  if (stuck) await crash();
  await w.confirmed();
  expect(w.gh.prs).toHaveLength(2);
  expect(w.git('rev-list', '--merges', '--count', w.train().branch_name)).toBe('1');

  // Merge into main: GitHub did it, Relay never heard.
  ghHang = 'merge';
  await w.depart();
  await crash();
  // Release: started, and Relay is gone while it runs.
  await w.wait(() => existsSync(join(w.home, 'released')));
  await w.restart();
  await w.wait(() => w.train().released_at);
  expect(readFileSync(join(w.home, 'released'), 'utf8')).toBe('run\n');
  expect(w.gh.calls.filter((x) => x[1] === 'merge')).toHaveLength(1);
  expect(w.gh.calls.filter((x) => x[1] === 'create')).toHaveLength(2);
  expect(w.git('rev-list', '--merges', '--count', 'main')).toBe('2');
  expect(w.items()[0].status).toBe('done');
}, 90_000);

it('asks when it cannot tell whether a release went out, and never repeats one by itself', async () => {
  await open({ config: { releaseCmd: 'echo run >> "$HOME/released"; [ -f "$HOME/ok" ] || { echo 密钥过期; exit 3; }' } });
  const chat = await w.begin([item('甲', 'A')]);
  w.commit(w.lane('A'), 'a1.txt', '1\n', 1);
  w.chat.say(chat, report(done(1)));
  await w.confirmed();
  await w.depart();
  const card = await w.wait(() => w.cards('release_failed')[0]);
  expect(card.payload).toMatchObject({ exitCode: 3, trainId: w.train().id });
  expect(card.payload.tail).toContain('密钥过期');
  await w.restart();
  await new Promise((r) => setTimeout(r, 400));
  const released = () => readFileSync(join(w.home, 'released'), 'utf8');
  expect(released()).toBe('run\n');
  expect((await w.post(`/api/trains/${w.train().id}/depart`)).statusCode).toBe(409);

  writeFileSync(join(w.home, 'ok'), '');
  w.db.updateProject(w.projectId, { config: { releaseCmd: 'echo run >> "$HOME/released"; sleep 30' } });
  await w.depart({ release: 'again' });
  await w.wait(() => released() === 'run\nrun\n');
  // The executor lost the job while Relay was away.
  await w.handle.close();
  rmSync(join(w.home, '.relay/jobs'), { recursive: true, force: true });
  await w.open();
  await w.wait(() => w.cards('release_unknown')[0]);
  expect(w.items()[0].status).toBe('ready');
  await w.depart({ release: 'done' });
  await w.wait(() => w.items()[0].status === 'done');
  expect(released()).toBe('run\nrun\n');
}, 40_000);

it('merges by itself once GitHub can be reached again', async () => {
  await open({ github: true, app: { engine: { offlineRetryMs: 60 } } });
  const chat = await w.begin([item('甲', 'A')]);
  w.commit(w.lane('A'), 'a1.txt', '1\n', 1);
  w.chat.say(chat, report(done(1)));
  await w.confirmed();
  w.gh.refuses = 'Post "https://api.github.com/graphql": EOF';
  await w.depart();
  await w.wait(() => w.gh.calls.filter((x) => x[1] === 'merge').length > 2);
  expect(w.cards()).toHaveLength(0);
  expect((await w.get(`/api/trains/${w.train().id}`)).step).toContain('自动重试');
  w.gh.refuses = null;
  await w.wait(() => w.items()[0].status === 'done');
}, 30_000);
