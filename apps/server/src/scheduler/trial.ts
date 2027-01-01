// Runs the commands a pipeline would use once, on the main branch as it is:
// whether they exist, and whether they pass before anything was changed.

import { randomUUID } from 'node:crypto';
import { riskyCommand, type Project, type Trial, type TrialResult, type TrialStep } from '@relay/shared';
import { addDetachedWorktree, removeDetachedWorktree, resolveBaseRef } from '../git/index.js';
import { clearDetached, readDetachedTail, startDetached, stopDetached } from '../runners/detached.js';
import { installDependencies } from './blocks/prepare.js';
import { errorText, type FlowEngine } from './engine.js';

const KEY = 'trials';
const MAX_KEPT = 30;
const MAX_COMMANDS = 12;
const LIMIT_MS = 15 * 60_000;

const current = new WeakMap<FlowEngine, Map<string, Trial>>();
const running = (e: FlowEngine): Map<string, Trial> => {
  const map = current.get(e) ?? new Map<string, Trial>();
  current.set(e, map);
  return map;
};

/** The last trial, and how every command did when it was last tried. */
export function trialOf(e: FlowEngine, projectId: string): { trial: Trial | null; tried: Record<string, TrialResult> } {
  return { trial: running(e).get(projectId) ?? null, tried: e.store.getState<Record<string, TrialResult>>(projectId, KEY) ?? {} };
}

export function startTrial(e: FlowEngine, project: Project, commands: Array<{ command: string; label: string }>): Trial {
  if (running(e).get(project.id)?.running) throw new Error('正在试跑，等它跑完');
  const list = commands.filter((x, i) => commands.findIndex((y) => y.command === x.command) === i).slice(0, MAX_COMMANDS);
  if (!list.length) throw new Error('没有可以试跑的命令');
  const steps = list.map((x): TrialStep => ({ ...x, state: riskyCommand(x.command) ? 'skipped' : 'waiting', seconds: null, tail: null }));
  const trial: Trial = { running: true, at: Date.now(), steps, problem: null };
  running(e).set(project.id, trial);
  void run(e, project, trial).catch((err) => { trial.problem = errorText(err); }).finally(() => {
    trial.running = false;
    for (const x of trial.steps) if (x.state === 'waiting' || x.state === 'running') x.state = 'skipped';
    if (!e.ctx.isClosed) e.ctx.sse.broadcast({ type: 'pipelines', data: { projectId: project.id } });
  });
  return trial;
}

async function run(e: FlowEngine, project: Project, trial: Trial): Promise<void> {
  const o = e.git(project); const exec = e.exec(project);
  const name = `try-${project.id}`;
  await e.fetch(project);
  const { sha } = await resolveBaseRef(project.cwd, project.default_base_branch || 'main', o);
  const dir = await addDetachedWorktree(project.cwd, name, sha, o);
  try {
    await installDependencies(e, project, dir);
    for (const step of trial.steps) {
      if (step.state === 'skipped') continue;
      if (e.stopped) return;
      const id = `try-${randomUUID().slice(0, 12)}`; const from = Date.now();
      step.state = 'running';
      await startDetached(exec, { id, cwd: dir, command: step.command });
      let state = await readDetachedTail(exec, id);
      while (state.state === 'running' && Date.now() - from < LIMIT_MS && !e.stopped) {
        await new Promise((r) => setTimeout(r, e.pollJobsMs).unref());
        state = await readDetachedTail(exec, id);
      }
      if (state.state === 'running') await stopDetached(exec, id);
      if (e.stopped) return;
      step.seconds = Math.round((Date.now() - from) / 1000);
      step.state = state.state === 'exited' && state.exitCode === 0 ? 'passed' : 'failed';
      step.tail = step.state === 'passed' ? null : `${state.state === 'running' ? '跑了 15 分钟还没结束，已经中止\n' : ''}${state.tail}`.trim().slice(-1500) || `退出码 ${state.exitCode}`;
      const old = e.store.getState<Record<string, TrialResult>>(project.id, KEY) ?? {};
      const all = { ...old, [step.command]: { ok: step.state === 'passed', at: Date.now(), seconds: step.seconds, tail: step.tail } };
      e.store.setState(project.id, KEY, Object.fromEntries(Object.entries(all).sort((a, b) => b[1].at - a[1].at).slice(0, MAX_KEPT)));
      await clearDetached(exec, id);
    }
  } finally {
    await removeDetachedWorktree(project.cwd, name, o).catch(() => {});
  }
}
