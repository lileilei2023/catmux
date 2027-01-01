// What a person does to a train by hand: take a lane off, call the whole train
// off, or take back what it merged. Everything that can fail is worked out in the object store first.
// Then what is about to happen is written down, so that a restart finishes it,
// and only after that a branch or a pull request is touched.

import type { EjectResult, Item, Project, RevertResult, Task, Train, TrainCommit, TrainManual, TrainManualLane } from '@relay/shared';
import {
  closePullRequest, commitTree, execGit, execGitOrThrow, isAncestor, moveBranch, resolveBaseRef, revParse, transplant, treeOf, trialMerge, viewPullRequest,
} from '../git/index.js';
import { getTaskWorktreePaths } from '../git/worktree.js';
import { freshenTrain, installDependencies, laneBase, openTrain } from './blocks/prepare.js';
import { recordTrainPullRequest, syncPullRequest } from './blocks/publish.js';
import { errorText, type FlowEngine } from './engine.js';
import { refreshPullRequest } from './finish.js';
import { aboutLane } from './lane-name.js';

const RESUME_MS = 30_000;

/** Nothing was changed; `files` are the ones that stand in the way. */
export class ManualError extends Error {
  constructor(message: string, public readonly files: string[] = []) {
    super(files.length ? `${message}冲突的文件：${files.join('、')}` : message);
  }
}

/** A lane made anew, so that boarding again really brings its work back. */
interface Carried {
  head: string;
  branch: string;
  base: string;
  /** Old commits of the lane and what they are now. */
  renamed: Record<string, string>;
  /** It builds on other lanes of that train and could not be told apart from them. */
  tied: boolean;
}

type Operation =
  | { kind: 'eject'; run: string; task: string; to: string; lane: Carried }
  | { kind: 'cancel'; run: string; lanes: Record<string, Carried> };

const keyOf = (train: Pick<Train, 'id'>) => `train_manual:${train.id}`;
const operation = (e: FlowEngine, train: Train) => e.store.getState<Operation>(train.project_id, keyOf(train));
const setOperation = (e: FlowEngine, train: Train, op: Operation | null) => e.store.setState(train.project_id, keyOf(train), op);

/** Something is being done to it by hand: it must not merge before that is finished. */
export const heldTrain = (e: FlowEngine, train: Train): boolean => Boolean(operation(e, train));

const EJECTED = 'eject';

/** Taking a lane off, or code back, is a change nobody has said "go" to, also where the pipeline never asks. */
export function asksAgain(e: FlowEngine, train: Train): boolean {
  return e.aboard(train).some((x) => x.context?.revert) || e.store.listRuns({ trainId: train.id, status: 'passed' }).some((x) => !x.task_id && x.external_id === EJECTED);
}

/** Why its load can no longer be changed; null when it can. */
export function whyFixed(e: FlowEngine, train: Train): string | null {
  const open = e.store.listRuns({ trainId: train.id }).filter((x) => x.kind === 'block' && !x.task_id && (x.status === 'running' || x.status === 'waiting'));
  if (train.status === 'aborted') return '这趟班车已经取消了';
  if (train.released_at) return '这趟班车已经发布了，不能再移出或取消';
  if (open.some((x) => x.block === 'release')) return '这趟班车正在发布，不能移出或取消';
  if (train.merged_sha) return `这趟班车已经合进 ${train.base_branch}，不能再移出或取消`;
  if (e.trainOver(train)) return '这趟班车已经结束';
  if (!e.trainMerges(train)) return '这趟班车由项目自己的脚本合并，没有班车分支，要在 GitHub 上关掉对应的 PR';
  if (open.some((x) => x.block === 'merge')) return `这趟班车正在合进 ${train.base_branch}，不能移出或取消`;
  return null;
}

const lanesAboard = (e: FlowEngine, train: Train) => e.aboard(train).sort((a, b) => a.created_at - b.created_at || (a.lane_key ?? '').localeCompare(b.lane_key ?? ''));
const numbers = (e: FlowEngine, tasks: Task[]) => tasks.flatMap((x) => e.laneItems(x)).map((x) => `#${x.number} ${x.title}`).join('、');

/** Empty when they cannot be told apart; trying to take them back says so. */
async function ownCommits(e: FlowEngine, train: Train, task: Task): Promise<TrainCommit[]> {
  try {
    const { own } = await laneChange(e, e.project(train.project_id), task, await mainBefore(e, train));
    return own.map(({ sha, subject }) => ({ sha, subject }));
  } catch (err) {
    if (err instanceof ManualError) return [];
    throw err;
  }
}

