import { buildFixPrompt, type GateReport, type Project, type Task, type Train } from '@relay/shared';
import { addDetachedWorktree, execGitOrThrow, removeDetachedWorktree, resolveBaseRef, revParse } from '../../git/index.js';
import type { FlowEngine } from '../engine.js';
import { backToWork } from '../train-manual.js';
import { freshenTrain, installDependencies, laneBase } from './prepare.js';
import type { LaneBlock, Outcome, TrainBlock } from './types.js';

const MAX_FAILURE_BYTES = 2048;

/** The failing checks in at most 2 KB, whatever their output was. */
export function compactFailure(report: GateReport): string {
  const json = report.compactFailureJson ?? JSON.stringify({
    failedChecks: report.checks.filter((c) => c.status === 'fail').map((c) => ({ checkId: c.checkId, summary: c.summary })),
  });
  return Buffer.byteLength(json) <= MAX_FAILURE_BYTES ? json
    : Buffer.from(json).subarray(0, MAX_FAILURE_BYTES - 3).toString('utf8') + '...';
}

export async function checkLane(e: FlowEngine, project: Project, task: Task, command?: string): Promise<{ report: GateReport; summary: string }> {
  const dir = task.worktree_path ?? project.cwd;
  const base = task.worktree_path ? await laneBase(e, project, task) : undefined;
  // Taking code back also removes its tests. That is what was asked for; what is added on top is looked at as usual.
  const report = await e.gate(project, dir, task.context?.revert?.head ?? base, command);
  const summary = e.describeChecks(project, report, command);
  if (e.stopped) return { report, summary };
  const head = task.worktree_path ? await revParse(dir, 'HEAD', e.git(project)) : null;
  e.setTask(task.id, { gate_report: report, candidate_sha: head ?? task.candidate_sha, ...(base ? { base_sha: base } : {}) });
  e.saveReport(task.session_id ?? `task:${task.id}`, task.id, head ?? dir, summary, report);
  return { report, summary };
}

export const check: LaneBlock = async (e, { project, task: found, block }) => {
  const task = await backToWork(e, project, found);
  const { report, summary } = await checkLane(e, project, task, block.command);
  // "skipped" keeps the timeline from showing a green check where nothing was run.
  if (report.passed) return { do: 'next', summary, skipped: summary.startsWith('未配置检查命令') };
  return { do: 'fix', summary, text: buildFixPrompt(e.brief(task), `没有通过检查：\n${compactFailure(report)}`) };
};

/** The commit of the train that was last checked and passed. */
export function checkedSha(e: FlowEngine, train: Train): string | null {
  return e.store.listRuns({ trainId: train.id }).filter((x) => x.block === 'check' && !x.task_id && x.external_id && x.status !== 'failed').at(-1)?.external_id ?? null;
}

/** Check what the train holds together with the newest main branch. */
export async function checkTrainHead(e: FlowEngine, project: Project, train: Train, command?: string): Promise<Outcome & { head?: string }> {
  const o = e.git(project);
  const fresh = await e.serial(`${project.id}:refs`, async () => { await e.fetch(project); return freshenTrain(e, project, train); });
  if (fresh.conflicts) {
    const main = (await resolveBaseRef(project.cwd, train.base_branch, o)).ref;
    return { do: 'fix', summary: `和最新的 ${train.base_branch} 冲突：${fresh.conflicts.join('、')}`.slice(0, 400),
      text: `班车和最新的主干冲突：\n${fresh.conflicts.map((x) => `- ${x}`).join('\n')}\n在工作树里运行 \`git merge ${main}\`，解决冲突并提交，两边的需求都要保留。` };
  }
  const { head } = fresh;
  // Each lane is checked on the exact tree it adds, so the last one speaks for the whole train.
  const last = e.aboard(train).find((x) => x.candidate_sha === head && x.gate_report?.passed);
  if (last && !command?.trim()) {
    const summary = e.describeChecks(project, last.gate_report!);
    return { do: 'next', head, summary: `和最后一条 lane 上车时检查过的代码相同：${summary}`, skipped: summary.startsWith('未配置检查命令') };
  }
  const name = `chk-${train.id}`;
  const dir = await addDetachedWorktree(project.cwd, name, head, o);
  await installDependencies(e, project, dir);
  const main = await resolveBaseRef(project.cwd, train.base_branch, o);
  const base = (await execGitOrThrow(project.cwd, ['merge-base', head, main.sha], o)).trim();
  // Every lane was looked at by itself; with a revert among them only the commands can judge the whole.
  const report = await e.gate(project, dir, e.aboard(train).some((x) => x.context?.revert) ? head : base, command);
  const summary = e.describeChecks(project, report, command);
  if (e.stopped) return { do: 'wait' };
  e.saveReport(`train:${train.id}`, null, head, summary, report);
  await removeDetachedWorktree(project.cwd, name, o);
  return report.passed ? { do: 'next', head, summary, skipped: summary.startsWith('未配置检查命令') }
    : { do: 'fix', summary, text: `合到一起后没有通过检查：\n${compactFailure(report)}` };
}

export const trainCheck: TrainBlock = async (e, { project, train, block, run }) => {
  if (!e.trainMerges(train)) return { do: 'next', summary: '每条 PR 已分别检查过', skipped: true };
  const out = await checkTrainHead(e, project, train, block.command);
  if (out.do === 'next') e.setRun(run.id, { external_id: out.head });
  return out;
};
