// Pull requests: always a local record, and a copy on GitHub when there is one.
// Trouble with the copy is written down and never holds the lane up.

import type { GateReport, PipelineBlock, Project, PullRequest, Task, Train } from '@relay/shared';
import {
  deleteRemoteBranch, execGit, isAncestor, isContentMerged, laneCommits, publicText, pullRequestBody, pushBranch, revParse, safeCleanWorktree,
  upsertPullRequest, type RemotePullRequest,
} from '../../git/index.js';
import { errorText, type FlowEngine } from '../engine.js';
import { landReverts } from '../train-manual.js';
import { laneBase, mainBranch } from './prepare.js';
import type { LaneBlock } from './types.js';

const issuesOf = (task: Task) => [...task.context?.issueNumbers ?? [], ...(task.github_issue_num ? [task.github_issue_num] : [])];

async function changedFiles(e: FlowEngine, project: Project, from: string, to: string): Promise<string[]> {
  const out = await execGit(project.cwd, ['diff', '--name-only', from, to], e.git(project));
  const files = out.stdout.split('\n').filter(Boolean);
  return files.length ? [`${files.length} 个文件：${files.slice(0, 20).join('、')}${files.length > 20 ? ' 等' : ''}`] : [];
}

/** The lane's pull request as it should read now; created the first time. */
export async function recordLanePullRequest(e: FlowEngine, project: Project, task: Task): Promise<PullRequest> {
  const o = e.git(project);
  const train = task.train_id && e.boards(task) ? e.db.getTrain(task.train_id) : null;
  const base = train?.branch_name ?? (e.baseOverride.get(task.id) ?? (project.pr_target_branch === 'main' ? await mainBranch(e, project) : project.pr_target_branch));
  const from = await laneBase(e, project, task);
  const head = (await revParse(task.worktree_path!, 'HEAD', o))!;
  const { subjects } = await laneCommits(task.worktree_path!, from, o);
  const roots = [task.worktree_path, project.cwd];
  const body = pullRequestBody({
    items: e.laneItems(task).filter((x) => x.status !== 'blocked'), roots, issues: issuesOf(task), report: task.gate_report,
    changes: [...subjects, ...await changedFiles(e, project, from, head)],
  });
  const patch = { title: publicText(task.title, roots).slice(0, 200), body, head_branch: task.branch_name!, base_branch: base, head_sha: head, train_id: task.train_id };
  const known = e.lanePullRequest(task);
  if (known) return e.setPullRequest(known.id, patch);
  const pr = e.store.createPullRequest({ project_id: project.id, kind: 'lane', task_id: task.id, ...patch });
  e.ctx.sse.broadcast({ type: 'pull_request', data: pr });
  return pr;
}

/** Push the newest state of a local branch. One push at a time, or two lanes would race for the train branch. */
export function pushLatest(e: FlowEngine, project: Project, branch: string): Promise<string | null> {
  return e.serial(`${project.id}:push`, async () => {
    const sha = await revParse(project.cwd, `refs/heads/${branch}`, e.git(project));
    if (sha) await pushBranch(project.cwd, branch, sha, e.gh(project));
    return sha;
  });
}