export async function trainManual(e: FlowEngine, train: Train): Promise<TrainManual> {
  const tasks = lanesAboard(e, train);
  const kept = whyKept(e, train);
  const lanes: TrainManualLane[] = [];
  for (const task of tasks) {
    const done = revertOf(e, task);
    lanes.push({
      task_id: task.id, key: task.lane_key ?? 'A', title: task.title, items: itemsOf(e, task).map(({ id, number, title }) => ({ id, number, title })),
      commits: kept ? [] : await ownCommits(e, train, task),
      reverted: done && { id: done.item.id, number: done.item.number, status: done.item.status },
    });
  }
  return { fixed: whyFixed(e, train), kept, lanes };
}

// ---- What one lane has changed ----

interface Commit extends TrainCommit { body: string }
interface Change {
  /** The train without the lane, and with it: trees or commits. */
  before: string;
  after: string;
  /** The lane's own commits, oldest first, without merges. */
  own: Commit[];
}

async function mergeBase(cwd: string, a: string, b: string, o: object): Promise<string | null> {
  const res = await execGit(cwd, ['merge-base', a, b], o);
  return res.exitCode === 0 ? res.stdout.trim() : null;
}

/**
 * The lane may have brought a newer main branch along, to settle a conflict say. That part is not its own: undone
 * together with the lane, it would silently take other people's work back.
 */
async function changeBetween(cwd: string, on: { without: string; head: string; after: string; main: string | null }, o: object): Promise<Change> {
  const { without, head, after, main } = on;
  const shared = main ? await mergeBase(cwd, head, main, o) : null;
  if (!main) {
    // Nothing says which part came from the main branch, so a lane that merged anything in is not guessed at.
    for (const sha of (await execGitOrThrow(cwd, ['rev-list', '--first-parent', '--merges', head, '--not', without], o)).split('\n').filter(Boolean)) {
      if (!await isAncestor(cwd, `${sha}^2`, without, o)) throw new ManualError('这条 lane 合入过别的分支，分不出哪些改动是它的');
    }
  }
  let before = without;
  if (shared && !await isAncestor(cwd, shared, without, o)) {
    const trial = await trialMerge(cwd, without, shared, o);
    if (trial.conflicts) throw new ManualError('这条 lane 同时解决了和主干的冲突，它的改动分不开。', trial.conflicts);
    before = trial.tree;
  }
  const out = await execGitOrThrow(cwd, ['log', '--first-parent', '--no-merges', '--reverse', '--format=%H%x1f%s%x1f%B%x1e', head, '--not', without, ...(shared ? [shared] : [])], o);
  const own = out.split('\x1e').map((x) => x.trim()).filter(Boolean).map((x): Commit => {
    const [sha, subject, body] = x.split('\x1f');
    return { sha, subject, body };
  });
  return { before, after, own };
}

async function laneChange(e: FlowEngine, project: Project, task: Task, main: string | null): Promise<Change> {
  const o = e.git(project); const { cwd } = project;
  const after = task.candidate_sha && await revParse(cwd, task.candidate_sha, o);
  const [without, head] = after ? (await execGitOrThrow(cwd, ['rev-list', '--parents', '-n', '1', after], o)).trim().split(' ').slice(1) : [];
  const shas = itemsOf(e, task).flatMap((x) => x.commit_sha ?? []);
  let known = Boolean(head) && !shas.length;
  for (const sha of head ? shas : []) known ||= await isAncestor(cwd, sha, head, o) && !await isAncestor(cwd, sha, without, o);
  if (!after || !known) throw new ManualError(`lane ${task.lane_key ?? 'A'} 不是由 Saidone 合上车的，分不出哪些改动是它的`);
  return changeBetween(cwd, { without, head, after, main }, o);
}

const REVERTS = /This reverts commit ([0-9a-f]{40})/g;

/** The same change as new commits on `onto`; null when it does not fit there. */
async function rebuild(e: FlowEngine, project: Project, task: Task, change: Change, onto: string): Promise<Pick<Carried, 'head' | 'renamed'> | null> {
  const o = e.git(project); const { cwd } = project;
  const whole = await transplant(cwd, change.before, change.after, onto, o);
  if (whole.conflicts) return null;
  let at = onto;
  const renamed: Record<string, string> = {};
  for (const x of change.own) {
    const next = await transplant(cwd, `${x.sha}^`, x.sha, at, o);
    if (next.conflicts) break;
    const [subject, ...rest] = x.body.replace(REVERTS, (line, sha: string) => (renamed[sha] ? `This reverts commit ${renamed[sha]}` : line)).split('\n');
    // Naming the old one also keeps the two apart when both are made within one second.
    renamed[x.sha] = at = await commitTree(cwd, next.tree, [at], [subject, `原提交 ${x.sha}`, rest.join('\n').trim()].filter(Boolean).join('\n\n'), o);
  }
  if (change.own.length && Object.keys(renamed).length === change.own.length && await treeOf(cwd, at, o) === whole.tree) return { head: at, renamed };
  return { head: await squash(e, project, task, change, whole.tree, onto), renamed: {} };
}

