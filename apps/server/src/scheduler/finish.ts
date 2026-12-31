// Everything after the blocks: letting a train go, noticing merges made on
// GitHub, sending CI trouble back to the chat, and tidying up.

import { MAX_PR_FIX_ATTEMPTS, buildFixPrompt, type Departure, type Project, type PullRequest, type Task, type Train } from '@relay/shared';
import { execGit, isAncestor, isContentMerged, listLabelled, removeDetachedWorktree, syncPrSignals, viewPullRequest, type PrSignalsResult } from '../git/index.js';
import { cleanLane, cleanRemoteBranch, landLane, landTrain, recordLanePullRequest, recordTrainPullRequest, syncPullRequest, trainLabels } from './blocks/publish.js';
import { nextAttempt, releaseCommand, releaseRuns } from './blocks/release.js';
import { enabled, errorText, type FlowEngine } from './engine.js';
import { mainBranch } from './blocks/prepare.js';
import { expressProblems } from './blocks/express.js';
import { checksOf } from './record.js';

/** The last block is behind it. */
export async function finishTrain(e: FlowEngine, project: Project, train: Train): Promise<void> {
  const released = releaseRuns(e, train).some((x) => x.status === 'passed');
  const lanes = e.aboard(train);
  if (e.trainMerges(train)) {
    for (const task of lanes) {
      const now = e.setTask(task.id, { status: 'done' });
      for (const x of e.laneItems(now)) if (x.status !== 'blocked') e.setItem(x.id, { status: 'done', note: released ? '已发布' : `已合进 ${train.base_branch}` });
    }
  } else {
    // The project's script does the merging; ask GitHub what it really took.
    for (const task of lanes) {
      const pr = e.lanePullRequest(task);
      const now = pr?.state === 'open' ? await refreshPullRequest(e, project, pr).catch(() => pr) : pr;
      if (now?.state === 'merged' || now?.state === 'closed') continue;
      e.setTask(task.id, { train_id: null });
      for (const x of e.laneItems(task)) e.setItem(x.id, { train_id: null, note: '发布命令跑完了，但这条 PR 还没有合并' });
    }
  }
  const done = e.setTrain(train.id, { status: 'merged', ...(released ? { released_at: Date.now() } : {}) });
  for (const session of new Set(lanes.map((x) => x.session_id))) e.note(session, `「${train.name}」${e.trainMerges(train) ? '已合进主干' : '发布命令已跑完'}${released && e.trainMerges(train) ? '，发布命令成功结束' : ''}。`);

  const o = e.git(project);
  for (const name of [`rel-${train.id}`, `chk-${train.id}`]) await removeDetachedWorktree(project.cwd, name, o);
  if (!e.trainMerges(train) || !done.merged_sha) return;
  // Deleting the branch before GitHub has noticed the merge would close the pull request.
  const tidy = async (pr: PullRequest | null) => {
    if (pr?.remote_number && (await viewPullRequest(project.cwd, pr.remote_number, e.gh(project)).catch(() => null))?.state === 'merged') await cleanRemoteBranch(e, project, pr);
  };
  for (const task of lanes) {
    await cleanLane(e, project, e.db.getTask(task.id)!, done.merged_sha);
    await tidy(e.lanePullRequest(task));
  }
  await tidy(e.trainPullRequest(done));
  const branch = `refs/heads/${train.branch_name}`;
  if (await isAncestor(project.cwd, branch, done.merged_sha, o)) await execGit(project.cwd, ['branch', '-D', train.branch_name], o);
}

// ---- Leaving ----

export async function departure(e: FlowEngine, train: Train): Promise<Departure> {
  const project = e.project(train.project_id);
  const lanes = e.aboard(train);
  const merges = e.trainMerges(train);
  const access = await e.access(project);
  const problems: string[] = [];
  if (e.trainOver(train)) problems.push('这趟班车已经结束');
  else if (!e.trainBlocks(train).length) problems.push('这条流水线没有发车步骤');
  if (!lanes.length) problems.push('还没有 lane 上车');
  if (access.state === 'unavailable') problems.push(`现在不能用 GitHub：${access.reason}`);
  let others: Departure['others'] = [];
  const labels = merges || !lanes.length ? [] : trainLabels(enabled(e.pipelineOf(lanes[0]).lane));
  if (labels.length && access.state === 'github') {
    const ours = new Set(lanes.map((x) => e.lanePullRequest(x)?.remote_number));
    try { others = (await listLabelled(project.cwd, labels, e.gh(project))).filter((x) => !ours.has(x.number)); }
    catch (err) { problems.push(`读不到带「${labels.join('、')}」标签的其他 PR：${errorText(err).slice(0, 200)}`); }
  }
  const prs = [e.trainPullRequest(train), ...lanes.map((x) => e.lanePullRequest(x))].filter((x): x is PullRequest => Boolean(x));
  return {
    train, items: lanes.flatMap((x) => e.laneItems(x)), pull_requests: prs, others, checks: checksOf(e, train, lanes),
    release_command: releaseCommand(e, project, train), target_branch: train.base_branch, github: access.state !== 'local', problems,
    ...(train.express && !train.merged_sha ? { asks_because: expressProblems(e, project, train) } : {}),
    later: e.pendingLanes(train).map((x) => ({ task_id: x.id, title: x.title })),
  };
}

