// The door between a chat and the engine: reads the relay blocks in Claude's
// replies and hands them on. No model calls.

import {
  parseFlowBlocks, parseReview, withFlowNote,
  type FlowBlock, type FlowMode, type PlannedItem, type Session,
} from '@relay/shared';
import type { RouteContext } from '../routes/context.js';
import { enabled } from './engine.js';
import { readTidy } from './tidy.js';

export class ConversationFlow {
  /** Plans wait for the end of the turn, so the brief never lands in the middle of one. */
  private readonly plans = new Map<string, PlannedItem[]>();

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
      const project = this.ctx.db.getProject(session.project_id)!;
      // Pipelines that end in a pull request; "change only" chats are left alone.
      if (!enabled(this.ctx.db.flow.pipelineFor(project).lane).some((x) => x.kind === 'open_pr' || x.kind === 'merge')) return { text };
      // Once per chat is enough: the note stays in the conversation's context.
      if (this.ctx.db.hasFlowNote(session.id)) return { text };
    }
    return { text: withFlowNote(text, mode), flow: mode };
  }

  public observe(sessionId: string, text: string): void {
    const blocks: FlowBlock[] = parseFlowBlocks(text);
    for (const block of blocks) {
      if (block.kind === 'plan') this.plans.set(sessionId, block.items);
      else this.ctx.engine.report(sessionId, block.items, block.lane);
    }
    const tidy = readTidy(this.ctx, sessionId, text);
    const review = parseReview(text);
    if (review) this.ctx.engine.review(sessionId, review);
    if (!blocks.length && !review && !tidy && /^```relay-(plan|report|review)/m.test(text)) {
      this.ctx.engine.note(sessionId, '需求清单的格式无法识别，没有登记。请让 Claude 重新输出 relay 代码块。', 'warn');
    }
  }

  /** Runs when a turn ends. */
  public settle(sessionId: string): void {
    const planned = this.plans.get(sessionId);
    this.plans.delete(sessionId);
    if (planned) {
      try { this.board(sessionId, planned); } catch (err) {
        if (!this.ctx.isClosed) this.ctx.engine.note(sessionId, err instanceof Error ? err.message : String(err), 'warn');
      }
    }
    this.ctx.engine.turnEnded(sessionId);
  }

  private board(sessionId: string, planned: PlannedItem[]): void {
    const session = this.ctx.db.getSession(sessionId);
    if (!session) return;
    const blocked = this.blocker(session);
    if (blocked) throw new Error(`需求没有登记：${blocked}`);
    const { items, tasks } = this.ctx.engine.register(session, planned);
    const codex = tasks.filter((x) => this.ctx.engine.builtByCodex(x)).map((x) => x.lane_key ?? 'A');
    this.ctx.engine.note(sessionId, `登记了 ${items.length} 项需求${tasks.length > 1 ? `，分成 ${tasks.length} 条 lane` : ''}${codex.length ? `，lane ${[...new Set(codex)].join('、')} 交给 Codex` : ''}，正在准备工作树。`);
  }
}
