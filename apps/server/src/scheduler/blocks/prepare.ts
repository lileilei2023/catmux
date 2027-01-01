// Prepare: bring the branch up to date, make the lane's own worktree and give
// it the project's dependencies. Every step may run twice.

import type { Pipeline, Project, Task, Train } from '@relay/shared';
import { commitTree, createTrainBranch, createWorktree, execGitOrThrow, isAncestor, moveBranch, resolveBaseRef, revParse, trialMerge } from '../../git/index.js';
import { baseFor } from '../../git/remote.js';
import { shellQuote } from '../../runners/remote/ssh-control.js';
import { enabled, type FlowEngine } from '../engine.js';
import { noteEarlier } from '../earlier.js';
import { landTrain } from './publish.js';
import type { LaneBlock } from './types.js';

const SETUP_TIMEOUT_MS = 15 * 60_000;

/** macOS clones files on APFS without copying them, so node_modules costs neither time nor space. */
const CLONE_MODULES = `
[ "$(uname)" = Darwin ] || exit 0
mount | grep -F "$(df -P "$2" | awk 'END{print $1}') on " | grep -q apfs || exit 0
cd "$1" || exit 0
git ls-files package.json '*/package.json' | while IFS= read -r f; do
  d=$(dirname "$f"); m="$d/node_modules"
  [ -d "$m" ] && [ ! -L "$m" ] && [ -d "$2/$d" ] && [ ! -e "$2/$m" ] || continue
  git -C "$2" check-ignore -q "$m/" || continue
  cp -cR "$m" "$2/$m" && echo "$d"
done`;

/** Dependencies for a fresh checkout: the project's command, or a clone of the main folder's node_modules. */
export async function installDependencies(e: FlowEngine, project: Project, dir: string, command?: string): Promise<string | null> {
  const exec = e.exec(project);
  const setup = command?.trim() || project.config.setupCmd?.trim();
  if (setup) {
    const res = await exec(`cd ${shellQuote(dir)} && (\n${setup}\n)`, { timeoutMs: SETUP_TIMEOUT_MS });
    if (res.exitCode !== 0) throw new Error(`安装命令没有成功（退出码 ${res.exitCode}）：${`${res.stdout}\n${res.stderr}`.trim().slice(-600)}`);
    return `运行了 ${setup}`;
  }
  const res = await exec(`sh -c ${shellQuote(CLONE_MODULES)} sh ${shellQuote(project.cwd)} ${shellQuote(dir)}`, { timeoutMs: SETUP_TIMEOUT_MS });
  return res.exitCode === 0 && res.stdout.trim() ? '从主目录克隆了 node_modules' : null;
}

export async function mainBranch(e: FlowEngine, project: Project): Promise<string> {
  return baseFor(project.cwd, project.default_base_branch || 'main', e.git(project).runner);
}

const merges = (p: Pick<Pipeline, 'lane'>) => enabled(p.lane).some((x) => x.kind === 'merge');

/** The train a lane belongs on: the one it had, the open one, or a new one from the newest main branch. */
export async function openTrain(e: FlowEngine, project: Project, preferred: string | null, pipeline: Pick<Pipeline, 'id' | 'name' | 'lane' | 'train'>, express = false): Promise<Train> {
  const o = e.git(project);
  // A P00 train takes nobody along, and a P00 lane boards no train that carries others.
  const fits = (x: Train) => Boolean(x.express) === express && e.takesLanes(x) && merges(e.store.pinnedPipeline('trains', x.id) ?? { lane: pipeline.lane }) === merges(pipeline);
  const trains = e.db.listTrains(project.id);
  const wanted = trains.find((x) => x.id === preferred);
  const found = wanted && fits(wanted) ? wanted : express ? undefined : trains.find((x) => x.status === 'open' && fits(x));
  if (found) {
    // Someone may have merged it by hand since.
    const head = merges(pipeline) && e.aboard(found).length ? await revParse(project.cwd, `refs/heads/${found.branch_name}`, o) : null;
    const main = head ? await resolveBaseRef(project.cwd, found.base_branch, o) : null;
    if (!head || !main || !await isAncestor(project.cwd, head, main.sha, o)) return found;
    await landTrain(e, project, found, main.sha);
    void e.kickTrain(found.id);
    return openTrain(e, project, null, pipeline, express);
  }
  const base = await mainBranch(e, project);
  const now = new Date();
  const date = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  const reserved = trains.map((x) => x.branch_name);
  // Without a shared branch the name only tells trains apart; no git branch is made.
  const made = merges(pipeline) ? await createTrainBranch(project.cwd, base, date, { ...o, reserved }) : (() => {
    const seq = Math.max(0, ...reserved.filter((x) => x.startsWith(`train/${date}-`)).map((x) => Number(x.slice(-2)) || 0)) + 1;
    return { branchName: `train/${date}-${String(seq).padStart(2, '0')}`, seq };
  })();
  const created = e.db.createTrain({ project_id: project.id, name: `${date} ${express ? 'P00 ' : ''}班车 #${made.seq}`, base_branch: base, branch_name: made.branchName, status: 'open' });
  if (express) e.store.setTrain(created.id, { express });
  const train = e.db.getTrain(created.id)!;
  e.store.pinPipeline('trains', train.id, pipeline);
  e.ctx.sse.broadcast({ type: 'train', data: train });
  return train;
}