export class DepartError extends Error {
  constructor(public readonly problems: string[]) { super(problems.join('；')); }
}

/** Whoever is not aboard by now takes the next one. */
export function leaveBehind(e: FlowEngine, train: Train): void {
  for (const task of e.pendingLanes(train)) {
    e.setTask(task.id, { train_id: null });
    for (const x of e.laneItems(task)) e.setItem(x.id, { train_id: null });
  }
}

/** The one click a train waits for; also the answer to every card a train raises. */
export async function depart(e: FlowEngine, trainId: string, answer?: 'done' | 'again'): Promise<Train> {
  const train = e.db.getTrain(trainId);
  if (!train) throw new DepartError(['班车不存在']);
  const at = train.block_index == null ? undefined : e.trainBlocks(train)[train.block_index];
  const last = releaseRuns(e, train).at(-1);
  if (at?.kind === 'release' && last?.external_id) {
    if (last.status !== 'failed') throw new DepartError(['发布正在进行']);
    if (!answer) throw new DepartError(['上次发布没有成功，请选择「已经发布了」或「重新发布」']);
    if (answer === 'done') e.setRun(last.id, { status: 'passed', summary: '你确认已经发布了' });
    else nextAttempt(e, train);
    void e.kickTrain(train.id, true);
    return e.db.getTrain(train.id)!;
  }
  if (answer) throw new DepartError(['这趟班车没有等你确认的发布']);
  const { problems } = await departure(e, train);
  if (problems.length) throw new DepartError(problems);

  leaveBehind(e, train);
  if (train.due_at) e.setTrain(train.id, { due_at: null });
  if (!train.merged_sha) e.setTrain(train.id, { status: 'verifying' });
  const runs = e.store.listRuns({ trainId: train.id }).filter((x) => x.block === 'confirm');
  const open = runs.find((x) => x.status === 'waiting');
  if (open) e.setRun(open.id, { status: 'passed', summary: '你确认了发车' });
  else if (!runs.some((x) => x.status === 'passed') && e.trainBlocks(train).some((x) => x.kind === 'confirm')) {
    const run = e.createRun({ project_id: train.project_id, train_id: train.id, kind: 'block', block: 'confirm', title: '确认', status: 'waiting' });
    e.setRun(run.id, { status: 'passed', summary: '你确认了发车' });
  }
  void e.kickTrain(train.id, true);
  return e.db.getTrain(train.id)!;
}

// ---- GitHub, after the fact ----

/** Only asks while there is something open, so an idle Relay makes no requests. */
export async function pollPullRequests(e: FlowEngine): Promise<void> {
  const open = e.store.listPullRequests().filter((x) => x.state === 'open' && x.remote_number);
  for (const pr of open) {
    if (e.stopped) return;
    const project = e.db.getProject(pr.project_id);
    if (project) await refreshPullRequest(e, project, pr).catch(() => {});
  }
}

/**
 * Lanes that were left for the user to merge. Nobody tells Relay when that happens, so git is asked whether their
 * commits have reached the main branch. The worktree stays: the user may still have it open.
 * `seen` remembers the branches as they were, so that a quiet repository costs one command.
 */
export async function noticeMerged(e: FlowEngine, seen: Map<string, string>): Promise<void> {
  const waiting = e.db.listTasks().filter((x) => {
    if (x.status !== 'pr_ready' || x.train_id || !(x.branch_name || x.candidate_sha)) return false;
    return !e.lanePullRequest(x)?.remote_number;   // GitHub knows about those
  });
  for (const id of new Set(waiting.map((x) => x.project_id))) {
    if (e.stopped) return;
    const project = e.db.getProject(id);
    if (project) await noticeIn(e, project, waiting.filter((x) => x.project_id === id), seen).catch(() => {});
  }
}

