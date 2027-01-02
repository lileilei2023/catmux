// Moves a batch through the steps before requirements are split. The program
// decides what starts, what waits and what comes next, and spends no tokens on
// it; a model only does the one thing it is given. Everything needed to go on is
// in the database: attempts, what they handed in, and receipts.

import {
  cellLabel,
  type Attempt, type Batch, type BatchStepView, type BatchView, type Definition, type PlanCell, type PlanGather, type PlanGroup, type PlanStep,
} from '@relay/shared';
import type { DefinitionStore } from '../db/definition-store.js';
import type { HostExec } from '../runners/detached.js';
import { errorText, HostOfflineError, type FlowEngine } from './engine.js';
import { clip, differencesOf, missingNote, writeMaterial } from './outputs.js';
import { batchOver, readyToGather, settleRow, type Row } from './settle-row.js';
import { agentOf, askText, labelOf, workerOf, type Worker } from './steps/ask.js';
import { gatherText } from './steps/gather.js';

/** The tries of one step, with the text each is given when it starts. */
interface Work {
  id: string;
  label: string;
  worker: Worker;
  step: PlanStep | PlanGather;
  text: () => Promise<string>;
  /** Written in front of the result. */
  prefix?: string;
}

const RETRY_MS = 30_000;

export class Batches {
  constructor(private readonly e: FlowEngine) {}

  private get store(): DefinitionStore { return this.e.store.definitions; }

  /** Take up the batches that were under way. */
  start(): void {
    for (const batch of this.store.listBatches({ open: true })) void this.kick(batch.id);
  }

  kick(batchId: string): Promise<void> {
    if (this.e.stopped) return Promise.resolve();
    return this.e.serial(`batch ${batchId}`, async () => {
      if (this.e.stopped) return;
      try { await this.walk(batchId); } catch (err) {
        if (this.e.stopped) return;
        // The executor is out of reach: nothing is decided, look again.
        console.warn(`[relay-server] batch ${batchId}:`, errorText(err));
        this.e.later(err instanceof HostOfflineError ? RETRY_MS : this.e.pollJobsMs, () => this.kick(batchId));
      }
    });
  }

  /** The definition is copied into the batch: a change to it later is for the next one. */
  create(projectId: string, sessionId: string | null, definition: Definition, task: { request: string; brief?: string | null }): Batch {
    const batch = this.e.store.atomic(() => {
      const made = this.store.createBatch(projectId, sessionId, definition);
      const { attempt } = this.store.addAttempt({ batch_id: made.id, step_id: 'task', attempt: 1, status: 'passed' });
      this.store.addOutput(attempt.id, 'request', task.request);
      if (task.brief) this.store.addOutput(attempt.id, 'brief', task.brief);
      return made;
    });
    void this.kick(batch.id);
    return batch;
  }

  /** Runs the gathering, or a step that failed, once more; the others keep what they have. */
  async retry(batchId: string, stepId: string): Promise<void> {
    await this.e.serial(`batch ${batchId}`, async () => {
      const batch = this.open(batchId);
      const row = this.row(batchId, stepId);
      if (!row.last || row.state === 'running' || row.state === 'waiting') throw new Error('这一步还没有结束，不用重试');
      // What came after it was made from the old result; only the gathering has nothing after it to redo yet.
      if (row.state === 'passed' && !this.isLastPassed(batch, stepId)) throw new Error('后面的步骤已经用过这份结果，不能只重做这一步');
      this.store.addAttempt({ batch_id: batchId, step_id: stepId, attempt: row.last.attempt + 1, agent: row.last.agent, status: 'waiting' });
      this.store.setBatch(batchId, 'running');
    });
    await this.kick(batchId);
  }

  cancel(batchId: string): void {
    this.open(batchId);
    this.store.setBatch(batchId, 'cancelled');
  }

  private open(batchId: string): Batch {
    const batch = this.store.getBatch(batchId);
    if (!batch) throw new Error('这一批不存在');
    if (batchOver(batch)) throw new Error('这一批已经结束');
    return batch;
  }

  private cells(batch: Batch): PlanCell[] {
    return batch.content.plan.filter((x) => x.on);
  }

  private row(batchId: string, stepId: string): Row {
    return settleRow(this.store.listAttempts(batchId), stepId, (id) => this.store.listReceipts(id));
  }

