// Merge: a lane onto the train, and the train into the main branch. Trial merge
// first, check the result, then move the branch with its old value as a guard.
// Whether the work is already in is asked of git each time, so running it again
// after a restart changes nothing.

import { buildFixPrompt, type Project, type Task, type Train } from '@relay/shared';
import {
  commitTree, execGit, getFallbackIdentityArgs, isAncestor, mergePullRequest, moveBranch, networkTrouble, revParse, treeOf, trialMerge, viewPullRequest,
} from '../../git/index.js';
import { HostOfflineError, errorText, type FlowEngine } from '../engine.js';
import { checkLane, checkTrainHead, checkedSha, compactFailure } from './check.js';
import { heldTrain, leftBehind } from '../train-manual.js';
import { freshenTrain, installDependencies, openTrain } from './prepare.js';
import { cleanLane, landTrain, pushLatest, recordTrainPullRequest, syncPullRequest } from './publish.js';
import type { LaneBlock, Outcome, TrainBlock } from './types.js';

const DEPENDENCY_FILE = /(^|\/)(package(-lock)?\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|requirements[^/]*\.txt|uv\.lock|poetry\.lock|pyproject\.toml|go\.(mod|sum)|Cargo\.(toml|lock))$/;

export const boardTrain: LaneBlock = (e, step) => e.serial(`${step.project.id}:train`, async () => {
  const { project } = step;
  let { task } = step;
  const o = e.git(project); const { cwd } = project;
  const dir = task.worktree_path;
  if (leftBehind(e, task)) {
    // Its train was called off after the lane was checked: it gets rid of what that train carried, and is checked again.
    e.setRun(step.run.id, { status: 'interrupted' });
    e.setTask(task.id, { block_index: e.blocksOf(task).findIndex((x) => x.kind === 'check') });
    return { do: 'again' };
  }
  if (!dir) return { do: 'stop', summary: '工作树不在了，没法上车' };
  if (e.lanePullRequest(task)?.state === 'closed') return { do: 'stop', summary: '这条 PR 在 GitHub 上被关闭了' };
  const train = await e.serial(`${project.id}:refs`, async () => { await e.fetch(project); return openTrain(e, project, task.train_id, e.pipelineOf(task), Boolean(task.context?.express)); });
  if (train.id !== task.train_id) task = e.setTask(task.id, { train_id: train.id });
  const ref = `refs/heads/${train.branch_name}`;

  for (let round = 0; round < 4; round += 1) {
    const at = await revParse(cwd, ref, o);
    let head = (await revParse(dir, 'HEAD', o))!;
    if (!at) throw new Error(`班车分支 ${train.branch_name} 不见了`);
    if (await isAncestor(cwd, head, at, o)) return boarded(e, project, task, train, await mergeCommitOf(e, project, head, at));
    const trial = await trialMerge(cwd, at, head, o);
    if (trial.conflicts) {
      const list = trial.conflicts.map((x) => `- ${x}`).join('\n');
      const byHand = e.builtByCodex(task);
      // Codex cannot run git merge in its sandbox, so it gets the files with the marks in them.
      if (byHand) await execGit(dir, [...await getFallbackIdentityArgs(dir, o), '-c', 'core.hooksPath=/dev/null', 'merge', '--no-commit', at], o);
      return { do: 'fix', summary: `和班车里已有的改动冲突：${trial.conflicts.join('、')}`.slice(0, 400),
        text: buildFixPrompt(e.brief(task), `和班车里已有的改动冲突：\n${list}\n${byHand ? '冲突标记已经在文件里，解决掉它们' : `在工作树里运行 \`git merge ${train.branch_name}\`，解决冲突`}，两边的需求都要保留。`) };
    }
    if (trial.tree !== await treeOf(dir, 'HEAD', o)) {
      // Others boarded meanwhile: check the combination where the lane was built.
      const before = head;
      const identity = await getFallbackIdentityArgs(dir, o);
      const merged = await execGit(dir, [...identity, '-c', 'core.hooksPath=/dev/null', 'merge', '--no-edit', at], o);
      if (merged.exitCode !== 0) throw new Error(`合入班车失败：${(merged.stderr || merged.stdout).trim().slice(-400)}`);
      head = (await revParse(dir, 'HEAD', o))!;
      const changed = (await execGit(dir, ['diff', '--name-only', before, head], o)).stdout.split('\n');
      if (changed.some((x) => DEPENDENCY_FILE.test(x))) await installDependencies(e, project, dir);
      const { report, summary } = await checkLane(e, project, task, e.blocksOf(task).find((x) => x.kind === 'check')?.command);
      if (e.stopped) return { do: 'wait' };
      if (!report.passed) return { do: 'fix', summary: `和班车合到一起后${summary}`, text: buildFixPrompt(e.brief(task), `和班车合到一起后没有通过检查：\n${compactFailure(report)}`) };
    }
    const number = e.lanePullRequest(task)?.number;
    const sha = await commitTree(cwd, await treeOf(dir, 'HEAD', o), [at, head], `合并 lane ${task.lane_key ?? 'A'}${number ? `（PR ${number}）` : ''}：${task.title}`, o);
    const moved = await e.serial(`${project.id}:refs`, () => moveBranch(cwd, train.branch_name, sha, at, o));
    if (moved.moved) return boarded(e, project, task, train, sha);
    if (!moved.raced) return { do: 'stop', summary: `班车分支被检出且有未提交的改动：${moved.files.join('、') || moved.detail}` };
  }
  return { do: 'stop', summary: '班车分支一直在变，没能合并' };
});

/** The commit that brought `head` in; `at` itself when it came by fast-forward. */
async function mergeCommitOf(e: FlowEngine, project: Project, head: string, at: string): Promise<string> {
  const out = await execGit(project.cwd, ['rev-list', '--ancestry-path', '--merges', '--reverse', `${head}..${at}`], e.git(project));
  return out.stdout.split('\n')[0].trim() || at;
}

async function boarded(e: FlowEngine, project: Project, task: Task, train: Train, sha: string): Promise<Outcome> {
  if (e.stopped) return { do: 'wait' };
  const pr = e.lanePullRequest(task);
  if (pr) e.setPullRequest(pr.id, { state: 'merged', merge_sha: sha, merged_at: Date.now() });
  const now = e.setTask(task.id, { status: 'boarded', candidate_sha: sha, block_index: (task.block_index ?? 0) + 1, train_id: train.id });
  for (const x of e.laneItems(now)) e.setItem(x.id, { status: 'ready', train_id: train.id, note: `已上车「${train.name}」` });
  e.reopenTrain(e.db.getTrain(train.id)!);
  if (!e.keepLocal.has(task.id) && (await e.access(project)).state === 'github') {
    try { await pushLatest(e, project, train.branch_name); }
    catch (err) { if (pr) e.setPullRequest(pr.id, { sync_error: errorText(err).slice(0, 500) }); }
  }
  await cleanLane(e, project, now, `refs/heads/${train.branch_name}`);
  const checks = now.gate_report ? e.describeChecks(project, now.gate_report) : '';
  e.note(now.session_id, `lane ${now.lane_key ?? 'A'} 已上车「${train.name}」。${checks}。`);
  return { do: 'next', summary: `已合进「${train.name}」`, advanced: true };
}

const local = (files: string[], detail: string): Outcome => ({
  do: 'stop', reason: 'local_changes', title: '主目录里有没提交的改动，挡住了更新',
  summary: files.length ? `这些文件有没提交的改动：${files.join('、')}` : detail, payload: { files },
});

export const mergeTrain: TrainBlock = (e, { project, train, run }) => e.serial(`${project.id}:train`, async () => {
  // While this waited for its turn a lane may have been taken off, or the whole train called off.
  if (heldTrain(e, train)) return { do: 'wait' };
  if (e.store.getRun(run.id)?.status === 'interrupted') return { do: 'again' };
  if (train.merged_sha) {
    const stuck = await advanceLocalMain(e, project, train);
    return stuck ?? { do: 'next', summary: `已经合进 ${train.base_branch}` };
  }
  const o = e.git(project); const { cwd } = project;
  const access = await e.access(project, true);
  if (access.offline) throw new HostOfflineError(access.reason);
  if (access.state === 'unavailable') return { do: 'stop', summary: `现在不能通过 GitHub 合并：${access.reason}` };

  for (let round = 0; round < 3; round += 1) {
    await e.fetch(project);
    const before = await revParse(cwd, `refs/heads/${train.branch_name}`, o);
    const landed = before && await landedAt(e, project, train, before);
    if (landed) return finish(await landTrain(e, project, train, landed));

    const fresh = await e.serial(`${project.id}:refs`, () => freshenTrain(e, project, train));
    let { head } = fresh;
    if (fresh.conflicts || head !== checkedSha(e, train)) {
      const out = await checkTrainHead(e, project, train, e.trainBlocks(train).find((x) => x.kind === 'check')?.command);
      if (out.do !== 'next') return out;
      head = out.head!;
    }

    if (access.state === 'github') {
      let pr = await recordTrainPullRequest(e, project, train);
      const remote = await syncPullRequest(e, project, pr, { draft: true });
      pr = e.store.getPullRequest(pr.id)!;
      if (!remote) {
        if (networkTrouble(pr.sync_error ?? '')) throw new HostOfflineError('项目所在的机器暂时连不上 GitHub');
        return { do: 'stop', summary: `没能同步到 GitHub：${pr.sync_error ?? '原因不明'}` };
      }
      let now = remote;
      if (now.state === 'open') {
        try { await mergePullRequest(cwd, now, head, { ...e.gh(project), retryMs: e.pollJobsMs }); } catch (err) {
          now = await viewPullRequest(cwd, now.number, e.gh(project));
          if (now.state !== 'merged' && networkTrouble(errorText(err))) throw new HostOfflineError('项目所在的机器暂时连不上 GitHub');
          if (now.state !== 'merged') return { do: 'stop', summary: `GitHub 没有合并 #${now.number}：${errorText(err)}`.slice(0, 600) };
        }
        now = await viewPullRequest(cwd, now.number, e.gh(project));
      }
      if (now.state !== 'merged' || !now.mergeSha) {
        // A merge queue: the regular look at open pull requests takes it from here.
        e.setTrain(train.id, { status: 'pr_open' });
        return { do: 'wait' };
      }
      await e.fetch(project);
      return finish(await landTrain(e, project, train, now.mergeSha));
    }

    const branch = train.base_branch;
    const at = await revParse(cwd, `refs/heads/${branch}`, o);
    if (at && !await isAncestor(cwd, at, head, o)) continue;
    const sha = at ? await commitTree(cwd, await treeOf(cwd, head, o), [at, head], `合并「${train.name}」`, o) : head;
    const moved = await moveBranch(cwd, branch, sha, at, o);
    if (moved.moved) {
      await landTrain(e, project, train, sha);
      return { do: 'next', summary: `已在本地合进 ${branch}` };
    }
    if (!moved.raced) return local(moved.files, moved.detail);
  }
  return { do: 'stop', summary: `${train.base_branch} 一直在变，没能合并` };

  async function finish(now: Train): Promise<Outcome> {
    return await advanceLocalMain(e, project, now) ?? { do: 'next', summary: `已合进 ${now.base_branch}` };
  }
});

/** Where the train entered the main branch, if it did. */
async function landedAt(e: FlowEngine, project: Project, train: Train, head: string): Promise<string | null> {
  const o = e.git(project);
  if (!e.aboard(train).length) return null;
  for (const ref of [`refs/heads/${train.base_branch}`, `refs/remotes/origin/${train.base_branch}`]) {
    const at = await revParse(project.cwd, ref, o);
    if (at && await isAncestor(project.cwd, head, at, o)) return mergeCommitOf(e, project, head, at);
  }
  return null;
}

/** After GitHub merged: bring the local main branch along when that is a plain fast-forward. */
async function advanceLocalMain(e: FlowEngine, project: Project, train: Train): Promise<Outcome | null> {
  const o = e.git(project); const { cwd } = project;
  const at = await revParse(cwd, `refs/heads/${train.base_branch}`, o);
  const remote = await revParse(cwd, `refs/remotes/origin/${train.base_branch}`, o);
  if (!at || !remote || at === remote || !await isAncestor(cwd, at, remote, o)) return null;
  const moved = await moveBranch(cwd, train.base_branch, remote, at, o);
  return moved.moved || moved.raced ? null : local(moved.files, moved.detail);
}