/** Bring the newest main branch into the train. An empty train simply starts from it. */
export async function freshenTrain(e: FlowEngine, project: Project, train: Train): Promise<{ head: string; conflicts: string[] | null }> {
  const o = e.git(project); const { cwd } = project; const branch = train.branch_name;
  for (let round = 0; round < 3; round += 1) {
    const main = await resolveBaseRef(cwd, train.base_branch, o);
    const head = await revParse(cwd, `refs/heads/${branch}`, o);
    const remote = await revParse(cwd, `refs/remotes/origin/${branch}`, o);
    let next: string;
    if (!head) next = remote ?? main.sha;
    else if (remote && remote !== head && await isAncestor(cwd, head, remote, o)) next = remote;
    else if (await isAncestor(cwd, main.sha, head, o)) return { head, conflicts: null };
    else if (await isAncestor(cwd, head, main.sha, o)) next = main.sha;
    else {
      const trial = await trialMerge(cwd, head, main.sha, o);
      if (trial.conflicts) return { head, conflicts: trial.conflicts };
      next = await commitTree(cwd, trial.tree, [head, main.sha], `合入最新的 ${train.base_branch}`, o);
    }
    const moved = await moveBranch(cwd, branch, next, head, o);
    if (!moved.moved && !moved.raced) throw new Error(`班车分支 ${branch} 被检出且有未提交的改动：${moved.files.join('、') || moved.detail}`);
  }
  return { head: (await revParse(cwd, `refs/heads/${branch}`, o))!, conflicts: null };
}

/** The commit a lane's own changes start from, also after main or the train was merged into it. */
export async function laneBase(e: FlowEngine, project: Project, task: Task): Promise<string> {
  const o = e.git(project);
  const train = task.train_id && e.boards(task) ? e.db.getTrain(task.train_id) : null;
  const target = train ? `refs/heads/${train.branch_name}` : (await resolveBaseRef(project.cwd, e.baseOverride.get(task.id) ?? await mainBranch(e, project), o)).sha;
  try { return (await execGitOrThrow(task.worktree_path!, ['merge-base', 'HEAD', target], o)).trim(); } catch { return task.base_sha!; }
}

export const prepare: LaneBlock = async (e, { project, task, block }) => {
  const o = e.git(project);
  if (!await e.isRepository(project) || task.exec_mode !== 'worktree') {
    if (task.context || project.remote_host_id) return { do: 'stop', summary: '请确认项目是可访问的 Git 仓库' };
    return { do: 'next', summary: '不用独立工作树，直接在项目目录里改', skipped: true };
  }
  const pipeline = e.pipelineOf(task);
  const notes: string[] = [];
  const start = await e.serial(`${project.id}:refs`, async () => {
    if (!await e.fetch(project)) notes.push('没能拉取远端，用的是本地的代码');
    const train = enabled(pipeline.train).length || e.boards(task) ? await openTrain(e, project, task.train_id, pipeline, Boolean(task.context?.express)) : null;
    if (train && train.id !== task.train_id) e.setTask(task.id, { train_id: train.id });
    if (!train || !e.boards(task)) return (await resolveBaseRef(project.cwd, e.baseOverride.get(task.id) ?? await mainBranch(e, project), o)).ref;
    const fresh = await freshenTrain(e, project, train);
    if (fresh.conflicts) notes.push(`班车和最新的主干有冲突，发车前要处理：${fresh.conflicts.join('、')}`);
    return train.branch_name;
  });
  const wt = await createWorktree(project.cwd, task.id, start, o);
  let now = e.setTask(task.id, { worktree_path: wt.worktreePath, branch_name: wt.branchName, base_sha: task.base_sha ?? wt.baseSha });
  now = e.setTask(task.id, { base_sha: await laneBase(e, project, now) });
  if (now.train_id) for (const x of e.laneItems(now)) e.setItem(x.id, { train_id: now.train_id });
  const installed = await installDependencies(e, project, wt.worktreePath, block.command);
  const earlier = await noteEarlier(e, task.id);
  if (earlier.length) notes.push(`找到以前写好的代码：${earlier.map((x) => x.branch).join('、')}`);
  return { do: 'next', summary: [`从 ${start} 建了工作树`, installed, ...notes].filter(Boolean).join('；') };
};
