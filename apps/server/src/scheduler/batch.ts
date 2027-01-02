// Moves a batch through the steps before requirements are split. The program
// decides what starts, what waits and what comes next, and spends no tokens on
// it; a model only does the one thing it is given. Everything needed to go on is
// in the database: attempts, what they handed in, and receipts.

import {
  cellLabel, isCodexModel, laneHelper, splitText, parseFlowBlock,
  type Attempt, type Batch, type BatchChoice, type BatchStepView, type BatchView, type Pipeline, type PlanCell, type PlanGather, type PlanGroup, type PlanStep,
  type Item, type LaneEffort, type NeedsYouItem, type PlannedItem, type Project, type Session, type Task,
} from '@relay/shared';
import type { DefinitionStore } from '../db/definition-store.js';
import type { HostExec } from '../runners/detached.js';
import { arrived, dispatchText, runMark, sendMark, subagentOf, type Launch } from './chat-steps.js';
import { agentTypeName, prepareAgentTypes, TYPE_NOT_FOUND, type AgentType } from './lane-agents.js';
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
/** The part of a plan a lane is given in its brief; the file has all of it. */
const PLAN_IN_BRIEF = 12_000;

/** The result of a step, as the ones after it are given it. */
interface Earlier { step: string; attempt: string; text: string; /** What the user calls it, when it was gathered. */ name?: string }
/** What a gathering is called in the progress and on its cards. */
const gatherLabel = (gather: PlanGather): string => gather.name?.trim() || '汇总';
/** A message that arrived shows in the chat's record within moments. */
const CONFIRM_MS = 45_000;
/**
 * How long an idle chat must have shown nothing before it counts as done without doing what was asked. A turn
 * that was already ending when the message went in reads as idle while the message is being worked on.
 */
const GRACE_MS = 2 * 60_000;

export class Batches {
  constructor(private readonly e: FlowEngine) {
    e.store.definitions.changed = (id) => { if (!e.ctx.isClosed) e.ctx.sse.broadcast({ type: 'batch', data: { id } }); };
  }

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

  /** The pipeline's steps are copied into the batch: a change to it later is for the next one. */
  create(projectId: string, sessionId: string | null, pipeline: Pipeline, task: { request: string; brief?: string | null; event?: number }): Batch {
    const batch = this.e.store.atomic(() => {
      const made = this.store.createBatch(projectId, sessionId, pipeline);
      const { attempt } = this.store.addAttempt({ batch_id: made.id, step_id: 'task', attempt: 1, status: 'passed' });
      this.store.addOutput(attempt.id, 'request', task.request);
      if (task.brief) this.store.addOutput(attempt.id, 'brief', task.brief);
      if (task.event != null) this.store.addOutput(attempt.id, 'event', String(task.event));
      return made;
    });
    void this.kick(batch.id);
    return batch;
  }

  // ---- From the chat, and back to it ----

  private said(sessionId: string) {
    return this.e.db.listEvents(sessionId, { limit: 500 }).filter((x) => x.kind === 'user' && !x.payload.relay);
  }

  /**
   * The chat answered that a change is wanted. Only a message that went out
   * under such a pipeline counts; one batch for each message.
   */
  fromBrief(sessionId: string, written: string): void {
    const session = this.e.db.getSession(sessionId);
    if (!session) return;
    const said = this.said(sessionId);
    const last = said.at(-1);
    if (last?.payload.research !== true) return;
    const pipeline = this.e.store.pipelineFor(this.e.project(session.project_id));
    if (!pipeline.plan.some((x) => x.on)) return;
    const mine = this.store.listBatches({ sessionId });
    if (mine.some((x) => this.output(this.row(x.id, 'task').last, 'event') === String(last.id))) return;
    if (mine.some((x) => !batchOver(x))) {
      this.e.note(sessionId, '上一批调研还没走完，这条没有另开一批。要换题目，先取消上一批再发。', 'warn');
      return;
    }
    // A new conversation has nothing to sum up: the words themselves are the task.
    const brief = said.length > 1 ? written || null : null;
    this.create(session.project_id, sessionId, pipeline, { request: String(last.payload.text), brief, event: last.id });
    this.e.note(sessionId, '开始调研。结果汇总好以后会出一张计划卡片，点头后才拆需求。', 'info', brief ?? undefined);
  }

