// Turns requirements dictated in a chat into one train task owned by that same
// chat. Reads the agent's relay-plan / relay-report blocks; no model calls.

import {
  addPlannedItems,
  applyReport,
  buildFlowPrompt,
  parseFlowBlock,
  unfinishedItems,
  withFlowNote,
  type FlowBlock,
  type FlowItem,
  type FlowMode,
  type GateReport,
  type PlannedItem,
  type ReportedItem,
  type Session,
  type Task,
} from '@relay/shared';
import type { RouteContext } from '../routes/context.js';

const CLOSED = new Set<Task['status']>(['boarded', 'done', 'pr_ready']);

/** Say which checks really ran: unconfigured ones are skipped, not passed. */
export function describeGate(report: GateReport): string {
  const names = (status: GateReport['checks'][number]['status']) => report.checks.filter((c) => c.status === status).map((c) => c.label).join('、');
  const skipped = names('skipped');
  return `门禁通过：${names('pass') || '无'}${skipped ? `；未配置命令而跳过：${skipped}` : ''}`;
}

export class ConversationFlow {
  private readonly pending = new Map<string, FlowBlock>();

  constructor(private readonly ctx: RouteContext) {}

  /** Why this chat cannot board, or null when it can. */
  public blocker(session: Pick<Session, 'agent_cli' | 'remote_host_id' | 'cwd' | 'project_id'>): string | null {
    const project = this.ctx.db.getProject(session.project_id);
    if (!project) return '项目不存在';
    if (session.agent_cli !== 'claude') return '只有 Claude 对话支持自动拆解上车';
    if (session.remote_host_id !== project.remote_host_id || session.cwd !== project.cwd) {
      return '对话的执行器或目录与项目不同，不能上这个项目的班车';
    }
    return null;
  }

  /** Text to hand to the CLI, and the marker stored with the user's message. */
  public outgoing(session: Session, text: string, mode?: FlowMode): { text: string; flow?: FlowMode } {
    if (!mode || text.trimStart().startsWith('/') || this.blocker(session)) return { text };
    if (mode === 'auto') {
      if (this.ctx.db.getProject(session.project_id)?.workflow_template !== 'train') return { text };
      // Once per chat is enough: the note stays in the conversation's context.
      if (this.ctx.db.hasFlowNote(session.id)) return { text };
    }
    return { text: withFlowNote(text, mode), flow: mode };
  }

  public observe(sessionId: string, text: string): void {
    const block = parseFlowBlock(text);
    if (block) this.pending.set(sessionId, block);
    else if (/^```relay-(plan|report)/m.test(text)) {
      this.note(sessionId, '需求清单的格式无法识别，没有登记。请让 Claude 重新输出 relay 代码块。', 'warn');
    }
  }

  /** Runs when a turn ends, so the brief never lands in the middle of one. */
  public async settle(sessionId: string): Promise<void> {
    const block = this.pending.get(sessionId);
    if (!block) return;
    this.pending.delete(sessionId);
    try {
      if (block.kind === 'plan') await this.board(sessionId, block.items);
      else await this.report(sessionId, block.items);
    } catch (err) {
      if (this.ctx.isClosed) return;
      this.note(sessionId, err instanceof Error ? err.message : String(err), 'warn');
    }
  }

  private async board(sessionId: string, planned: PlannedItem[]): Promise<void> {
    const { db } = this.ctx;
    const session = db.getSession(sessionId);
    if (!session) return;

    const current = session.task_id ? db.getTask(session.task_id) : null;
    if (current?.context?.items && current.worktree_path && !CLOSED.has(current.status)) {
      const items = addPlannedItems(current.context.items, planned);
      const added = items.slice(current.context.items.length);
      this.save(current, items, { status: 'running' });
      await this.ctx.deliver(session, buildFlowPrompt(current, added));
      return;
    }

    const blocked = this.blocker(session);
    if (blocked) throw new Error(`需求没有登记：${blocked}`);
    const items = addPlannedItems([], planned);
    const task = db.createTask({
      project_id: session.project_id,
      title: items.length > 1 ? `${items[0].title} 等 ${items.length} 项` : items[0].title,
      description: items.map((x) => `${x.id}. ${x.title}`).join('\n'),
      acceptance: items.flatMap((x) => x.accept.map((a) => `${x.id}. ${a}`)),
      status: 'backlog',
      runner_mode: session.runner_mode,
      exec_mode: 'worktree',
      context: {
        items,
        template: 'train',
        sourceSessionId: session.id,
        remoteHostId: session.remote_host_id ?? null,
        cwd: session.cwd,
        agent: session.agent_cli ?? 'claude',
        model: session.model,
        effort: session.effort,
        fast: session.fast_mode,
        permission: session.permission_mode,
      },
    });
    this.ctx.sse.broadcast({ type: 'task', data: task });
    try {
      await this.ctx.orchestrator.startTask(task.id);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      throw new Error(`${items.length} 项需求已存入需求池，但还没开始：${reason}`);
    }
  }

  private async report(sessionId: string, reported: ReportedItem[]): Promise<void> {
    const { db, orchestrator } = this.ctx;
    const taskId = db.getSession(sessionId)?.task_id;
    const task = taskId ? db.getTask(taskId) : null;
    if (!task?.context?.items || CLOSED.has(task.status)) return;

    const items = applyReport(task.context.items, reported);
    this.save(task, items);
    const open = unfinishedItems(items);
    if (open.length) {
      this.note(sessionId,
        `${items.length - open.length}/${items.length} 项完成并有验证结果，暂不上车。未完成：${open.map((x) => `${x.id}. ${x.title}`).join('；')}`,
        'warn');
      return;
    }

    const result = await orchestrator.verifyAndAdvanceTask(task.id, { allowRepair: true });
    if (result.outcome === 'boarded') {
      const train = result.task.train_id ? db.getTrain(result.task.train_id) : null;
      this.note(sessionId,
        `${items.length} 项需求已上车${train ? `「${train.name}」` : ''}。${describeGate(result.gateReport)}。发布 PR 请到需求池确认。`);
    } else if (result.outcome === 'frozen') {
      this.note(sessionId, `没有上车，工作树已保留：${result.boardResult?.detail ?? '门禁未通过'}`.slice(0, 600), 'warn');
    }
  }

  private save(task: Task, items: FlowItem[], patch: Partial<Task> = {}): void {
    const data = this.ctx.db.updateTask(task.id, { ...patch, context: { ...task.context!, items } });
    if (data) this.ctx.sse.broadcast({ type: 'task', data });
  }

  private note(sessionId: string, message: string, level: 'info' | 'warn' = 'info'): void {
    if (!this.ctx.db.getSession(sessionId)) return;
    const data = this.ctx.db.appendEvent({ session_id: sessionId, kind: 'system', payload: { level, code: 'relay_flow', message } });
    this.ctx.sse.broadcast({ type: 'event', data });
  }
}