async function noticeIn(e: FlowEngine, project: Project, lanes: Task[], seen: Map<string, string>): Promise<void> {
  const o = e.git(project); const { cwd } = project;
  const main = project.pr_target_branch === 'main' ? await mainBranch(e, project) : project.pr_target_branch;
  const listed = await execGit(cwd, ['for-each-ref', '--format=%(refname) %(objectname)', ...new Set([main, ...lanes.map((x) => e.lanePullRequest(x)?.base_branch ?? main)]
    .flatMap((x) => [`refs/heads/${x}`, `refs/remotes/origin/${x}`])), ...lanes.flatMap((x) => (x.branch_name ? [`refs/heads/${x.branch_name}`] : []))], o);
  if (listed.exitCode !== 0) return;
  const now = `${lanes.map((x) => x.id).join()}\n${listed.stdout}`;
  if (seen.get(project.id) === now) return;
  const refs = new Map(listed.stdout.split('\n').filter(Boolean).map((x) => x.split(' ') as [string, string]));
  for (const task of lanes) {
    const base = e.lanePullRequest(task)?.base_branch ?? main;
    const branch = task.branch_name ? refs.get(`refs/heads/${task.branch_name}`) : undefined;
    const head = branch ?? task.candidate_sha;
    // Without a commit of its own a lane would count as merged from the start.
    if (!head || !task.base_sha || head === task.base_sha || await isAncestor(cwd, head, task.base_sha, o)) continue;
    for (const ref of [`refs/heads/${base}`, `refs/remotes/origin/${base}`]) {
      const at = refs.get(ref);
      if (!at) continue;
      const whole = await isAncestor(cwd, head, at, o);
      // A squash merge leaves no common commit, only the same content.
      if (!whole && !(branch && await isContentMerged(cwd, task.branch_name!, at, o))) continue;
      const merge = whole ? (await execGit(cwd, ['rev-list', '--ancestry-path', '--merges', '--reverse', `${head}..${at}`], o)).stdout.split('\n')[0].trim() || head : null;
      const time = merge ? Number((await execGit(cwd, ['show', '-s', '--format=%ct', merge], o)).stdout.trim()) * 1000 : 0;
      if (e.stopped || e.db.getTask(task.id)?.status !== 'pr_ready') return;
      landedByHand(e, task, base, merge, time > task.created_at && time < Date.now() ? time : Date.now());
      break;
    }
  }
  seen.set(project.id, now);
}

function landedByHand(e: FlowEngine, task: Task, base: string, merge: string | null, at: number): void {
  const pr = e.lanePullRequest(task);
  if (pr?.state === 'open') e.setPullRequest(pr.id, { state: 'merged', merge_sha: merge, merged_at: at, sync_error: null });
  const now = e.setTask(task.id, { status: 'done', ...(merge ? { candidate_sha: merge } : {}) });
  for (const x of e.laneItems(now)) if (x.status !== 'blocked') e.setItem(x.id, { status: 'done', closed_at: at, note: `已合进 ${base}（不是 Relay 合的）` });
  e.note(now.session_id, `lane ${now.lane_key ?? 'A'} 的提交已经在 ${base} 里了，记为完成。工作树还留着。`);
}

export async function refreshPullRequest(e: FlowEngine, project: Project, pr: PullRequest): Promise<PullRequest> {
  if (!pr.remote_number || pr.state !== 'open') return pr;
  const remote = await viewPullRequest(project.cwd, pr.remote_number, e.gh(project));
  const task = pr.task_id ? e.db.getTask(pr.task_id) : null;
  const train = pr.kind === 'train' && pr.train_id ? e.db.getTrain(pr.train_id) : null;
  if (e.stopped || e.store.getPullRequest(pr.id)?.state !== 'open') return e.store.getPullRequest(pr.id) ?? pr;

  if (remote.state === 'open') {
    if (train && train.ci_status !== remote.ci) e.setTrain(train.id, { ci_status: remote.ci });
    if (task?.status === 'pr_ready' && remote.ci === 'fail') for (const x of e.laneItems(task)) e.setItem(x.id, { note: `CI 没通过：${remote.failedChecks.join('、')}`.slice(0, 300) });
    return e.store.getPullRequest(pr.id)!;
  }
  if (remote.state === 'closed') {
    const now = e.setPullRequest(pr.id, { state: 'closed' });
    const note = `PR #${remote.number} 在 GitHub 上被关闭了`;
    if (train) {
      e.settleCards({ trainId: train.id });
      const lanes = e.aboard(train);
      e.setTrain(train.id, { status: 'aborted' });
      for (const x of lanes) giveUp(e, x, note);
    } else if (task?.status === 'pr_ready') giveUp(e, task, note);
    return now;
  }
  if (train) {
    await e.fetch(project);
    const landed = await landTrain(e, project, train, remote.mergeSha ?? remote.headSha ?? '');
    // Merged by hand counts as "go" unless there is still something to publish.
    if (!e.confirmed(landed) && !releaseCommand(e, project, landed)) await depart(e, train.id).catch(() => e.kickTrain(train.id, true));
    else void e.kickTrain(train.id, true);
  } else if (task && !e.boards(task)) await landLane(e, project, task, remote.mergeSha);
  else {
    e.setPullRequest(pr.id, { state: 'merged', merge_sha: remote.mergeSha, merged_at: Date.now() });
    if (task) void e.kickLane(task.id);
  }
  return e.store.getPullRequest(pr.id)!;
}