/** Push and bring GitHub's copy up to date. Returns it, or null when there is none or it failed. */
export async function syncPullRequest(e: FlowEngine, project: Project, pr: PullRequest, opts: { draft?: boolean; labels?: string[] } = {}): Promise<RemotePullRequest | null> {
  const access = await e.access(project);
  if (access.state !== 'github') {
    if (access.state === 'unavailable') e.setPullRequest(pr.id, { sync_error: access.reason ?? '连不上 GitHub' });
    return null;
  }
  const gh = e.gh(project); const { cwd } = project;
  try {
    // A pull request into the train needs the train branch there first.
    const train = pr.kind === 'lane' && pr.train_id ? e.db.getTrain(pr.train_id) : null;
    if (train && train.branch_name === pr.base_branch) await pushLatest(e, project, train.branch_name);
    if (pr.pushed_sha !== pr.head_sha || !pr.remote_number) {
      const sha = await pushLatest(e, project, pr.head_branch);
      if (!sha) throw new Error('还没有提交可以推送');
      pr = e.setPullRequest(pr.id, { pushed_sha: sha });
    }
    const remote = await upsertPullRequest(cwd, {
      head: pr.head_branch, base: pr.base_branch, title: pr.title, body: pr.body, number: pr.remote_number, draft: opts.draft, labels: opts.labels,
    }, gh);
    e.setPullRequest(pr.id, { remote_url: remote.url, remote_number: remote.number, sync_error: remote.warning });
    if (pr.task_id) e.setTask(pr.task_id, { pr_url: remote.url });
    else if (pr.train_id) e.setTrain(pr.train_id, { pr_url: remote.url });
    return remote;
  } catch (err) {
    e.setPullRequest(pr.id, { sync_error: errorText(err).slice(0, 500) });
    return null;
  }
}

/** Labels a project's own release script picks pull requests by. */
export const trainLabels = (blocks: PipelineBlock[]): string[] => blocks.find((x) => x.kind === 'open_pr')?.labels ?? [];

export const openPullRequest: LaneBlock = async (e, { project, task, block }) => {
  if (!task.worktree_path || !task.branch_name) return { do: 'next', summary: '不是独立工作树，没有 PR', skipped: true };
  const pr = await recordLanePullRequest(e, project, task);
  if (e.keepLocal.has(task.id)) return { do: 'next', summary: `PR #${pr.number}，只记在本地` };
  const remote = await syncPullRequest(e, project, pr, { labels: block.labels });
  const now = e.store.getPullRequest(pr.id)!;
  if (remote) {
    const artifact = e.db.createArtifact({ session_id: task.session_id ?? `task:${task.id}`, task_id: task.id, kind: 'pr', path_or_ref: remote.url, summary: pr.title });
    e.ctx.sse.broadcast({ type: 'artifact', data: artifact });
  }
  return { do: 'next', summary: remote ? `GitHub #${remote.number}${now.sync_error ? `；${now.sync_error}` : ''}`
    : now.sync_error ? `PR #${pr.number} 已记在本地，没能同步到 GitHub：${now.sync_error}` : `PR #${pr.number}，没有 GitHub，记在本地` };
};

/** The lane has gone through its list without boarding a shared branch. */
export async function shipLane(e: FlowEngine, task: Task): Promise<void> {
  const now = e.setTask(task.id, { status: 'pr_ready' });
  const pr = e.lanePullRequest(now);
  const note = pr?.remote_number ? `GitHub #${pr.remote_number} 已开好` : pr ? `PR #${pr.number} 已记在本地` : '改好了，留在工作树里';
  for (const x of e.laneItems(now)) e.setItem(x.id, { status: 'ready', note, train_id: now.train_id });
  e.note(now.session_id, `lane ${now.lane_key ?? 'A'} 完成：${note}。`);
  if (now.train_id) void e.kickTrain(now.train_id);
}

export async function recordTrainPullRequest(e: FlowEngine, project: Project, train: Train): Promise<PullRequest> {
  const o = e.git(project);
  const lanes = e.aboard(train);
  const head = await revParse(project.cwd, `refs/heads/${train.branch_name}`, o);
  const reports = lanes.map((x) => x.gate_report).filter((x): x is GateReport => Boolean(x));
  const body = pullRequestBody({
    items: lanes.flatMap((task) => {
      const n = e.lanePullRequest(task)?.remote_number;
      const items = e.laneItems(task);
      return (items.length ? items : [{ title: task.title, accept: task.acceptance, verify: null }]).map((x) => ({ ...x, ...(n ? { link: `#${n}` } : {}) }));
    }),
    changes: head ? await changedFiles(e, project, `${train.merged_sha ? `${train.merged_sha}^1` : await baseRef(e, project, train)}...${head}`, '--') : [],
    report: reports.at(-1) ?? null, issues: lanes.flatMap(issuesOf), roots: [project.cwd],
  });
  const patch = { title: `${train.name}（${lanes.length} 条 lane）`, body, head_branch: train.branch_name, base_branch: train.base_branch, ...(head ? { head_sha: head } : {}) };
  const known = e.trainPullRequest(train);
  if (known) return e.setPullRequest(known.id, patch);
  const pr = e.store.createPullRequest({ project_id: project.id, kind: 'train', train_id: train.id, ...patch });
  e.ctx.sse.broadcast({ type: 'pull_request', data: pr });
  return pr;
}

