// The door between a chat and the engine: reads the relay blocks in the agent's
// replies (Claude, Codex or Antigravity) and hands them on. No model calls.

import {
  canPlan, commandLine, discussBrief, discussStep, isCommand, parseFlowBlocks, parseReview, withFlowNote,
  type DiscussBrief, type FlowBlock, type FlowMode, type PlannedItem, type Session,
} from '@relay/shared';
import type { RouteContext } from '../routes/context.js';
import { enabled } from './engine.js';
import { readProposal } from './pipeline-ai.js';
import { readTidy } from './tidy.js';

export class ConversationFlow {
  /** Plans wait for the end of the turn, so the brief never lands in the middle of one. */
  private readonly plans = new Map<string, PlannedItem[]>();

  constructor(private readonly ctx: RouteContext) {}

  /** Why this chat cannot board, or null when it can. */
  public blocker(session: Pick<Session, 'agent_cli' | 'remote_host_id' | 'cwd' | 'project_id'>): string | null {
    const project = this.ctx.db.getProject(session.project_id);
    if (!project) return '项目不存在';
    if (!canPlan(session.agent_cli)) return '自定义命令的对话读不到回复，不支持自动拆解上车';
    if (session.remote_host_id !== project.remote_host_id || session.cwd !== project.cwd) {
      return '对话的执行器或目录与项目不同，不能上这个项目的班车';
    }
    return null;
  }

  /** Text to hand to the CLI, and the marker stored with the user's message. */
  public outgoing(session: Session, text: string, mode?: FlowMode): { text: string; flow?: FlowMode; discuss?: DiscussBrief } {
    if ((session.agent_cli ?? 'claude') === 'claude' && isCommand(text)) return { text: commandLine(text) };
    if (!mode || text.trimStart().startsWith('/') || this.blocker(session)) return { text };
    const project = this.ctx.db.getProject(session.project_id)!;
    const splits = mode === 'auto' || mode === 'train';
    const discuss = splits ? discussBrief(discussStep(this.ctx.db.flow.pipelineFor(project)), session) : undefined;
    const told = splits ? this.ctx.db.lastDiscuss(session.id) : undefined;
    if (mode !== 'train') {
      // Pipelines that end in a pull request; "change only" chats are left alone.
      const ships = Boolean(discuss) || enabled(this.ctx.db.flow.pipelineFor(project).lane).some((x) => x.kind === 'open_pr' || x.kind === 'merge');
      // Once per chat is enough for "auto": the note stays in the conversation's context.
      // For the same reason "direct" and "plain" have to be said each time.
      if (mode === 'auto' ? (!ships && !told) || (this.ctx.db.hasFlowNote(session.id) && JSON.stringify(told) === JSON.stringify(discuss)) : !ships && !this.ctx.db.hasFlowNote(session.id, false)) return { text };
    }
    return { text: withFlowNote(text, mode, session.agent_cli, discuss ?? (told ? null : undefined)), flow: mode, ...(discuss ? { discuss } : {}) };
  }

  public observe(sessionId: string, text: string): void {
    const blocks: FlowBlock[] = parseFlowBlocks(text);
    for (const block of blocks) {
      const unasked = block.kind === 'plan' ? this.withoutFlow(sessionId) : null;
      if (unasked) {
        this.ctx.engine.note(sessionId, `这条消息选的是「${unasked}」，回复里的需求清单没有登记。要做的话，换成「按需求做完并发布」再发一次。`, 'warn');
      } else if (block.kind === 'plan') this.plans.set(sessionId, block.items);
      else this.ctx.engine.report(sessionId, block.items, block.lane);
    }
    const tidy = readTidy(this.ctx, sessionId, text);
    readProposal(this.ctx, sessionId, text);
    const review = parseReview(text);
    if (review) this.ctx.engine.review(sessionId, review);
    if (!blocks.length && !review && !tidy && /^```relay-(plan|report|review)/m.test(text)) {
      this.ctx.engine.note(sessionId, '需求清单的格式无法识别，没有登记。请让它重新输出 relay 代码块。', 'warn');
    }
  }

  /** The user's latest message was sent past the pipeline: the name of that choice. */
  private withoutFlow(sessionId: string): string | null {
    const mode = this.ctx.db.listEvents(sessionId, { limit: 500 }).filter((e) => e.kind === 'user').at(-1)?.payload.flow;
    return mode === 'plain' ? '只聊天' : mode === 'direct' ? '直接做' : null;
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
    const { items, tasks, known } = this.ctx.engine.register(session, planned);
    const again = known.length ? `${known.map((x) => `#${x.number}`).join('、')} 之前已经登记过，没有重复登记。` : '';
    if (!items.length) { this.ctx.engine.note(sessionId, again); return; }
    const codex = tasks.filter((x) => this.ctx.engine.builtByCodex(x)).map((x) => x.lane_key ?? 'A');
    this.ctx.engine.note(sessionId, `登记了 ${items.length} 项需求${tasks.length > 1 ? `，分成 ${tasks.length} 条 lane` : ''}${codex.length ? `，lane ${[...new Set(codex)].join('、')} 交给 Codex` : ''}，正在准备工作树。${again}`);
  }
}