  /** A list of requirements now would jump over the steps before it. */
  skips(sessionId: string): boolean {
    if (this.splitting(sessionId)) return false;
    return this.said(sessionId).at(-1)?.payload.research === true || this.store.listBatches({ sessionId, open: true }).length > 0;
  }

  /** Nothing new from the chat since, for long enough. */
  private quietSince(sessionId: string, since: number): boolean {
    const last = this.e.db.listEvents(sessionId, { limit: 1 }).at(-1)?.created_at ?? 0;
    return Date.now() - Math.max(since, last) > (this.e.graceMs ?? GRACE_MS);
  }

  /**
   * The batch of this chat that has asked it to split, and has not had the answer. One that was given up on
   * still takes it: the list that arrives late is the one the person nodded at.
   */
  private splitting(sessionId: string): { batch: Batch; attempt: Attempt; step: string } | null {
    for (const batch of this.store.listBatches({ sessionId, open: true })) {
      const step = this.cells(batch).find((x) => x.kind === 'split');
      const attempt = step && this.row(batch.id, step.id).last;
      const asked = attempt && (attempt.status === 'running' || attempt.status === 'failed') && this.store.listReceipts(attempt.id).some((x) => x.handoff === 'sending');
      if (asked) return { batch, attempt, step: step.id };
    }
    return null;
  }

  /**
   * Records the requirements and starts their lanes, together with the mark
   * that this was done: a restart before or after finds one or the other, never
   * half. null when no batch of this chat asked.
   */
  register(sessionId: string, planned: PlannedItem[]): { items: Item[]; tasks: Task[]; known: Item[] } | null {
    const found = this.splitting(sessionId);
    const session = this.e.db.getSession(sessionId);
    if (!found || !session) return null;
    const { batch, attempt } = found;
    const plan = this.output(attempt, 'plan') ?? '';
    const { content } = batch;
    const detail = `计划（用户已经点头）：\n${plan.length > PLAN_IN_BRIEF ? `${plan.slice(0, PLAN_IN_BRIEF)}\n（后面省略，全文见 ${this.output(attempt, 'file')}）` : plan}`;
    const done = this.e.store.atomic(() => {
      const made = this.e.register(session, planned, {
        // As the batch began: a pipeline without a train has none, whatever the project used before.
        pipeline: { id: batch.definition_id, name: this.e.store.getPipeline(batch.definition_id)?.name ?? '流水线', lane: content.lane, train: content.train },
        detail,
      });
      this.store.addReceipt(attempt.id, 'registered', sessionId);
      this.store.endAttempt(attempt.id, 'passed');
      this.store.setBatch(batch.id, 'done');
      return made;
    });
    this.settleCards(batch.id);
    return done;
  }

  /** The button on a plan's card. It stands for the plan it showed and no other. */
  async approve(card: NeedsYouItem): Promise<void> {
    const { batchId, stepId, attempt, version } = card.payload as { batchId: string; stepId: string; attempt: number; version: string };
    await this.e.serial(`batch ${batchId}`, async () => {
      const batch = this.open(batchId);
      const tried = this.store.listAttempts(batchId).find((x) => x.step_id === stepId && x.attempt === attempt);
      const row = this.row(batchId, stepId);
      if (!tried || row.last?.id !== tried.id || tried.status !== 'waiting' || this.planBefore(batch, stepId) !== version) {
        throw new Error('计划已经换了新版本，这张卡片不再有效');
      }
      this.e.store.atomic(() => {
        this.store.addReceipt(tried.id, 'approved', batch.session_id);
        this.store.endAttempt(tried.id, 'passed');
        this.store.setBatch(batchId, 'running');
        this.settleCards(batchId, stepId);
      });
    });
    await this.kick(batchId);
  }

  /** The try whose result is the plan a wait stands before, as things are now. */
  private planBefore(batch: Batch, stepId: string): string | null {
    let version: string | null = null;
    for (const cell of this.cells(batch)) {
      if (cell.id === stepId) break;
      if (cell.kind !== 'ask' && cell.kind !== 'group') continue;
      const row = this.row(batch.id, cell.kind === 'group' ? cell.gather.id : cell.id);
      if (row.state === 'skipped') continue;
      version = row.state === 'passed' ? row.last!.id : 'pending';
    }
    return version ?? 'request';
  }