  /** No step after this one has been tried. */
  private isLastPassed(batch: Batch, stepId: string): boolean {
    const order = this.cells(batch).flatMap((c) => (c.kind === 'group' ? [...c.steps.map((s) => s.id), c.gather.id] : [c.id]));
    const tried = new Set(this.store.listAttempts(batch.id).map((x) => x.step_id));
    return order.slice(order.indexOf(stepId) + 1).every((id) => !tried.has(id));
  }

  private output(attempt: Attempt | null, kind: string): string | null {
    return (attempt && this.store.listOutputs(attempt.id).find((x) => x.kind === kind)?.content) ?? null;
  }

  private task(batch: Batch): { request: string; brief: string | null } {
    const own = this.row(batch.id, 'task').last;
    return { request: this.output(own, 'request') ?? '', brief: this.output(own, 'brief') };
  }

  private exec(batch: Batch): HostExec { return this.e.exec(this.e.project(batch.project_id)); }

  // ---- Walking ----

  private async walk(batchId: string): Promise<void> {
    const batch = this.store.getBatch(batchId);
    if (!batch || batchOver(batch)) return;
    /** The result of the last step that had one, which the next one is given. */
    let earlier: { step: string; text: string } | null = null;
    for (const cell of this.cells(batch)) {
      if (cell.kind === 'group') {
        const out: { step: string; text: string } | null = await this.group(batch, cell, earlier);
        if (!out) return;
        earlier = out;
      } else if (cell.kind === 'ask') {
        const [row] = await this.advance(batch, [this.askWork(batch, cell, earlier)]);
        if (row.state !== 'passed' && row.state !== 'skipped') return this.rest(batch, [row]);
        if (row.state === 'passed') earlier = { step: cell.id, text: this.output(row.last, 'result')! };
      } else {
        // Waiting for the person and splitting come after the results are in.
        return this.store.setBatch(batchId, 'waiting');
      }
    }
    this.store.setBatch(batchId, 'done');
  }

  /** Side by side; gathered once, when every one of them is in. */
  private async group(batch: Batch, cell: PlanGroup, earlier: { step: string; text: string } | null): Promise<{ step: string; text: string } | null> {
    const steps = cell.steps.filter((x) => x.on);
    const rows = await this.advance(batch, steps.map((s) => this.askWork(batch, s, earlier)));
    if (!readyToGather(rows)) { this.rest(batch, rows); return null; }
    const missing = steps.flatMap((s, i) => (rows[i].state === 'skipped' ? [{ name: labelOf(s), why: this.output(rows[i].last, 'error') ?? '没有结果' }] : []));
    const [row] = await this.advance(batch, [{
      id: cell.gather.id, label: '汇总', worker: workerOf(cell.gather), step: cell.gather, prefix: missingNote(missing),
      text: async () => {
        const exec = this.exec(batch);
        const results = await Promise.all(steps.flatMap((s, i) => (rows[i].state === 'passed'
          ? [writeMaterial(exec, batch.id, `${s.id}-${rows[i].last!.attempt}.md`, this.output(rows[i].last, 'result')!).then((file) => ({ name: labelOf(s), file }))] : [])));
        return gatherText({ ...this.task(batch), results, missing, prompt: cell.gather.prompt });
      },
    }]);
    if (row.state !== 'passed') { this.rest(batch, [row]); return null; }
    return { step: cell.gather.id, text: this.output(row.last, 'result')! };
  }

  private askWork(batch: Batch, step: PlanStep, earlier: { step: string; text: string } | null): Work {
    return {
      id: step.id, label: labelOf(step), worker: workerOf(step), step,
      text: async () => askText({
        batch, label: labelOf(step), ...this.task(batch), prompt: step.prompt,
        earlier: earlier ? await writeMaterial(this.exec(batch), batch.id, `${earlier.step}.md`, earlier.text) : null,
      }),
    };
  }

  /** waiting while something is on its way or needs a person, running otherwise. */
  private rest(batch: Batch, rows: Row[]): void {
    const now = this.store.getBatch(batch.id)!;
    if (batchOver(now)) return;
    const status = rows.some((x) => x.state === 'running') ? 'running' : 'waiting';
    if (now.status !== status) this.store.setBatch(batch.id, status);
  }