async function squash(e: FlowEngine, project: Project, task: Task, change: Change, tree: string, onto: string): Promise<string> {
  const own = new Set(change.own.map((x) => x.sha));
  const undone = [...new Set(change.own.flatMap((x) => [...x.body.matchAll(REVERTS)].map((m) => m[1])))].filter((x) => !own.has(x));
  const message = [task.title, change.own.map((x) => `- ${x.subject}`).join('\n'), undone.map((x) => `This reverts commit ${x}.`).join('\n'),
    e.laneItems(task).map((x) => `Relay-Item: ${x.number}`).join('\n')].filter(Boolean).join('\n\n');
  return commitTree(project.cwd, tree, [onto], message, e.git(project));
}

/** A name nobody has used: the old one may still be at GitHub, with the old commits. */
async function freeBranch(e: FlowEngine, project: Project, task: Task): Promise<string> {
  const o = e.git(project);
  const used = new Set([task.branch_name, ...e.store.listPullRequests({ taskId: task.id }).map((x) => x.head_branch)]);
  for (let n = 2; ; n += 1) {
    const name = `relay-${task.id}-${n}`;
    if (!used.has(name) && !await revParse(project.cwd, `refs/heads/${name}`, o) && !await revParse(project.cwd, `refs/remotes/origin/${name}`, o)) return name;
  }
}

/** Also those that were taken back: they are over, but still say which commits were the lane's. */
const itemsOf = (e: FlowEngine, task: Task) => e.store.listItems({ taskId: task.id });

const reverted = (commits: TrainCommit[]) => commits.map((x) => `This reverts commit ${x.sha}.`).join('\n');

// ---- Lanes that go back ----

/** Its work stays, on a branch of its own, and waits for the user to send it on again. */
function returnLane(e: FlowEngine, task: Task, lane: Carried, on: { note: string; train: string | null }): void {
  const old = e.lanePullRequest(task);
  e.setTask(task.id, {
    status: 'frozen', train_id: on.train, branch_name: lane.branch, base_sha: lane.base, candidate_sha: lane.head, gate_report: null, pr_url: null,
    block_index: e.blocksOf(task).findIndex((x) => x.kind === 'check'), context: { ...task.context!, returned: { head: lane.head } },
  });
  const note = `${on.note}${lane.tied ? '它建在同车其他 lane 的改动上，再上车时会一起带上。' : ''}`;
  for (const x of e.laneItems(task)) {
    e.setItem(x.id, { status: 'blocked', train_id: on.train, note, commit_sha: (x.commit_sha && lane.renamed[x.commit_sha]) || lane.head });
  }
  // The old one is merged for good, into a branch that no longer has the work.
  if (old && old.head_branch !== lane.branch) {
    const pr = e.store.createPullRequest({ project_id: task.project_id, kind: 'lane', task_id: task.id, train_id: on.train, title: old.title, body: old.body, head_branch: lane.branch, base_branch: old.base_branch, head_sha: lane.head });
    e.ctx.sse.broadcast({ type: 'pull_request', data: pr });
  }
  e.note(task.session_id, `lane ${task.lane_key ?? 'A'}：${note}`);
}

/** The lane was taken off a train, or built on one that was called off since. */
export function leftBehind(e: FlowEngine, task: Task): boolean {
  if (!e.boards(task) || !task.branch_name) return false;
  return Boolean(task.context?.returned) || Boolean(task.train_id && e.db.getTrain(task.train_id)?.status === 'aborted');
}

async function keepBranch(e: FlowEngine, project: Project, branch: string, sha: string): Promise<void> {
  const o = e.git(project);
  if (!await revParse(project.cwd, `refs/heads/${branch}`, o)) await execGitOrThrow(project.cwd, ['update-ref', `refs/heads/${branch}`, sha, '0'.repeat(40)], o);
}