  /** Runs the gathering, or a step that failed, once more; the others keep what they have. */
  async retry(batchId: string, stepId: string): Promise<void> {
    await this.e.serial(`batch ${batchId}`, async () => {
      const batch = this.open(batchId);
      const row = this.row(batchId, stepId);
      if (!row.last || row.state === 'running' || row.state === 'waiting') throw new Error('这一步还没有结束，不用重试');
      // What came after it was made from the old result. A card to nod at is simply made anew.
      if (row.state === 'passed' && !this.isLastPassed(batch, stepId)) throw new Error('后面的步骤已经用过这份结果，不能只重做这一步');
      this.store.addAttempt({ batch_id: batchId, step_id: stepId, attempt: row.last.attempt + 1, agent: row.last.agent, status: 'waiting' });
      this.store.setBatch(batchId, 'running');
      this.settleCards(batchId, stepId);
      for (const wait of this.cells(batch)) if (wait.kind === 'wait') this.settleCards(batchId, wait.id, 'dismissed');
    });
    await this.kick(batchId);
  }

  cancel(batchId: string): void {
    this.open(batchId);
    this.store.setBatch(batchId, 'cancelled');
    this.settleCards(batchId, undefined, 'dismissed');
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
    if (this.cells(batch).find((c) => c.id === stepId)?.kind === 'split') return row.state === 'failed' ? ['retry'] : [];
    if (this.cells(batch).find((c) => c.id === stepId)?.kind === 'wait') return [];
    if (row.state !== 'failed' && row.state !== 'interrupted' && !stuck) return [];
    const group = this.cells(batch).find((c): c is PlanGroup => c.kind === 'group' && c.steps.some((s) => s.id === stepId));
    // Going on without one needs another that has, or may still bring, a result.
    const others = group?.steps.filter((s) => s.on && s.id !== stepId).some((s) => ['passed', 'running', 'waiting'].includes(this.row(batch.id, s.id).state));
    return [...(stuck ? [] : ['retry' as const]), 'switch', ...(others ? ['skip' as const] : [])];
  }

