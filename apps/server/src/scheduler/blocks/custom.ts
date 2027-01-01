// A step of the user's own: one command, judged by its exit code. It runs as a
// detached job on the executor with an id of its own, so a restart or a lost
// connection goes on reading the same job instead of starting it again.

import { DEFAULT_TIMEOUT_MIN, buildFixPrompt, blockLabel, type PipelineBlock, type Project, type Run } from '@relay/shared';
import { addDetachedWorktree, execGit, removeDetachedWorktree, resolveBaseRef, revParse } from '../../git/index.js';
import { detachedLogPath, readDetachedTail, startDetached, stopDetached } from '../../runners/detached.js';
import type { FlowEngine } from '../engine.js';
import { installDependencies } from './prepare.js';
import type { LaneBlock, Outcome, TrainBlock } from './types.js';

const limitText = (min: number) => (min % 60 ? `${min} 分钟` : `${min / 60} 小时`);
const quote = (text: string) => `'${text.replace(/'/g, `'\\''`)}'`;
/** What a command may want to know about the work it looks at. */
const withEnv = (command: string, env: Record<string, string | null | undefined>) =>
  `${Object.entries(env).map(([key, value]) => `export ${key}=${quote(value ?? '')}`).join('\n')}\n${command}`;
const FIX_TAIL = 2_000;

type Result = { do: 'passed' } | { do: 'failed'; summary: string; tail: string } | Extract<Outcome, { do: 'wait' | 'stop' }>;

async function runCommand(e: FlowEngine, on: { project: Project; block: PipelineBlock; run: Run; again: () => unknown; cwd: () => Promise<string>; env: Record<string, string | null | undefined> }): Promise<Result> {
  const { project, block } = on;
  let { run } = on;
  const command = block.command?.trim();
  if (!command) return { do: 'stop', summary: `「${blockLabel(block)}」没有写命令` };
  const exec = e.exec(project);
  const id = `step-${run.id}`;
  if (run.status === 'waiting') {
    // Starting the same id twice is harmless: its folder on the executor is the lock.
    const cwd = await on.cwd();
    if (e.stopped) return { do: 'wait' };
    await startDetached(exec, { id, cwd, command: withEnv(command, on.env) });
    run = e.setRun(run.id, { status: 'running', external_id: id, log_ref: detachedLogPath(id), started_at: Date.now(), summary: command.slice(0, 300) });
  }
  const state = await readDetachedTail(exec, id);
  if (state.state === 'unknown') return { do: 'stop', summary: '执行机上找不到这次运行的结果，可能中途断电或重启过' };
  if (state.state === 'running') {
    const limit = block.timeoutMin ?? DEFAULT_TIMEOUT_MIN;
    if (Date.now() - run.started_at < limit * 60_000) {
      e.later(e.pollJobsMs, on.again);
      return { do: 'wait' };
    }
    await stopDetached(exec, id);
    return { do: 'failed', summary: `跑了 ${limitText(limit)}还没结束，已经中止`, tail: state.tail };
  }
  return state.exitCode === 0 ? { do: 'passed' } : { do: 'failed', summary: `退出码 ${state.exitCode}`, tail: state.tail };
}

export const custom: LaneBlock = async (e, { project, task, block, run }) => {
  const dir = task.worktree_path ?? project.cwd;
  const out = await runCommand(e, { project, block, run, cwd: async () => dir, again: () => e.kickLane(task.id),
    env: { RELAY_LANE: task.lane_key ?? 'A', RELAY_BRANCH: task.branch_name, RELAY_BASE: task.base_sha, RELAY_ITEMS: e.laneItems(task).map((x) => x.number).join(',') } });
  if (out.do === 'wait' || out.do === 'stop') return out;
  if (out.do === 'failed') {
    return { do: 'fix', summary: out.summary, detail: out.tail.trim(),
      text: buildFixPrompt(e.brief(task), `没有通过「${blockLabel(block)}」（${out.summary}），命令是 \`${block.command}\`，输出的末尾：\n${out.tail.slice(-FIX_TAIL).trim()}`) };
  }
  // Only commits board. What the command wrote itself was never checked, so it is not slipped in.
  const left = task.worktree_path ? (await execGit(dir, ['status', '--porcelain'], e.git(project))).stdout.split('\n').filter(Boolean).length : 0;
  return { do: 'next', summary: left ? `命令成功；它改了 ${left} 个文件，没有提交，不会上车` : '命令成功' };
};

export const trainCustom: TrainBlock = async (e, { project, train, block, run }) => {
  const o = e.git(project);
  const name = `stp-${train.id}`;
  const out = await runCommand(e, { project, block, run, again: () => e.kickTrain(train.id),
    env: { RELAY_TRAIN: train.name, RELAY_BRANCH: train.branch_name, RELAY_BASE: train.base_branch, RELAY_ITEMS: e.aboard(train).flatMap((x) => e.store.listItems({ taskId: x.id })).map((x) => x.number).join(',') }, cwd: async () => {
    let sha = train.merged_sha ?? (e.trainMerges(train) ? await revParse(project.cwd, `refs/heads/${train.branch_name}`, o) : null);
    if (!sha) { await e.fetch(project); sha = (await resolveBaseRef(project.cwd, train.base_branch, o)).sha; }
    const dir = await addDetachedWorktree(project.cwd, name, sha, o);
    await installDependencies(e, project, dir);
    return dir;
  } });
  if (out.do === 'wait') return out;
  await removeDetachedWorktree(project.cwd, name, o);
  if (out.do === 'stop') return out;
  if (out.do === 'passed') return { do: 'next', summary: '命令成功' };
  return { do: 'fix', summary: `「${blockLabel(block)}」没有通过：${out.summary}`, detail: out.tail.trim(),
    text: `合到一起后没有通过「${blockLabel(block)}」（${out.summary}），命令是 \`${block.command}\`，输出的末尾：\n${out.tail.slice(-FIX_TAIL).trim()}` };
};