/** Give such a lane its worktree and a train back before it is checked again. May run twice. */
export async function backToWork(e: FlowEngine, project: Project, task: Task): Promise<Task> {
  if (!leftBehind(e, task)) return task;
  const o = e.git(project); const { cwd } = project;
  const back = task.context?.returned;
  const old = task.train_id ? e.db.getTrain(task.train_id) : null;
  const express = Boolean(task.context?.express);
  let dir = task.worktree_path;
  if (!back && old && dir) await shed(e, project, task, old, dir);
  const train = await e.serial(`${project.id}:refs`, async () => {
    await e.fetch(project);
    const found = await openTrain(e, project, task.train_id, e.pipelineOf(task), express);
    e.setTask(task.id, { train_id: found.id });
    await freshenTrain(e, project, found);
    return found;
  });
  let now = e.db.getTask(task.id)!;
  if (back) {
    const branch = now.branch_name!;
    await keepBranch(e, project, branch, back.head);
    dir ??= getTaskWorktreePaths(cwd, task.id).worktreePath;
    // Asked of the folder itself: a leftover plain one would answer for the main checkout.
    const at = await execGit(dir, ['rev-parse', '--show-toplevel', '--abbrev-ref', 'HEAD'], o).catch(() => null);
    const [top, current] = at?.exitCode === 0 ? at.stdout.trim().split('\n') : [];
    if (!top?.endsWith(`/${task.id}`)) {
      await execGit(cwd, ['worktree', 'prune'], o);
      await execGitOrThrow(cwd, ['-c', 'core.hooksPath=/dev/null', 'worktree', 'add', dir, branch], o);
    } else if (current !== branch) await execGitOrThrow(dir, ['-c', 'core.hooksPath=/dev/null', 'switch', branch], o);
    await installDependencies(e, project, dir);
    const { returned: _, ...context } = now.context!;
    now = e.setTask(task.id, { worktree_path: dir, context });
  }
  for (const x of e.laneItems(now)) e.setItem(x.id, { train_id: train.id });
  return e.setTask(task.id, { base_sha: await laneBase(e, project, now) });
}

/** The worktree was made from a train that was called off: what others had put on it does not come along. */
async function shed(e: FlowEngine, project: Project, task: Task, train: Train, dir: string): Promise<void> {
  const o = e.git(project); const { cwd } = project;
  const head = (await revParse(dir, 'HEAD', o))!;
  const main = (await resolveBaseRef(cwd, train.base_branch, o)).sha;
  const from = await mergeBase(cwd, head, `refs/heads/${train.branch_name}`, o);
  const base = from && await mergeBase(cwd, from, main, o);
  if (!from || !base || base === from) return;
  const change = await changeBetween(cwd, { without: from, head, after: head, main }, o);
  const made = await rebuild(e, project, task, change, base);
  if (!made) {
    e.note(task.session_id, `lane ${task.lane_key ?? 'A'} 建在已取消的「${train.name}」的改动上，分不开，上车时会一起带上。`, 'warn');
    return;
  }
  const branch = await freeBranch(e, project, task);
  await execGitOrThrow(dir, ['-c', 'core.hooksPath=/dev/null', 'switch', '--no-track', '-c', branch, made.head], o);
  for (const x of e.laneItems(task)) if (x.commit_sha) e.setItem(x.id, { commit_sha: made.renamed[x.commit_sha] ?? made.head });
  e.setTask(task.id, { branch_name: branch });
}

// ---- Shared steps ----

/** Whether someone was faster on the website. Without an answer nothing is changed. */
async function stillOpen(e: FlowEngine, project: Project, train: Train): Promise<'none' | 'open' | 'closed'> {
  const pr = e.trainPullRequest(train);
  if (!pr?.remote_number) return 'none';
  let state: string;
  try {
    const access = await e.access(project, true);
    if (access.state !== 'github') throw new Error(access.reason ?? '连不上 GitHub');
    state = (await viewPullRequest(project.cwd, pr.remote_number, e.gh(project))).state;
  } catch (err) { throw new ManualError(`读不到班车 PR #${pr.remote_number} 的状态，什么都没有改，请稍后再试：${errorText(err).slice(0, 300)}`); }
  if (state === 'merged') {
    e.later(0, () => refreshPullRequest(e, project, e.setPullRequest(pr.id, { state: 'open' })).catch(() => {}));
    throw new ManualError(`班车 PR #${pr.remote_number} 已经在 GitHub 上合并了，不能再移出或取消`);
  }
  return state === 'closed' ? 'closed' : 'open';
}

/** Results still to come are about a load that is no longer the same. */
function interrupt(e: FlowEngine, train: Train, but: string): void {
  for (const x of e.store.listRuns({ trainId: train.id })) {
    if (x.kind === 'block' && !x.task_id && x.id !== but && (x.status === 'running' || x.status === 'waiting')) e.setRun(x.id, { status: 'interrupted' });
  }
}

const begin = (e: FlowEngine, train: Train, title: string, external_id: string | null) =>
  e.createRun({ project_id: train.project_id, train_id: train.id, kind: 'block', title, status: 'running', external_id });

function giveBack(e: FlowEngine, train: Train, run: string | null, err: unknown): void {
  if (run) e.setRun(run, { status: 'failed', summary: errorText(err).slice(0, 500) });
  setOperation(e, train, null);
}