function giveUp(e: FlowEngine, task: Task, note: string): void {
  e.setTask(task.id, { status: 'done' });
  for (const x of e.laneItems(task)) e.setItem(x.id, { status: 'cancelled', note });
}

/** Try the copy on GitHub again: push what is owed, refresh the text, read the state. */
export async function resyncPullRequest(e: FlowEngine, pr: PullRequest): Promise<PullRequest> {
  const project = e.project(pr.project_id);
  await e.access(project, true);
  const task = pr.task_id ? e.db.getTask(pr.task_id) : null;
  const train = pr.kind === 'train' && pr.train_id ? e.db.getTrain(pr.train_id) : null;
  if (pr.state === 'open') {
    if (task?.worktree_path) pr = await recordLanePullRequest(e, project, task);
    else if (train) pr = await recordTrainPullRequest(e, project, train);
  }
  if (pr.state !== 'open') return pr;
  await syncPullRequest(e, project, pr, { draft: pr.kind === 'train', labels: task ? trainLabels(e.blocksOf(task)) : [] });
  const now = e.store.getPullRequest(pr.id)!;
  return now.remote_number ? refreshPullRequest(e, project, now) : now;
}

// ---- CI failures and review comments ----

function signalText(signals: PrSignalsResult): string {
  return [
    ...signals.failedChecks.slice(0, 10).map((c) => `- CI ${c.name}：${c.conclusion ?? '失败'}${c.detailsUrl ? `（${c.detailsUrl}）` : ''}`),
    ...signals.trustedComments.slice(0, 10).map((c) => `- @${c.author}：${c.body.length > 400 ? `${c.body.slice(0, 397)}...` : c.body}`),
  ].join('\n');
}

/**
 * Hand CI failures and trusted comments to the chat the work came from. For a
 * train that is a small lane of its own; a separate pull request is reopened in
 * its own worktree. null when no chat is left to ask.
 */
export function sendSignals(e: FlowEngine, on: { train?: Train; task?: Task }, signals: PrSignalsResult): Task | null {
  const list = signalText(signals);
  if (on.train) {
    return e.fixTrain(on.train, `修复「${on.train.name}」PR 上的问题`, `PR 上的 CI 失败和评审意见，逐条处理：\n${list}`);
  }
  const task = on.task!;
  if (!e.chatOf(task) || !task.worktree_path || task.status !== 'pr_ready') return null;
  for (const x of e.laneItems(task)) e.setItem(x.id, { status: 'doing', note: '正在处理 PR 上的问题' });
  e.sendBack(task, buildFixPrompt(e.brief(task), `的 PR 上有 CI 失败或评审意见，逐条处理：\n${list}`));
  void e.kickLane(task.id);
  return e.db.getTask(task.id);
}

export async function fixLanePullRequest(e: FlowEngine, pr: PullRequest): Promise<{ triggered: boolean; reason?: string; task?: Task }> {
  const project = e.project(pr.project_id);
  const task = pr.task_id ? e.db.getTask(pr.task_id) : null;
  if (!task) return { triggered: false, reason: 'no_lane' };
  const signals = await syncPrSignals({ projectCwd: project.cwd, headBranch: pr.head_branch, trustedReviewers: project.config.trustedPrReviewers ?? [], ...e.gh(project) });
  if (!signals.failedChecks.length && !signals.trustedComments.length) return { triggered: false, reason: 'no_actionable_signals' };
  if (task.retry_count >= MAX_PR_FIX_ATTEMPTS + 1) return { triggered: false, reason: 'pr_fix_attempts_exceeded' };
  const sent = sendSignals(e, { task }, signals);
  return sent ? { triggered: true, task: sent } : { triggered: false, reason: 'no_chat' };
}
