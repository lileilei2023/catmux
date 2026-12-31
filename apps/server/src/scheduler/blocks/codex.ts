// One Codex job, recorded as an agent run of its lane. The job id comes from that
// run, so after a restart Relay goes on reading the same job instead of
// starting another.

import { parseFlowBlock, withOutputNote, type Project, type Run, type Task, type Train } from '@relay/shared';
import { requestCostUsd } from '../../usage/pricing.js';
import type { CodexJob } from '../../runners/codex-exec.js';
import { detachedLogPath } from '../../runners/detached.js';
import { HostOfflineError, errorText, type FlowEngine } from '../engine.js';
import type { Outcome } from './types.js';
import { snapshot, type Snapshot } from '../../routes/turn-artifacts.js';
import { registerReplyFiles } from '../../routes/artifact-files.js';

const baselines = new WeakMap<FlowEngine, Map<string, Snapshot>>();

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

/** Jobs that wrote code, as opposed to reviews: a repair goes on in their thread. */
export const codexBuilds = (e: FlowEngine, task: Task): Run[] => codexRuns(e, { task }).filter((x) => x.title !== REVIEW_TITLE);
export const REVIEW_TITLE = 'Codex 审查';

/** What it said before its report; one that only wrote the report has said it there. */
function resultLine(message: string): string {
  const said = message.replace(/```[\s\S]*$/, '').trim().split('\n')[0];
  const block = said ? null : parseFlowBlock(message);
  return block?.kind === 'report' ? block.items.map((x) => x.verify).filter(Boolean).join('；') : said;
}

export async function runCodex(e: FlowEngine, job: CodexTask): Promise<CodexResult> {
  const { task, train } = job;
  const exec = e.exec(job.project);
  let run = codexRuns(e, job).filter((x) => x.title === job.title && x.started_at >= job.block.started_at).at(-1) ?? e.createRun({
    project_id: job.project.id, session_id: task?.session_id ?? null, task_id: task?.id ?? null, train_id: train?.id ?? task?.train_id ?? null,
    kind: 'agent', agent: 'codex', title: job.title, status: 'waiting',
  });
  const id = `codex-${run.id}`;
  const session = run.session_id ? e.db.getSession(run.session_id) : null;
  const writing = job.sandbox === 'workspace-write';
  const abs = baselines.get(e) ?? new Map<string, Snapshot>();
  baselines.set(e, abs);
  if (run.status === 'waiting') {
    // Said and left at that: nobody else takes the work over.
    const problem = await e.codex.problem?.(exec);
    if (task && !e.ownsExecution([task.id])) return { do: 'wait' };
    if (problem) {
      e.setRun(run.id, { status: 'failed', summary: problem });
      return { do: 'stop', summary: problem };
    }
    // Starting the same id twice is harmless: its folder on the executor is the lock.
    const prompt = await job.prompt();
    if (task && !e.ownsExecution([task.id])) return { do: 'wait' };
    const relayOut = writing && session ? await e.ctx.outputFiles.root(session, true) : undefined;
    if (session && writing) {
      const before = await snapshot(exec, job.cwd).catch(() => null);
      if (before) abs.set(id, before);
    }
    if (task && !e.ownsExecution([task.id])) { abs.delete(id); return { do: 'wait' }; }
    await e.codex.start(exec, { id, cwd: job.cwd, prompt: relayOut ? withOutputNote(prompt) : prompt, relayOut, sandbox: job.sandbox,
      ...(job.resumeThread ? { resumeThread: job.resumeThread } : {}), ...(job.effort ? { effort: job.effort } : {}) });
    if (task && (!e.ownsExecution([task.id]) || e.store.getRun(run.id)?.status === 'interrupted')) return { do: 'wait' };
    run = e.setRun(run.id, { status: 'running', log_ref: detachedLogPath(id) });
  }
  let state;
  try { state = await e.codex.poll(exec, id); } catch (err) {
    if (err instanceof HostOfflineError) throw err;
    return { do: 'stop', summary: `读不到 Codex 的状态：${errorText(err)}` };
  }
  if (task && (!e.ownsExecution([task.id]) || e.store.getRun(run.id)?.status === 'interrupted')) return { do: 'wait' };
  // An exit can be retried in the same lane. A previously started job whose
  // directory was explicitly removed is different from an empty/missing log.
  if (state.state === 'unknown' && task && e.blockOf(task)?.kind === 'develop') {
    const proof = await exec(`D="$HOME/.relay/jobs/${id}"; B=$(dirname "$D")
[ -r "$B" ] && [ -x "$B" ] && [ ! -e "$D" ] && [ ! -L "$D" ] && echo @removed || true`);
    if (!e.ownsExecution([task.id]) || e.store.getRun(run.id)?.status === 'interrupted') return { do: 'wait' };
    if (proof.exitCode === 0 && proof.stdout.trim() === '@removed' && e.abandonLostTask(task.id)) return { do: 'wait' };
  }
  const { usage } = state;
  const over = state.state !== 'running';
  const interrupted = state.state === 'unknown' || (over && [129, 130, 137, 143].includes(state.exitCode ?? 0));
  const failed = over && (state.state === 'unknown' || state.exitCode !== 0 || !state.message);
  if (over && session) {
    const before = abs.get(id);
    abs.delete(id);
    if (before) await e.ctx.recordTurnFiles(session, job.cwd, before).catch(() => {});
    if (state.message) await registerReplyFiles(e.ctx, session, state.message).catch(() => {});
    if (writing) await e.ctx.outputFiles.scan(session);
  }
  const why = failed ? (state.error ?? (state.state === 'unknown' ? '任务不见了' : `退出码 ${state.exitCode}`)).slice(0, 600) : null;
  run = e.setRun(run.id, {
    log_ref: state.logRef, model: state.model, external_id: state.threadId, input_tokens: usage.input, cache_read_tokens: usage.cacheRead,
    cache_write_tokens: usage.cacheWrite, output_tokens: usage.output, requests: usage.requests,
    cost_usd: requestCostUsd(state.model, { input: usage.input, output: usage.output, cacheRead: usage.cacheRead, cacheWrite5m: usage.cacheWrite, cacheWrite1h: 0 }),
    ...(over && !run.ended_at ? { status: interrupted ? 'interrupted' as const : failed ? 'failed' as const : 'passed' as const, summary: (why ?? resultLine(state.message!)).slice(0, 200) || null } : {}),
  });
  if (interrupted && task) {
    e.pauseExecution(task, '独立 Codex 任务已停止，可重试', why ?? undefined);
    return { do: 'wait' };
  }
  if (!over) {
    e.later(e.pollJobsMs, () => (task ? e.kickLane(task.id) : e.kickTrain(train!.id)));
    return { do: 'wait' };
  }
  return failed ? { do: 'stop', summary: `Codex 没有跑完：${why}` } : { do: 'done', run, message: state.message! };
}
