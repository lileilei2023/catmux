// "Only when it touches these files": asked of git before a step starts, so a
// step that is not meant costs neither time nor tokens.

import { touches, type PipelineBlock, type Project, type Run, type Task, type Train } from '@relay/shared';
import { execGit } from '../../git/index.js';
import type { FlowEngine } from '../engine.js';
import { laneBase } from './prepare.js';
import type { Outcome } from './types.js';

async function changed(e: FlowEngine, project: Project, cwd: string, base: string, head: string): Promise<string[] | null> {
  const out = await execGit(cwd, ['-c', 'core.quotePath=false', 'diff', '--name-only', '--no-renames', base, head], e.git(project));
  return out.exitCode === 0 ? out.stdout.split('\n').filter(Boolean) : null;
}

/** What a lane changes; null when git cannot tell. */
async function laneFiles(e: FlowEngine, project: Project, task: Task): Promise<string[] | null> {
  if (task.worktree_path && (await execGit(task.worktree_path, ['rev-parse', 'HEAD'], e.git(project))).exitCode === 0) {
    return changed(e, project, task.worktree_path, await laneBase(e, project, task), 'HEAD');
  }
  // Its worktree is tidied away once it is aboard; what it brought is the merge commit.
  return task.candidate_sha ? changed(e, project, project.cwd, `${task.candidate_sha}^1`, task.candidate_sha) : null;
}

/** The result of a step whose patterns match nothing; null when it has to run. In doubt it runs. */
export async function notMeant(e: FlowEngine, project: Project, on: { task: Task } | { train: Train }, block: PipelineBlock, run: Run): Promise<Outcome | null> {
  if (!block.paths?.length || (block.kind !== 'custom' && block.kind !== 'review') || run.external_id) return null;
  const files: string[] = [];
  for (const task of 'task' in on ? [on.task] : e.aboard(on.train)) {
    const own = await laneFiles(e, project, task);
    if (!own) return null;
    files.push(...own);
  }
  return !files.length || touches(files, block.paths) ? null : { do: 'next', skipped: true, summary: `改动里没有 ${block.paths.join('、')}，不用跑` };
}