/** The train as it is now, or the reason nothing can be done to it. */
function changeable(e: FlowEngine, trainId: string, resume: boolean): Train {
  const train = e.db.getTrain(trainId);
  if (!train) throw new ManualError('班车不存在');
  const fixed = whyFixed(e, train);
  if (fixed) throw new ManualError(fixed);
  if (!resume && operation(e, train)) throw new ManualError('上一次移出或取消还没有做完，正在继续，请稍后再试');
  return train;
}

/** Only what git and GitHub themselves say goes back; a lost connection is tried again. */
const locked = <T>(e: FlowEngine, trainId: string, fn: () => Promise<T>): Promise<T> => {
  const train = e.db.getTrain(trainId);
  if (!train) throw new ManualError('班车不存在');
  return e.serial(`${train.project_id}:train`, async () => {
    try { return await fn(); } catch (err) {
      const op = operation(e, train);
      if (op && !e.stopped) {
        if (err instanceof ManualError) giveBack(e, train, op.run, err);
        else e.later(RESUME_MS, () => resume(e, train));
      }
      void e.kickTrain(trainId);
      throw err;
    }
  });
};

// ---- Taking one lane off ----

export async function ejectLane(e: FlowEngine, trainId: string, taskId: string): Promise<EjectResult> {
  await locked(e, trainId, () => eject(e, trainId, taskId));
  const train = e.db.getTrain(trainId)!;
  const project = e.project(train.project_id);
  // Trouble with the copy on GitHub is written on the pull request; the train cannot merge there before it is in step.
  if (e.trainPullRequest(train)) await recordTrainPullRequest(e, project, train).then((pr) => syncPullRequest(e, project, pr, { draft: true })).catch(() => null);
  void e.kickTrain(trainId);
  return { train: e.db.getTrain(trainId)!, task: e.db.getTask(taskId)! };
}

async function eject(e: FlowEngine, trainId: string, taskId: string, known: Extract<Operation, { kind: 'eject' }> | null = null): Promise<void> {
  const train = changeable(e, trainId, Boolean(known));
  const project = e.project(train.project_id);
  const o = e.git(project); const { cwd } = project;
  const ref = `refs/heads/${train.branch_name}`;
  const task = e.db.getTask(taskId);
  let op = known;
  const at = known ? await revParse(cwd, ref, o) : null;
  if (!op || !at || !await isAncestor(cwd, op.to, at, o)) {
    if (!task || task.train_id !== train.id || task.status !== 'boarded') throw new ManualError('这条 lane 不在这趟车上');
    if (await stillOpen(e, project, train) === 'closed') throw new ManualError('班车 PR 在 GitHub 上已经关闭了，不能移出');
    op = await e.serial(`${project.id}:refs`, async () => {
      await e.fetch(project);
      const local = await revParse(cwd, ref, o);
      if (!local) throw new ManualError(`班车分支 ${train.branch_name} 不见了`);
      // Commits someone pushed to the train's pull request come first.
      const pushed = await revParse(cwd, `refs/remotes/origin/${train.branch_name}`, o);
      const head = pushed && await isAncestor(cwd, local, pushed, o) ? pushed : local;
      const main = (await resolveBaseRef(cwd, train.base_branch, o)).sha;
      const change = await laneChange(e, project, task, main);
      const rest = await transplant(cwd, change.after, change.before, head, o);
      if (rest.conflicts) throw new ManualError('这条 lane 和车上其他改动缠在一起，没法单独移出，班车没有变。', rest.conflicts);
      const to = await commitTree(cwd, rest.tree, [head], `移出 lane ${task.lane_key ?? 'A'}：${task.title}\n\n${reverted(change.own)}`.trim(), o);
      const base = await mergeBase(cwd, head, main, o) ?? main;
      const made = await rebuild(e, project, task, change, base);
      const lane: Carried = { ...(made ?? { head: await squash(e, project, task, change, await treeOf(cwd, head, o), to), renamed: {} }),
        base: made ? base : to, tied: !made, branch: await freeBranch(e, project, task) };
      const run = known?.run ?? begin(e, train, `移出 lane ${task.lane_key ?? 'A'}`, EJECTED).id;
      const next: Operation = { kind: 'eject', run, task: task.id, to, lane };
      setOperation(e, train, next);
      if (e.stopped) return next;
      const moved = await moveBranch(cwd, train.branch_name, to, local, o);
      if (!moved.moved) throw new ManualError(moved.raced ? '班车分支刚刚变了，请再试一次' : `班车分支被检出且有未提交的改动：${moved.files.join('、') || moved.detail}`);
      return next;
    });
  }
  if (e.stopped) return;
  await keepBranch(e, project, op.lane.branch, op.lane.head);
  if (e.stopped) return;
  const now = e.db.getTask(taskId);
  const about = now ? numbers(e, [now]) || aboutLane(e.db, now.id) : null;
  if (now?.status === 'boarded' && now.train_id === train.id) {
    returnLane(e, now, op.lane, { train: null, note: `已从「${train.name}」移出，改动还在。点「重试」会重新检查并上车。` });
  }
  e.setRun(op.run, { status: 'passed', summary: `移出了 ${about ?? op.task}。班车要重新检查，并重新等你确认` });
  interrupt(e, train, op.run);
  e.setTrain(train.id, { due_at: null });
  e.reopenTrain(e.db.getTrain(train.id)!);
  setOperation(e, train, null);
}

