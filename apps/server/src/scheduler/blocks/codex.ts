// One Codex job, recorded as an agent run of its lane. The job id comes from that
// run, so after a restart Relay goes on reading the same job instead of
// starting another.

import type { Project, Run, Task, Train } from '@relay/shared';
import { requestCostUsd } from '../../usage/pricing.js';
import type { CodexJob } from '../../runners/codex-exec.js';
import { detachedLogPath } from '../../runners/detached.js';
import { HostOfflineError, errorText, type FlowEngine } from '../engine.js';
import type { Outcome } from './types.js';

export interface CodexTask {
  project: Project;
  task?: Task;
  train?: Train;
  cwd: string;
  /** The block run this belongs to; a later run of the block starts a new job. */
  block: Run;
  title: string;
  prompt: () => string | Promise<string>;
  sandbox: 'read-only' | 'workspace-write';
  resumeThread?: string;
  effort?: CodexJob['effort'];
}

export type CodexResult = { do: 'done'; run: Run; message: string } | Extract<Outcome, { do: 'wait' | 'stop' }>;

export function codexRuns(e: FlowEngine, on: { task?: Task; train?: Train }): Run[] {
  return e.store.listRuns(on.task ? { taskId: on.task.id } : { trainId: on.train!.id }).filter((x) => x.kind === 'agent' && x.agent === 'codex');
}

export async function runCodex(e: FlowEngine, job: CodexTask): Promise<CodexResult> {
  const { task, train } = job;
  const exec = e.exec(job.project);
  let run = codexRuns(e, job).filter((x) => x.title === job.title && x.started_at >= job.block.started_at).at(-1) ?? e.createRun({
    project_id: job.project.id, session_id: task?.session_id ?? null, task_id: task?.id ?? null, train_id: train?.id ?? task?.train_id ?? null,
    kind: 'agent', agent: 'codex', title: job.title, status: 'waiting',
  });
  const id = `codex-${run.id}`;
  if (run.status === 'waiting') {
    // Starting the same id twice is harmless: its folder on the executor is the lock.
    await e.codex.start(exec, { id, cwd: job.cwd, prompt: await job.prompt(), sandbox: job.sandbox, ...(job.resumeThread ? { resumeThread: job.resumeThread } : {}), ...(job.effort ? { effort: job.effort } : {}) });
    run = e.setRun(run.id, { status: 'running', log_ref: detachedLogPath(id) });
  }
  let state;
  try { state = await e.codex.poll(exec, id); } catch (err) {
    if (err instanceof HostOfflineError) throw err;
    return { do: 'stop', summary: `读不到 Codex 的状态：${errorText(err)}` };
  }
  const { usage } = state;
  const over = state.state !== 'running';
  const failed = over && (state.state === 'unknown' || state.exitCode !== 0 || !state.message);
  const why = failed ? (state.error ?? (state.state === 'unknown' ? '任务不见了' : `退出码 ${state.exitCode}`)).slice(0, 600) : null;
  run = e.setRun(run.id, {
    log_ref: state.logRef, model: state.model, external_id: state.threadId, input_tokens: usage.input, cache_read_tokens: usage.cacheRead,
    cache_write_tokens: usage.cacheWrite, output_tokens: usage.output, requests: usage.requests,
    cost_usd: requestCostUsd(state.model, { input: usage.input, output: usage.output, cacheRead: usage.cacheRead, cacheWrite5m: usage.cacheWrite, cacheWrite1h: 0 }),
    ...(over && !run.ended_at ? { status: failed ? 'failed' as const : 'passed' as const, summary: (why ?? state.message!.replace(/```[\s\S]*$/, '').trim().split('\n')[0]).slice(0, 200) || null } : {}),
  });
  if (!over) {
    e.later(e.pollJobsMs, () => (task ? e.kickLane(task.id) : e.kickTrain(train!.id)));
    return { do: 'wait' };
  }
  return failed ? { do: 'stop', summary: `Codex 没有跑完：${why}` } : { do: 'done', run, message: state.message! };
}
