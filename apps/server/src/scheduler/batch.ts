// Moves a batch through the steps before requirements are split. The program
// decides what starts, what waits and what comes next, and spends no tokens on
// it; a model only does the one thing it is given. Everything needed to go on is
// in the database: attempts, what they handed in, and receipts.

import {
  cellLabel,
  type Attempt, type Batch, type BatchChoice, type BatchStepView, type BatchView, type Definition, type PlanCell, type PlanGather, type PlanGroup, type PlanStep,
} from '@relay/shared';
import type { DefinitionStore } from '../db/definition-store.js';
import type { HostExec } from '../runners/detached.js';
import { arrived, dispatchText, runMark, sendMark, subagentOf, type Launch } from './chat-steps.js';
import { agentTypeName, prepareAgentTypes, type AgentType } from './lane-agents.js';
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
/** A message that arrived shows in the chat's record within moments. */
const CONFIRM_MS = 45_000;
/** After its turn ends, how long a chat may take to show the call it made. */
const GRACE_MS = 30_000;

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

  /** The chat is free again, or has something new in its record. */
  turnEnded(sessionId: string): void {
    for (const batch of this.store.listBatches({ sessionId, open: true })) void this.kick(batch.id);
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
      this.settleCards(batchId, stepId);
    });
    await this.kick(batchId);
  }

  cancel(batchId: string): void {
    this.open(batchId);
    this.store.setBatch(batchId, 'cancelled');
    this.settleCards(batchId);
  }

  /**
   * What a person picked for a step that has no result. Bound to the try it was
   * picked for, so that a second click, or an old card, does nothing more.
   */
  async choose(batchId: string, stepId: string, attempt: number, choice: BatchChoice): Promise<void> {
    await this.e.serial(`batch ${batchId}`, async () => {
      const batch = this.store.getBatch(batchId);
      const tried = this.store.listAttempts(batchId).find((x) => x.step_id === stepId && x.attempt === attempt);
      if (!batch || !tried) throw new Error('这一步没有这次尝试');
      const before = this.store.listReceipts(tried.id).find((x) => x.handoff === 'choice')?.detail;
      if (before === choice) return;
      if (before) throw new Error('这一次已经选过别的了');
      this.open(batchId);
      const row = this.row(batchId, stepId);
      if (row.last!.id !== tried.id) throw new Error('这一步后来又试过一次，看最新的那次');
      if (!this.choices(batch, stepId).includes(choice)) throw new Error('现在不能这样选');
      this.e.store.atomic(() => {
        this.store.addReceipt(tried.id, 'choice', null, choice);
        if (row.state === 'waiting') {
          this.store.addOutput(tried.id, 'error', this.waitingFor(batch, tried) ?? '没有做');
          this.store.endAttempt(tried.id, choice === 'skip' ? 'skipped' : 'interrupted');
        } else if (choice === 'skip') this.store.endAttempt(tried.id, 'skipped');
        if (choice !== 'skip') {
          const agent = choice === 'retry' ? tried.agent : tried.agent === 'codex' ? 'claude' : 'codex';
          this.store.addAttempt({ batch_id: batchId, step_id: stepId, attempt: tried.attempt + 1, agent, status: 'waiting' });
        }
        this.store.setBatch(batchId, 'running');
        this.settleCards(batchId, stepId);
      });
    });
    await this.kick(batchId);
  }

  private choices(batch: Batch, stepId: string): BatchChoice[] {
    if (batchOver(batch)) return [];
    const row = this.row(batch.id, stepId);
    const stuck = row.state === 'waiting' && row.last !== null && row.last.agent !== 'codex' && this.waitingFor(batch, row.last) !== null;
    if (row.state !== 'failed' && row.state !== 'interrupted' && !stuck) return [];
    const group = this.cells(batch).find((c): c is PlanGroup => c.kind === 'group' && c.steps.some((s) => s.id === stepId));
    // Going on without one needs another that has, or may still bring, a result.
    const others = group?.steps.filter((s) => s.on && s.id !== stepId).some((s) => ['passed', 'running', 'waiting'].includes(this.row(batch.id, s.id).state));
    return [...(stuck ? [] : ['retry' as const]), 'switch', ...(others ? ['skip' as const] : [])];
  }

  /** Why a try that has not ended is not getting on; null when it is. */
  private waitingFor(batch: Batch, attempt: Attempt): string | null {
    if (attempt.agent === 'codex' || (attempt.status !== 'waiting' && attempt.status !== 'running')) return null;
    const chat = batch.session_id ? this.e.db.getSession(batch.session_id) : null;
    if (!chat) return '源对话已经删除';
    if (attempt.status === 'waiting') return this.e.chatBlocker(chat);
    return chat.status === 'needs_you' ? '源对话在等你回答' : null;
  }

  // ---- Cards ----

  private cards(batchId: string, stepId?: string) {
    return this.e.db.listNeedsYou({ status: 'pending' }).filter((x) => x.payload.batchId === batchId && (!stepId || x.payload.stepId === stepId));
  }

  private settleCards(batchId: string, stepId?: string): void {
    for (const card of this.cards(batchId, stepId)) {
      const data = this.e.db.resolveNeedsYou(card.id, { decision: 'accept' }, 'resolved');
      if (data) this.e.ctx.sse.broadcast({ type: 'needs_you', data });
    }
  }

  private card(batch: Batch, title: string, payload: Record<string, unknown>): void {
    if (!batch.session_id || !this.e.db.getSession(batch.session_id)) return;
    const data = this.e.db.createNeedsYou({ session_id: batch.session_id, task_id: null, kind: 'blocked', title: title.slice(0, 200), payload: { batchId: batch.id, ...payload } });
    this.e.ctx.sse.broadcast({ type: 'needs_you', data });
  }

  /** Asks about a step that has no result, once for each try. */
  private askAbout(batch: Batch, stepId: string, label: string): void {
    const row = this.row(batch.id, stepId);
    const choices = this.choices(batch, stepId);
    if (!row.last || !choices.length) return;
    const why = this.output(row.last, 'error') ?? this.waitingFor(batch, row.last)!;
    // Only what does not pass by itself is worth a card.
    if (row.state === 'waiting' && !/归档|开不了|只有终端|删除/.test(why)) return;
    this.e.store.atomic(() => {
      if (!this.store.addReceipt(row.last!.id, 'asked').created) return;
      this.card(batch, `调研缺一份：${label}`, { reason: 'batch_step', stepId, attempt: row.last!.attempt, choices, detail: why });
    });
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
    for (const { last } of rows) {
      const work = last && this.cells(batch).flatMap((c) => (c.kind === 'group' ? [...c.steps, c.gather] : [c])).find((x) => x.id === last.step_id);
      if (work) this.askAbout(batch, work.id, 'kind' in work ? cellLabel(work) : '汇总');
    }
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
    // Codex is started first and does not wait for the chat.
    const toSend: Array<{ work: Work; attempt: Attempt }> = [];
    await Promise.all(works.map(async (work) => {
      const { last, state } = this.row(batch.id, work.id);
      if (state !== 'waiting' && state !== 'running') return;
      const worker: Worker = last!.agent === 'codex' ? 'codex' : 'claude';
      if (worker === 'codex') await this.codex(batch, work, last!);
      else if (this.store.listReceipts(last!.id).some((x) => x.handoff === 'sending')) await this.collect(batch, work, last!);
      else toSend.push({ work, attempt: last! });
    }));
    if (toSend.length) await this.send(batch, toSend);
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

  // ---- Claude: a read-only subagent of the person's own chat ----

  private typeOf(step: Work['step']): AgentType {
    return { readOnly: true, ...(step.model && step.model !== 'same' ? { model: step.model } : {}) };
  }

  /** One message for everything that is to start, so that it starts together. */
  private async send(batch: Batch, list: Array<{ work: Work; attempt: Attempt }>): Promise<void> {
    const chat = batch.session_id ? this.e.db.getSession(batch.session_id) : null;
    if (!chat) return;
    // Said by the view; nobody else takes it over. Looked at again, for a chat frees up without telling.
    if (this.e.chatBlocker(chat)) { this.e.later(this.e.pollJobsMs, () => this.kick(batch.id)); return; }
    const project = this.e.project(batch.project_id);
    const exec = this.exec(batch);
    try {
      await prepareAgentTypes(exec, list.map((x) => this.typeOf(x.work.step)), { host: project.remote_host_id ?? '', noticeMs: this.e.typeNoticeMs });
    } catch (err) {
      if (err instanceof HostOfflineError) throw err;
      for (const x of list) this.fail(batch, x.attempt, errorText(err));
      return;
    }
    const launches: Launch[] = await Promise.all(list.map(async ({ work, attempt }) => ({
      attemptId: attempt.id, label: work.label, type: agentTypeName(this.typeOf(work.step)), effort: work.step.effort,
      file: await writeMaterial(exec, batch.id, `${work.id}-${attempt.attempt}-task.md`, await work.text()),
    })));
    await this.e.handOver(chat.id, async (session) => {
      if (batchOver(this.store.getBatch(batch.id)!)) return;
      // Written before it goes: after a restart the record says whether it arrived, and it is never sent twice.
      this.e.store.atomic(() => {
        for (const { attempt } of list) {
          this.store.addReceipt(attempt.id, 'sending', session.id, sendMark(list[0].attempt.id));
          this.store.beginAttempt(attempt.id);
        }
      });
      try {
        await this.e.ctx.deliver(session, dispatchText(launches), { batch: batch.id });
      } catch (err) {
        for (const { attempt } of list) this.fail(batch, attempt, `消息没能送进对话：${errorText(err)}。到终端看一眼；确认没送到再点重试，不会自动重发`);
      }
    });
    this.e.later(this.e.pollJobsMs, () => this.kick(batch.id));
  }

  private async collect(batch: Batch, work: Work, attempt: Attempt): Promise<void> {
    const chat = batch.session_id ? this.e.db.getSession(batch.session_id) : null;
    if (!chat?.claude_session_id) return this.fail(batch, attempt, '派给它的对话已经不在了');
    const exec = this.exec(batch);
    const receipts = this.store.listReceipts(attempt.id);
    const sent = receipts.find((x) => x.handoff === 'sending')!;
    const delivered = receipts.find((x) => x.handoff === 'delivered');
    const found = await subagentOf(exec, chat.claude_session_id, runMark(attempt.id), agentTypeName(this.typeOf(work.step)));
    if (!delivered) {
      if (found.state !== 'none' || await arrived(exec, chat.claude_session_id, sent.detail!)) {
        this.store.addReceipt(attempt.id, 'delivered', chat.id);
      } else if (Date.now() - sent.created_at > (this.e.confirmMs ?? CONFIRM_MS)) {
        return this.fail(batch, attempt, '对话记录里没有这条消息，可能粘贴了没有回车。到终端看一眼；确认没送到再点重试，不会自动重发');
      }
    }
    if (found.state === 'passed') return this.pass(batch, work, attempt, found.result);
    if (found.state === 'failed') return this.fail(batch, attempt, found.why);
    // Subagents live inside the chat's process.
    if (chat.archived || ['interrupted', 'error', 'done'].includes(chat.status)) {
      return this.fail(batch, attempt, chat.archived ? '对话归档了，子代理没有做完' : '对话中断了，子代理没有做完');
    }
    if (found.state === 'none' && delivered && chat.status === 'idle' && Date.now() - delivered.created_at > (this.e.graceMs ?? GRACE_MS)) {
      return this.fail(batch, attempt, '对话这一轮结束了也没有开子代理');
    }
    this.e.later(this.e.pollJobsMs, () => this.kick(batch.id));
  }

  private async pass(batch: Batch, work: Work, attempt: Attempt, text: string): Promise<void> {
    const result = `${work.prefix ?? ''}${clip(text)}`;
    // Where the view says it is, and where the next step reads it.
    await writeMaterial(this.exec(batch), batch.id, `${work.id}-${attempt.attempt}.md`, result);
    if (batchOver(this.store.getBatch(batch.id)!)) return;
    this.e.store.atomic(() => {
      this.store.addOutput(attempt.id, 'result', result);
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
        waiting: row.last && !batchOver(batch) ? this.waitingFor(batch, row.last) : null, choices: this.choices(batch, id),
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