// ---- Calling the whole train off ----

export async function cancelTrain(e: FlowEngine, trainId: string): Promise<Train> {
  await locked(e, trainId, () => cancel(e, trainId));
  const train = e.db.getTrain(trainId)!;
  const pr = e.trainPullRequest(train);
  // It may just have been opened at GitHub by the walk that was under way.
  if (pr && !pr.remote_number) {
    void e.kickTrain(trainId).then(async () => {
      const late = e.store.getPullRequest(pr.id)?.remote_number;
      if (late && !e.stopped) await closePullRequest(e.project(train.project_id).cwd, late, e.gh(e.project(train.project_id)));
    }).catch((err: unknown) => e.setPullRequest(pr.id, { sync_error: `没能关闭 GitHub 上的 PR：${errorText(err)}`.slice(0, 500) }));
  }
  return train;
}

async function cancel(e: FlowEngine, trainId: string, known: Extract<Operation, { kind: 'cancel' }> | null = null): Promise<void> {
  const train = changeable(e, trainId, Boolean(known));
  const project = e.project(train.project_id);
  const o = e.git(project); const { cwd } = project;
  let remote: Awaited<ReturnType<typeof stillOpen>>;
  try { remote = await stillOpen(e, project, train); } catch (err) {
    // Half done, GitHub may have closed it already: ask again later instead of taking it back.
    if (known && err instanceof ManualError && e.trainPullRequest(train)?.state === 'closed') throw new Error(err.message);
    throw err;
  }
  const op = known ?? await e.serial(`${project.id}:refs`, async (): Promise<Extract<Operation, { kind: 'cancel' }>> => {
    await e.fetch(project);
    const main = (await resolveBaseRef(cwd, train.base_branch, o)).sha;
    const lanes: Record<string, Carried> = {};
    for (const task of lanesAboard(e, train)) lanes[task.id] = await carryOver(e, project, task, main);
    const next = { kind: 'cancel' as const, run: begin(e, train, '取消班车', null).id, lanes };
    setOperation(e, train, next);
    return next;
  });
  if (e.stopped) return;
  const pr = e.trainPullRequest(train);
  if (pr) {
    // Said here first, or the regular look at GitHub would take the closing for someone else's.
    e.setPullRequest(pr.id, { state: 'closed' });
    if (remote === 'open') await closeRemote(e, project, pr.id, pr.remote_number!);
  }
  if (e.stopped) return;
  for (const [id, lane] of Object.entries(op.lanes)) {
    await keepBranch(e, project, lane.branch, lane.head);
    const task = e.db.getTask(id);
    if (task?.status === 'boarded' && task.train_id === train.id) {
      returnLane(e, task, lane, { train: train.id, note: `「${train.name}」取消了，改动还在。点「重试」会重新检查并上新的班车。` });
    }
  }
  const off = numbers(e, Object.keys(op.lanes).flatMap((id) => e.db.getTask(id) ?? []));
  e.setRun(op.run, { status: 'passed', summary: `${off ? `${off} 可以重新上车。` : ''}分支 ${train.branch_name} 还留着${pr?.remote_number ? `，GitHub 上的 PR #${pr.remote_number} 已关闭` : ''}` });
  interrupt(e, train, op.run);
  e.settleCards({ trainId: train.id });
  e.setTrain(train.id, { status: 'aborted', due_at: null });
  setOperation(e, train, null);
}

async function carryOver(e: FlowEngine, project: Project, task: Task, main: string): Promise<Carried> {
  const o = e.git(project); const { cwd } = project;
  const branch = await freeBranch(e, project, task);
  try {
    const change = await laneChange(e, project, task, main);
    const base = await mergeBase(cwd, change.after, main, o) ?? main;
    const made = await rebuild(e, project, task, change, base);
    if (made) return { ...made, base, branch, tied: false };
  } catch (err) { if (!(err instanceof ManualError)) throw err; }
  // As it came aboard, with what it was built on.
  const head = await revParse(cwd, `${task.candidate_sha}^2`, o) ?? await revParse(cwd, task.candidate_sha ?? '', o);
  if (!head) throw new ManualError(`找不到 lane ${task.lane_key ?? 'A'} 的提交`);
  return { head, renamed: {}, base: await mergeBase(cwd, head, main, o) ?? main, branch, tied: true };
}

async function closeRemote(e: FlowEngine, project: Project, prId: string, number: number): Promise<void> {
  try { await closePullRequest(project.cwd, number, e.gh(project)); } catch (err) {
    const state = (await viewPullRequest(project.cwd, number, e.gh(project)).catch(() => null))?.state;
    if (state === 'closed') return;
    const pr = e.setPullRequest(prId, { state: 'open' });
    if (state === 'merged') e.later(0, () => refreshPullRequest(e, project, pr).catch(() => {}));
    throw new ManualError(state === 'merged' ? `班车 PR #${number} 已经在 GitHub 上合并了，不能再取消` : `没能关闭 GitHub 上的 PR #${number}，班车没有取消：${errorText(err).slice(0, 300)}`);
  }
}

// ---- Taking back what has merged ----

/** Why nothing of it can be taken back; null when it can. */
function whyKept(e: FlowEngine, train: Train): string | null {
  if (!train.merged_sha) return '这趟班车还没有合进主干，可以直接移出或取消';
  if (!e.trainMerges(train)) return '这趟班车由项目自己的脚本合并，Saidone 分不出要撤回哪些提交';
  return null;
}

/** What takes this lane back, unless the user has dropped it since. */
function revertOf(e: FlowEngine, task: Task): { task: Task; item: Item } | null {
  for (const x of e.db.listTasks({ projectId: task.project_id })) {
    const item = x.context?.revert?.task_ids.includes(task.id) ? e.laneItems(x)[0] : undefined;
    if (item) return { task: x, item };
  }
  return null;
}

/** The main branch just before this train came in. null when the train was simply put on top of it. */
async function mainBefore(e: FlowEngine, train: Train): Promise<string | null> {
  const project = e.project(train.project_id);
  const o = e.git(project);
  const before = await revParse(project.cwd, `${train.merged_sha}^1`, o);
  for (const x of before ? e.aboard(train) : []) if (x.candidate_sha && await isAncestor(project.cwd, x.candidate_sha, before!, o)) return null;
  return before;
}

/** One lane that undoes the whole train, or one of its lanes, on top of the newest main branch. It is checked, boards and waits for "go" like any other. */
export async function revertTrain(e: FlowEngine, trainId: string, taskId?: string): Promise<RevertResult> {
  const { project_id } = e.db.getTrain(trainId)!;
  const project = e.project(project_id);
  // One at a time: the second click finds what the first one has made.
  return e.serial(`${project_id}:revert`, async () => {
    const train = e.db.getTrain(trainId)!;
    const kept = whyKept(e, train);
    if (kept) throw new ManualError(kept);
    const wanted = lanesAboard(e, train).filter((x) => !taskId || x.id === taskId);
    if (!wanted.length) throw new ManualError('这条 lane 不在这趟车上');
    const lanes = wanted.filter((x) => !revertOf(e, x));
    if (!lanes.length) return { ...revertOf(e, wanted[0])!, existing: true };
    if (lanes.some((x) => x.context?.revert)) throw new ManualError('里面有一次撤回，不能再撤回它；要恢复原来的改动，请重新开始原需求');

    const o = e.git(project); const { cwd } = project;
    await e.fetch(project);
    const main = (await resolveBaseRef(cwd, train.base_branch, o)).sha;
    const before = await mainBefore(e, train);
    const changes = await Promise.all(lanes.map(async (task) => {
      const change = await laneChange(e, project, task, before);
      return { change, depth: Number((await execGitOrThrow(cwd, ['rev-list', '--count', change.after], o)).trim()) };
    }));
    // The last one aboard may build on those before it, so it goes first.
    let tree = main;
    for (const { change } of changes.sort((a, b) => b.depth - a.depth)) {
      const next = await transplant(cwd, change.after, change.before, tree, o);
      if (next.conflicts) throw new ManualError(`后来的改动和要撤回的缠在一起，没法自动撤回，什么都没有改。`, next.conflicts);
      tree = next.tree;
    }
    if (await treeOf(cwd, tree, o) === await treeOf(cwd, main, o)) throw new ManualError(`${train.base_branch} 上已经没有这些改动了`);

    const whole = !taskId && lanes.length === wanted.length;
    const title = whole ? `撤回「${train.name}」` : `撤回「${train.name}」里的 ${lanes.flatMap((x) => e.laneItems(x)).map((x) => `#${x.number} ${x.title}`).join('、') || lanes[0].title}`;
    const undone = changes.flatMap((x) => x.change.own);
    // Squashed on GitHub, the main branch only knows the one commit.
    const squashed = whole && !await revParse(cwd, `${train.merged_sha}^2`, o) && !undone.some((x) => x.sha === train.merged_sha);
    const head = await commitTree(cwd, tree, [main], `${title.slice(0, 200)}\n\n${reverted([...undone, ...(squashed ? [{ sha: train.merged_sha!, subject: '' }] : [])])}`, o);
    const chats = new Set(lanes.map((x) => e.chatOf(x)?.id));
    const chat = chats.size === 1 ? e.chatOf(lanes[0]) : null;
    if (e.stopped) throw new ManualError('Saidone 正在重启，请稍后再试');
    // All of it or nothing. The worktree comes later, from what is written here.
    const made = e.store.atomic(() => {
      const accept = ['主干上不再有这些改动，其他改动不受影响', '撤回代码后要重新发布才会影响线上'];
      const item = e.store.createItem({ project_id, title: title.slice(0, 200), accept, session_id: chat?.id ?? null, status: 'doing' });
      e.store.updateItem(item.id, { verify: `由 Saidone 生成反向改动，撤回 ${undone.length} 个提交` });
      const task = e.db.createTask({ project_id, title: title.slice(0, 200), description: '', acceptance: accept, exec_mode: 'worktree', runner_mode: lanes[0].runner_mode, status: 'verifying',
        context: { cwd, remoteHostId: project.remote_host_id ?? null, agent: chat?.agent_cli ?? 'claude', ...(chat ? { sourceSessionId: chat.id } : {}),
          revert: { train_id: train.id, task_ids: lanes.map((x) => x.id), head }, returned: { head } } });
      // The way it came in is the way it goes out.
      e.store.pinPipeline('tasks', task.id, e.pipelineOf(lanes[0]));
      e.store.setLane(task.id, { batch_id: task.id, lane_key: '撤回', block_index: e.blocksOf(e.db.getTask(task.id)!).findIndex((x) => x.kind === 'check') });
      e.db.updateTask(task.id, { session_id: chat?.id ?? null, branch_name: `relay-${task.id}`, base_sha: main, candidate_sha: head });
      e.store.updateItem(item.id, { task_id: task.id, commit_sha: head });
      // Without an end: the train itself was over long before.
      const run = e.store.createRun({ project_id, train_id: train.id, kind: 'block', status: 'passed', title: whole ? '撤回整趟' : `撤回 ${lanes.map((x) => `lane ${x.lane_key ?? 'A'}`).join('、')}`,
        summary: `生成了撤回需求 #${item.number}，检查、上车并经你确认后才会合进 ${train.base_branch}` });
      return { task: e.db.getTask(task.id)!, item: e.store.getItem(item.id)!, run };
    });
    e.ctx.sse.broadcast({ type: 'item', data: made.item });
    e.ctx.sse.broadcast({ type: 'task', data: made.task });
    e.ctx.sse.broadcast({ type: 'run', data: made.run });
    void e.kickLane(made.task.id);
    return { task: made.task, item: made.item, existing: false };
  });
}

/** The train brings reverts into the main branch: what they undo is no longer done. May run twice. */
export function landReverts(e: FlowEngine, train: Train): void {
  for (const task of e.aboard(train)) {
    const { revert } = task.context ?? {};
    if (!revert) continue;
    const number = e.laneItems(task)[0]?.number;
    const gone = revert.task_ids.flatMap((id) => e.store.listItems({ taskId: id })).filter((x) => x.status === 'done' || x.status === 'ready');
    for (const x of gone) {
      e.setItem(x.id, { status: 'cancelled', closed_at: x.closed_at ?? Date.now(), note: `已撤回${number ? `（#${number}）` : ''}，恢复后可以重新开始；线上要重新发布才会变` });
    }
    if (gone.length) {
      e.createRun({ project_id: train.project_id, train_id: revert.train_id, kind: 'block', status: 'passed', title: '撤回已合进主干',
        summary: `${gone.map((x) => `#${x.number} ${x.title}`).join('、')} 已撤回，随「${train.name}」合进 ${train.base_branch}。重新发布后线上才会变` });
    }
  }
}

// ---- After a restart ----

async function resume(e: FlowEngine, train: Train): Promise<void> {
  const op = operation(e, train);
  if (!op) return;
  await locked(e, train.id, async () => {
    const now = operation(e, train);
    if (now?.kind === 'eject') await eject(e, train.id, now.task, now);
    else if (now) await cancel(e, train.id, now);
  }).then(() => e.kickTrain(train.id), () => {});
}

/** Finish what was under way when Relay last stopped. */
export function resumeManual(e: FlowEngine): void {
  for (const train of e.db.listTrains()) if (heldTrain(e, train)) void resume(e, train);
}