async function baseRef(e: FlowEngine, project: Project, train: Train): Promise<string> {
  const o = e.git(project);
  return await revParse(project.cwd, `refs/remotes/origin/${train.base_branch}`, o) ?? await revParse(project.cwd, `refs/heads/${train.base_branch}`, o) ?? 'HEAD';
}

/** Kept as a draft until the train leaves. */
export async function syncTrainPullRequest(e: FlowEngine, project: Project, train: Train): Promise<PullRequest> {
  const pr = await recordTrainPullRequest(e, project, train);
  await syncPullRequest(e, project, pr, { draft: true });
  return e.store.getPullRequest(pr.id)!;
}

// ---- Landing and tidying up ----

/** Remove what Relay made for a lane, but only when its commits are safe elsewhere. */
export async function cleanLane(e: FlowEngine, project: Project, task: Task, into: string): Promise<void> {
  const o = e.git(project);
  if (!task.branch_name) return;
  const branch = `refs/heads/${task.branch_name}`;
  const head = task.worktree_path ? await revParse(task.worktree_path, 'HEAD', o) : await revParse(project.cwd, branch, o);
  // A squash merge leaves no common commit, only the same content.
  if (head && !await isAncestor(project.cwd, head, into, o) && !await isContentMerged(project.cwd, task.branch_name, into, o)) return;
  if (!task.worktree_path) {
    if (head) await execGit(project.cwd, ['branch', '-D', task.branch_name], o);
    return;
  }
  try {
    await safeCleanWorktree(project.cwd, task.worktree_path, task.branch_name, into, { ...o, forceAfterBoarded: true });
    e.setTask(task.id, { worktree_path: null });
  } catch { /* files that appeared after the last commit stay where they are */ }
}

export async function cleanRemoteBranch(e: FlowEngine, project: Project, pr: PullRequest | null): Promise<void> {
  if (!pr?.remote_number || pr.state !== 'merged' || !pr.pushed_sha) return;
  await deleteRemoteBranch(project.cwd, pr.head_branch, pr.pushed_sha, e.git(project)).catch(() => false);
}

/** A pull request straight to the main branch was merged. */
export async function landLane(e: FlowEngine, project: Project, task: Task, sha: string | null): Promise<void> {
  const pr = e.lanePullRequest(task);
  if (pr) e.setPullRequest(pr.id, { state: 'merged', merge_sha: sha, merged_at: Date.now(), sync_error: null });
  const now = e.setTask(task.id, { status: 'done' });
  for (const x of e.laneItems(now)) if (x.status !== 'blocked' && x.status !== 'done') e.setItem(x.id, { status: 'done', note: '已合进主干' });
  await e.fetch(project);
  if (sha) await cleanLane(e, project, now, sha);
  await cleanRemoteBranch(e, project, e.lanePullRequest(now));
}

/** What the train carries is in the main branch, whoever merged it. */
export async function landTrain(e: FlowEngine, project: Project, train: Train, sha: string): Promise<Train> {
  // First, because a train that has its commit is not landed again after a restart.
  landReverts(e, train);
  const now = e.setTrain(train.id, { merged_sha: sha, status: 'merged' });
  const pr = e.trainPullRequest(now) ?? await recordTrainPullRequest(e, project, now);
  e.setPullRequest(pr.id, { state: 'merged', merge_sha: sha, merged_at: Date.now(), sync_error: null });
  for (const task of e.aboard(now)) for (const x of e.laneItems(task)) if (x.status === 'ready') e.setItem(x.id, { note: `已合进 ${train.base_branch}` });
  return now;
}