  /** Why a try that has not ended is not getting on; null when it is. */
  private waitingFor(batch: Batch, attempt: Attempt): string | null {
    const kind = this.cells(batch).find((x) => x.id === attempt.step_id)?.kind;
    if (kind === 'wait') return attempt.status === 'waiting' ? '等你在计划卡片上点头' : null;
    if (kind === 'split' && attempt.status === 'waiting') {
      const own = batch.session_id ? this.e.db.getSession(batch.session_id) : null;
      return own ? this.e.chatBlocker(own, false) : '源对话已经删除';
    }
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

  /** dismissed: overtaken by something newer, so that a click on it is refused. */
  private settleCards(batchId: string, stepId?: string, status: 'resolved' | 'dismissed' = 'resolved'): void {
    for (const card of this.cards(batchId, stepId)) {
      const data = this.e.db.resolveNeedsYou(card.id, { decision: status === 'resolved' ? 'accept' : 'dismiss' }, status);
      if (data) this.e.ctx.sse.broadcast({ type: 'needs_you', data });
    }
  }

  private card(batch: Batch, title: string, payload: Record<string, unknown>, kind: 'blocked' | 'review' = 'blocked'): void {
    if (!batch.session_id || !this.e.db.getSession(batch.session_id)) return;
    const data = this.e.db.createNeedsYou({ session_id: batch.session_id, task_id: null, kind, title: title.slice(0, 200), payload: { batchId: batch.id, ...payload } });
    this.e.ctx.sse.broadcast({ type: 'needs_you', data });
  }

  /** Asks about a step that has no result, once for each try. */
  private askAbout(batch: Batch, stepId: string, label: string): void {
    const row = this.row(batch.id, stepId);
    const choices = this.choices(batch, stepId);
    if (!row.last || !choices.length) return;
    const why = this.output(row.last, 'error') ?? this.waitingFor(batch, row.last)!;
    // A gathering stands inside its group and has no kind of its own.
    const kind = this.cells(batch).some((x) => x.kind === 'group' && x.gather.id === stepId) ? 'gather' : this.cells(batch).find((x) => x.id === stepId)?.kind;
    // Only what does not pass by itself is worth a card.
    if (row.state === 'waiting' && !/归档|开不了|只有终端|删除/.test(why)) return;
    this.e.store.atomic(() => {
      if (!this.store.addReceipt(row.last!.id, 'asked').created) return;
      this.card(batch, kind === 'split' || kind === 'gather' ? `「${label}」没有成功` : `调研缺一份：${label}`, { reason: 'batch_step', stepId, attempt: row.last!.attempt, choices, detail: why });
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
    const waits = new Set(this.cells(batch).filter((c) => c.kind === 'wait').map((c) => c.id));
    return order.slice(order.indexOf(stepId) + 1).every((id) => !tried.has(id) || waits.has(id));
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
    let earlier: Earlier | null = null;
    for (const cell of this.cells(batch)) {
      if (cell.kind === 'group') {
        const out: Earlier | null = await this.group(batch, cell, earlier);
        if (!out) return;
        earlier = out;
      } else if (cell.kind === 'ask') {
        const [row] = await this.advance(batch, [this.askWork(batch, cell, earlier)]);
        if (row.state !== 'passed' && row.state !== 'skipped') return this.rest(batch, [row]);
        if (row.state === 'passed') earlier = { step: cell.id, attempt: row.last!.id, text: this.output(row.last, 'result')! };
      } else if (cell.kind === 'wait') {
        if (!this.waited(batch, cell, earlier)) return this.store.setBatch(batchId, 'waiting');
      } else return this.split(batch, cell, earlier);
    }
    this.store.setBatch(batchId, 'done');
  }

  /** Whether the person has nodded at this version of the plan; shows it to them when they have not been asked. */
  private waited(batch: Batch, cell: PlanStep, earlier: Earlier | null): boolean {
    const version = earlier?.attempt ?? 'request';
    let { last } = this.row(batch.id, cell.id);
    if (!last || this.output(last, 'source') !== version) {
      this.settleCards(batch.id, cell.id, 'dismissed');
      const plan = earlier?.text ?? this.task(batch).request;
      last = this.e.store.atomic(() => {
        const { attempt } = this.store.addAttempt({ batch_id: batch.id, step_id: cell.id, attempt: (last?.attempt ?? 0) + 1, status: 'waiting' });
        this.store.addOutput(attempt.id, 'source', version);
        this.store.addOutput(attempt.id, 'plan', plan);
        return attempt;
      });
    }
    if (last.status === 'passed') return true;
    const attempt = last;
    if (batch.session_id && this.e.db.getSession(batch.session_id)) {
      this.e.store.atomic(() => {
        if (!this.store.addReceipt(attempt.id, 'asked').created) return;
        const shown = this.output(attempt, 'plan')!;
        const differences = differencesOf(shown);
        // Written in front by the program when a result was left out.
        const missing = shown.startsWith('> 缺少：') ? shown.slice(2, shown.indexOf('\n')) : null;
        this.card(batch, `${cellLabel(cell)}：看一下${earlier?.name ? `「${earlier.name}」` : '计划'}，点「确认计划」才拆需求`, {
          reason: 'batch_approve', stepId: cell.id, attempt: attempt.attempt, version,
          plan: shown, differences, missing, prompt: cell.prompt?.trim() || null,
          detail: [cell.prompt, this.output(attempt, 'plan'), differences ? `分歧：\n${differences}` : '', '忽略这张卡片＝这一批不做了。'].filter(Boolean).join('\n\n'),
        }, 'review');
      });
    }
    return false;
  }

  /** Has the chat split the plan into requirements. Its answer comes in through `register`. */
  private async split(batch: Batch, cell: PlanStep, earlier: Earlier | null): Promise<void> {
    if (this.row(batch.id, cell.id).state === 'todo') this.store.addAttempt({ batch_id: batch.id, step_id: cell.id, attempt: 1, status: 'waiting' });
    const { last, state } = this.row(batch.id, cell.id);
    const attempt = last!;
    if (state === 'passed') return this.store.setBatch(batch.id, 'done');
    if (state !== 'waiting' && state !== 'running') return this.rest(batch, [{ last, state }]);
    const chat = batch.session_id ? this.e.db.getSession(batch.session_id) : null;
    if (!chat) { this.fail(batch, attempt, '源对话已经删除，没法拆需求'); return this.store.setBatch(batch.id, 'waiting'); }
    const claude = (chat.agent_cli ?? 'claude') === 'claude' && chat.runner_mode === 'native';
    const sent = this.store.listReceipts(attempt.id).find((x) => x.handoff === 'sending');
    if (!sent) {
      const plan = earlier?.text ?? this.task(batch).request;
      const file = await writeMaterial(this.exec(batch), batch.id, `plan-${attempt.attempt}.md`, plan);
      await this.e.handOver(chat.id, async (session) => {
        if (batchOver(this.store.getBatch(batch.id)!)) return;
        this.e.store.atomic(() => {
          this.store.addOutput(attempt.id, 'plan', plan);
          this.store.addOutput(attempt.id, 'file', file);
          this.store.addReceipt(attempt.id, 'sending', session.id, sendMark(attempt.id));
          this.store.beginAttempt(attempt.id);
        });
        try {
          await this.e.ctx.deliver(session, `${splitText(file, session.agent_cli, cell.prompt)}\n${sendMark(attempt.id)}`, { batch: batch.id });
        } catch (err) {
          this.fail(batch, attempt, `消息没能送进对话：${errorText(err)}。到终端看一眼；确认没送到再点重试，不会自动重发`);
        }
      }, false);
      this.e.later(this.e.pollJobsMs, () => this.kick(batch.id));
      return this.rest(batch, [this.row(batch.id, cell.id)]);
    }

    const idle = !['running', 'needs_you'].includes(chat.status);
    // The reply may have come while Saidone was away, so that nobody registered it.
    const events = this.e.db.listEvents(chat.id, { limit: 500 });
    const from = events.findIndex((x) => x.kind === 'user' && String(x.payload.text ?? '').includes(sent.detail!));
    const replied = from >= 0 ? events.slice(from + 1).filter((x) => x.kind === 'assistant' && !x.parent_tool_use_id).map((x) => parseFlowBlock(String(x.payload.text ?? ''))).find((x) => x?.kind === 'plan') : undefined;
    if (replied?.kind === 'plan' && idle) { this.e.ctx.flow.settle(chat.id, replied.items); return; }

    let delivered = this.store.listReceipts(attempt.id).find((x) => x.handoff === 'delivered');
    if (!delivered && claude && chat.claude_session_id && await arrived(this.exec(batch), chat.claude_session_id, sent.detail!)) {
      delivered = this.store.addReceipt(attempt.id, 'delivered', chat.id).receipt;
    }
    const age = Date.now() - (delivered ?? sent).created_at;
    if (claude && !delivered && age > (this.e.confirmMs ?? CONFIRM_MS)) {
      this.fail(batch, attempt, '对话记录里没有这条消息，可能粘贴了没有回车。到终端看一眼；确认没送到再点重试，不会自动重发');
    } else if ((delivered || !claude) && (chat.archived || ['interrupted', 'error', 'done'].includes(chat.status))) {
      this.fail(batch, attempt, '对话中断了，没有给出需求清单');
    } else if ((delivered || !claude) && chat.status === 'idle' && this.quietSince(chat.id, (delivered ?? sent).created_at)) {
      this.fail(batch, attempt, '对话这一轮结束了，也没有给出需求清单');
    } else {
      this.e.later(this.e.pollJobsMs, () => this.kick(batch.id));
    }
    return this.rest(batch, [this.row(batch.id, cell.id)]);
  }

  /** Side by side; gathered once, when every one of them is in. */
  private async group(batch: Batch, cell: PlanGroup, earlier: Earlier | null): Promise<Earlier | null> {
    const steps = cell.steps.filter((x) => x.on);
    const rows = await this.advance(batch, steps.map((s) => this.askWork(batch, s, earlier)));
    if (!readyToGather(rows)) { this.rest(batch, rows); return null; }
    const missing = steps.flatMap((s, i) => (rows[i].state === 'skipped' ? [{ name: labelOf(s), why: this.output(rows[i].last, 'error') ?? '没有结果' }] : []));
    const [row] = await this.advance(batch, [{
      id: cell.gather.id, label: gatherLabel(cell.gather), worker: workerOf(cell.gather), step: cell.gather, prefix: missingNote(missing),
      text: async () => {
        const exec = this.exec(batch);
        const results = await Promise.all(steps.flatMap((s, i) => (rows[i].state === 'passed'
          ? [writeMaterial(exec, batch.id, `${s.id}-${rows[i].last!.attempt}.md`, this.output(rows[i].last, 'result')!).then((file) => ({ name: labelOf(s), file }))] : [])));
        return gatherText({ ...this.task(batch), name: cell.gather.name, results, missing, prompt: cell.gather.prompt });
      },
    }]);
    if (row.state !== 'passed') { this.rest(batch, [row]); return null; }
    return { step: cell.gather.id, attempt: row.last!.id, text: this.output(row.last, 'result')!, name: cell.gather.name?.trim() || undefined };
  }

  private askWork(batch: Batch, step: PlanStep, earlier: Earlier | null): Work {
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
      if (work) this.askAbout(batch, work.id, 'kind' in work ? cellLabel(work) : gatherLabel(work));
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
      const own = await this.codexSettings(project, work.step);
      if (typeof own === 'string') return this.fail(batch, attempt, own);
      // The same id is never started twice, so this may be done again after a restart.
      await this.e.codex.start(exec, { id, cwd: project.cwd, prompt: await work.text(), sandbox: 'read-only', ...own });
      this.store.addReceipt(attempt.id, 'delivered', null, id);
      this.store.beginAttempt(attempt.id);
    }
    const state = await this.e.codex.poll(exec, id);
    if (state.state === 'running') { this.e.later(this.e.pollJobsMs, () => this.kick(batch.id)); return; }
    if (state.state === 'exited' && state.exitCode === 0 && state.message) return this.pass(batch, work, attempt, state.message);
    this.fail(batch, attempt, `Codex 没有跑完：${(state.error ?? (state.state === 'unknown' ? '任务不见了' : `退出码 ${state.exitCode}`)).slice(0, 600)}`);
  }

  /**
   * The model and effort the step names for Codex, as this device can take them; a string says why it cannot.
   * What the step leaves open stays with Codex's own settings.
   */
  private async codexSettings(project: Project, step: Work['step']): Promise<{ model?: string; effort?: LaneEffort } | string> {
    const model = isCodexModel(step.codexModel) ? step.codexModel : undefined;
    const effort = step.codexEffort;
    if (!model && !effort) return {};
    const host = project.remote_host_id ? this.e.db.getRemoteHost(project.remote_host_id) : null;
    const fitted = await this.e.ctx.tools.fitCodex(host, model ?? null, effort ?? 'default').catch(() => null);
    if (model && fitted?.missing) return `这台设备上的 Codex 没有模型 ${model}，在流水线里换一个`;
    // As for a Codex chat: not every model takes max, so unless this one is known to, stay below it.
    const level = fitted?.effortKnown ? fitted.effort : effort === 'max' ? 'xhigh' : effort;
    return { ...(model ? { model: fitted?.model ?? model } : {}), ...(effort && level && level !== 'default' ? { effort: level } : {}) };
  }

  // ---- Claude: a read-only subagent of the person's own chat ----

  /**
   * The read-only type and effort for a Claude step. A model named in the step is that one. Left open, "same" is the
   * chat's own; otherwise it is what the project has for building lanes, as the editor says.
   */
  private typeOf(step: Work['step'], project: Project, chat: Session | null): { type: AgentType; effort?: LaneEffort } {
    if (step.model && step.model !== 'same') return { type: { readOnly: true, model: step.model }, effort: step.effort };
    if (step.model === 'same' || step.agent === 'same') return { type: { readOnly: true }, effort: step.effort };
    const helper = laneHelper({ effort: step.effort }, project.config, { agent_cli: 'claude', model: chat?.model });
    // null: the chat's own model is the one to use.
    return helper ? { type: { readOnly: true, model: helper.exact ?? helper.model }, effort: helper.effort }
      : { type: { readOnly: true }, effort: step.effort ?? project.config.laneEffort };
  }

  /** The read-only types a plan's Claude steps will ask for, to have them there ahead. */
  typesFor(plan: PlanCell[], project: Project, session: Session): AgentType[] {
    return plan.filter((c) => c.on).flatMap((c) => (c.kind === 'group' ? [...c.steps.filter((s) => s.on), c.gather] : c.kind === 'ask' ? [c] : []))
      .filter((s) => workerOf(s) === 'claude').map((s) => this.typeOf(s, project, session).type);
  }

  /** One message for everything that is to start, so that it starts together. */
  private async send(batch: Batch, list: Array<{ work: Work; attempt: Attempt }>): Promise<void> {
    const chat = batch.session_id ? this.e.db.getSession(batch.session_id) : null;
    if (!chat) return;
    // Said by the view; nobody else takes it over. Looked at again, for a chat frees up without telling.
    if (this.e.chatBlocker(chat)) { this.e.later(this.e.pollJobsMs, () => this.kick(batch.id)); return; }
    const project = this.e.project(batch.project_id);
    const exec = this.exec(batch);
    const wanted = list.map((x) => this.typeOf(x.work.step, project, chat));
    try {
      const rewrite = list.some((x) => this.store.listReceipts(x.attempt.id).some((r) => r.handoff === 'auto_retry'));
      await prepareAgentTypes(exec, wanted.map((x) => x.type), { host: project.remote_host_id ?? '', noticeMs: this.e.typeNoticeMs, rewrite });
    } catch (err) {
      if (err instanceof HostOfflineError) throw err;
      for (const x of list) this.fail(batch, x.attempt, errorText(err));
      return;
    }
    const launches: Launch[] = await Promise.all(list.map(async ({ work, attempt }, i) => ({
      attemptId: attempt.id, label: work.label, type: agentTypeName(wanted[i].type), effort: wanted[i].effort,
      file: await writeMaterial(exec, batch.id, `${work.id}-${attempt.attempt}-task.md`, await work.text()),
    })));
    await this.e.handOver(chat.id, async (session) => {
      if (batchOver(this.store.getBatch(batch.id)!)) return;
      // Written before it goes: after a restart the record says whether it arrived, and it is never sent twice.
      this.e.store.atomic(() => {
        for (const [i, { attempt }] of list.entries()) {
          // The result is checked against what was asked, whatever the project's settings say by then.
          this.store.addOutput(attempt.id, 'type', launches[i].type);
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
    const found = await subagentOf(exec, chat.claude_session_id, runMark(attempt.id), this.output(attempt, 'type')!);
    if (!delivered) {
      if (found.state !== 'none' || await arrived(exec, chat.claude_session_id, sent.detail!)) {
        this.store.addReceipt(attempt.id, 'delivered', chat.id);
      } else if (Date.now() - sent.created_at > (this.e.confirmMs ?? CONFIRM_MS)) {
        return this.fail(batch, attempt, '对话记录里没有这条消息，可能粘贴了没有回车。到终端看一眼；确认没送到再点重试，不会自动重发');
      }
    }
    if (found.state === 'passed') return this.pass(batch, work, attempt, found.result);
    if (found.state === 'failed' && TYPE_NOT_FOUND.test(found.why) && !receipts.some((x) => x.handoff === 'auto_retry')) return this.askAgain(batch, attempt, found.why);
    if (found.state === 'failed') return this.fail(batch, attempt, found.why);
    // Subagents live inside the chat's process.
    if (chat.archived || ['interrupted', 'error', 'done'].includes(chat.status)) {
      return this.fail(batch, attempt, chat.archived ? '对话归档了，子代理没有做完' : '对话中断了，子代理没有做完');
    }
    if (found.state === 'none' && delivered && chat.status === 'idle' && this.quietSince(chat.id, delivered.created_at)) {
      return this.fail(batch, attempt, '对话这一轮结束了也没有开子代理');
    }
    this.e.later(this.e.pollJobsMs, () => this.kick(batch.id));
  }

  /** The chat did not know the type, so nothing was started: one more try, by itself, and only one. */
  private askAgain(batch: Batch, attempt: Attempt, why: string): void {
    this.e.store.atomic(() => {
      this.fail(batch, attempt, why);
      const next = this.store.addAttempt({ batch_id: batch.id, step_id: attempt.step_id, attempt: attempt.attempt + 1, agent: attempt.agent, status: 'waiting' });
      this.store.addReceipt(next.attempt.id, 'auto_retry', batch.session_id);
    });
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
      ? [...c.steps.filter((s) => s.on).map((s) => step(s.id, s.kind as BatchStepView['kind'], c.id, labelOf(s))), step(c.gather.id, 'gather', c.id, gatherLabel(c.gather))]
      : [step(c.id, c.kind, null, cellLabel(c))]));
    const { id, project_id, session_id, status, created_at, updated_at } = batch;
    return { id, project_id, session_id, status, ...this.task(batch), steps, created_at, updated_at };
  }
}
