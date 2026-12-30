// Release: the project's own command, once, in a clean checkout of what was
// merged. The job lives on the executor; its id is fixed per attempt, and only
// a person starts another attempt.

import type { Project, Run, Train } from '@relay/shared';
import { addDetachedWorktree, resolveBaseRef } from '../../git/index.js';
import { detachedLogPath, readDetached, startDetached, type DetachedState, type HostExec } from '../../runners/detached.js';
import { HostOfflineError, errorText, type FlowEngine } from '../engine.js';
import { installDependencies } from './prepare.js';
import type { Outcome, TrainBlock } from './types.js';

const TAIL = 3_000;
const jobId = (train: Train, attempt: number) => `rel-${train.id}-${attempt}`;

export function releaseCommand(e: FlowEngine, project: Project, train: Train): string | null {
  const block = e.trainBlocks(train).find((x) => x.kind === 'release');
  return block ? block.command?.trim() || project.config.releaseCmd?.trim() || null : null;
}

export const releaseRuns = (e: FlowEngine, train: Train): Run[] => e.store.listRuns({ trainId: train.id }).filter((x) => x.block === 'release');

/** Record the next attempt before anything runs: from here on it can only be read, never repeated. */
export function nextAttempt(e: FlowEngine, train: Train): Run {
  const attempt = releaseRuns(e, train).filter((x) => x.external_id).length + 1;
  const id = jobId(train, attempt);
  return e.createRun({ project_id: train.project_id, train_id: train.id, kind: 'block', block: 'release', title: attempt > 1 ? `发布（第 ${attempt} 次）` : '发布',
    status: 'waiting', external_id: id, log_ref: detachedLogPath(id) });
}

async function readAll(exec: HostExec, id: string): Promise<DetachedState & { tail: string }> {
  let state = await readDetached(exec, id);
  let tail = state.output.slice(-TAIL);
  while (state.output && state.state !== 'running') {
    state = await readDetached(exec, id, state.next);
    tail = (tail + state.output).slice(-TAIL);
  }
  return { ...state, tail };
}

const unknown = (run: Run, why: string): Outcome => ({
  do: 'stop', reason: 'release_unknown', title: '不确定有没有发布成功，请你看一下', summary: why, payload: { runId: run.id },
});

export const release: TrainBlock = async (e, { project, train, run: found }) => {
  let run = found;
  if (!run.external_id) return { do: 'next', summary: '没有配置发布命令，只合进了主干', skipped: true };
  if (run.status === 'passed') return { do: 'next', summary: run.summary ?? '已发布' };
  if (run.status !== 'waiting' && run.status !== 'running') return { do: 'wait' };
  const id = run.external_id;
  return e.serial(`${project.id}:release`, async () => {
    const exec = e.exec(project);
    if (run.status === 'waiting') {
      const command = releaseCommand(e, project, train);
      let cwd: string;
      try {
        if (!command) throw new Error('发布命令被删掉了，请先配置');
        const o = e.git(project);
        if (!train.merged_sha) await e.fetch(project);
        const sha = train.merged_sha ?? (await resolveBaseRef(project.cwd, train.base_branch, o)).sha;
        cwd = await addDetachedWorktree(project.cwd, `rel-${train.id}`, sha, o);
        await installDependencies(e, project, cwd);
      } catch (err) {
        if (err instanceof HostOfflineError) throw err;
        return { do: 'stop', reason: 'release_failed', title: '发布还没开始就出错了', summary: errorText(err), payload: { exitCode: null, tail: errorText(err), runId: run.id } };
      }
      if (e.stopped) return { do: 'wait' };
      run = e.setRun(run.id, { status: 'running', started_at: Date.now(), summary: command.slice(0, 300) });
      try { await startDetached(exec, { id, cwd, command }); } catch (err) {
        // The connection may have died after the command started; only the executor
        // knows. Out of reach, the loop below asks it once it is back.
        const state = await readDetached(exec, id).catch(() => null);
        if (state?.state === 'unknown') return unknown(run, `启动发布命令时出错：${errorText(err)}`);
      }
    }
    for (;;) {
      let state;
      try { state = await readAll(exec, id); } catch (err) {
        if (!(err instanceof HostOfflineError)) e.setRun(run.id, { summary: `暂时读不到发布状态，会继续重试：${errorText(err)}`.slice(0, 300) });
        state = null;
      }
      if (e.stopped) return { do: 'wait' };
      if (state?.state === 'unknown') return unknown(run, '执行机上找不到这次发布的结果，可能中途断电或重启过');
      if (state?.state === 'exited') {
        if (state.exitCode === 0) return { do: 'next', summary: '发布命令成功结束' };
        return { do: 'stop', reason: 'release_failed', title: `发布失败（退出码 ${state.exitCode}）`, summary: `发布命令退出码 ${state.exitCode}`,
          payload: { exitCode: state.exitCode, tail: state.tail, runId: run.id } };
      }
      await new Promise((r) => setTimeout(r, state ? e.pollJobsMs : Math.max(e.pollJobsMs, 10_000)));
      if (e.stopped) return { do: 'wait' };
    }
  });
};