  /** Gives each of these steps its first try, starts what is not started and takes in what has ended. */
  private async advance(batch: Batch, works: Work[]): Promise<Row[]> {
    for (const work of works) {
      if (this.row(batch.id, work.id).state !== 'todo') continue;
      this.store.addAttempt({ batch_id: batch.id, step_id: work.id, attempt: 1, agent: agentOf(work.worker), status: 'waiting' });
    }
    await Promise.all(works.map(async (work) => {
      const { last, state } = this.row(batch.id, work.id);
      if (state !== 'waiting' && state !== 'running') return;
      const worker: Worker = last!.agent === 'codex' ? 'codex' : 'claude';
      if (worker === 'codex') await this.codex(batch, work, last!);
      else this.fail(batch, last!, '这一步要 Claude 做，现在还派不出去');
    }));
    return works.map((x) => this.row(batch.id, x.id));
  }

  // ---- Codex: Saidone starts it itself, whatever the chat is doing ----

  private async codex(batch: Batch, work: Work, attempt: Attempt): Promise<void> {
    const project = this.e.project(batch.project_id);
    const exec = this.exec(batch);
    const id = `plan-${attempt.id}`;
    if (!this.store.listReceipts(attempt.id).some((x) => x.handoff === 'delivered')) {
      const problem = await this.e.codex.problem?.(exec);
      if (problem) return this.fail(batch, attempt, problem);
      // The same id is never started twice, so this may be done again after a restart.
      await this.e.codex.start(exec, { id, cwd: project.cwd, prompt: await work.text(), sandbox: 'read-only',
        ...(work.step.codexEffort === 'low' || work.step.codexEffort === 'medium' || work.step.codexEffort === 'high' ? { effort: work.step.codexEffort } : {}) });
      this.store.addReceipt(attempt.id, 'delivered', null, id);
      this.store.beginAttempt(attempt.id);
    }
    const state = await this.e.codex.poll(exec, id);
    if (state.state === 'running') { this.e.later(this.e.pollJobsMs, () => this.kick(batch.id)); return; }
    if (state.state === 'exited' && state.exitCode === 0 && state.message) return this.pass(batch, work, attempt, state.message);
    this.fail(batch, attempt, `Codex 没有跑完：${(state.error ?? (state.state === 'unknown' ? '任务不见了' : `退出码 ${state.exitCode}`)).slice(0, 600)}`);
  }

  private pass(batch: Batch, work: Work, attempt: Attempt, text: string): void {
    if (batchOver(this.store.getBatch(batch.id)!)) return;
    this.e.store.atomic(() => {
      this.store.addOutput(attempt.id, 'result', `${work.prefix ?? ''}${clip(text)}`);
      this.store.endAttempt(attempt.id, 'passed');
    });
  }

  private fail(batch: Batch, attempt: Attempt, why: string): void {
    if (batchOver(this.store.getBatch(batch.id)!)) return;
    this.e.store.atomic(() => {
      this.store.addOutput(attempt.id, 'error', why);
      this.store.endAttempt(attempt.id, 'failed');
    });
  }

  // ---- What the API shows ----

  view(batchId: string): BatchView | null {
    const batch = this.store.getBatch(batchId);
    if (!batch) return null;
    const attempts = this.store.listAttempts(batchId);
    const step = (id: string, kind: BatchStepView['kind'], group: string | null, label: string): BatchStepView => {
      const mine = attempts.filter((x) => x.step_id === id);
      const row = settleRow(attempts, id, (x) => this.store.listReceipts(x));
      return {
        id, kind, group, label, state: row.state,
        differences: kind === 'gather' ? differencesOf(this.output(row.last, 'result') ?? '') : null,
        attempts: mine.map((a) => ({
          id: a.id, attempt: a.attempt, agent: a.agent, status: a.status, started_at: a.started_at, ended_at: a.ended_at,
          result: this.output(a, 'result'), error: this.output(a, 'error'),
          file: this.output(a, 'result') ? `~/.relay/batches/${batchId}/${id}-${a.attempt}.md` : null,
        })),
      };
    };
    const steps = this.cells(batch).flatMap((c) => (c.kind === 'group'
      ? [...c.steps.filter((s) => s.on).map((s) => step(s.id, s.kind as BatchStepView['kind'], c.id, labelOf(s))), step(c.gather.id, 'gather', c.id, '汇总')]
      : [step(c.id, c.kind, null, cellLabel(c))]));
    const { id, project_id, session_id, status, created_at, updated_at } = batch;
    return { id, project_id, session_id, status, ...this.task(batch), steps, created_at, updated_at };
  }
}
