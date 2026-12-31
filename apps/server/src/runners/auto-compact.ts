// Compacts a chat by itself, with Claude Code's own /compact, at two moments:
// - a batch of requirements is finished and the context is large: later turns
//   no longer carry the whole build along;
// - a large chat sits idle with a 1-hour cache, at about 90% of its life: the
//   summary is written while the context is still read at the cached price,
//   instead of the whole context being written again after it expired.
// Both go through one decision, so a chat is never compacted twice for one reason.

import { CACHE_TTL_1H_SEC, type Session, type TaskStatus } from '@relay/shared';
import type { RouteContext } from '../routes/context.js';
import { isAsked } from './menu-watcher.js';

export const AUTO_COMPACT = {
  /** Once a batch is finished: from here on the context costs more than a summary saves. */
  batchMinTokens: 100_000,
  /** For an idle chat, as Orca does. */
  idleMinTokens: 200_000,
  /** Share of the cache's life after which an idle chat is compacted. */
  idleAt: 0.9,
  /** Less than this left and the summary might be written after the cache has gone. */
  idleMarginSec: 180,
  everyMs: 30_000,
} as const;

/** Code of the line in the chat that says why it was compacted. */
export const AUTO_COMPACT_CODE = 'relay_auto_compact';
/** Claude Code's own summary: a compaction, whoever started it. */
const COMPACTED_CODES = [AUTO_COMPACT_CODE, 'claude_context_compacted'];

/** A lane of the chat is still at work, or waits for someone. */
const BUSY: ReadonlySet<TaskStatus> = new Set(['ready', 'running', 'verifying', 'repairing', 'needs_you', 'interrupted']);

export interface CompactFacts {
  session: Session;
  now: number;
  enabled: boolean;
  /** Its CLI is running here: Relay never starts one only to compact it. */
  active: boolean;
  lanesBusy: boolean;
  /** The chat waits for an answer, or a lane of it for a decision. */
  asking: boolean;
  /** Messages waiting to go into the chat, Relay's or the user's. */
  unsent: boolean;
  /** Text typed on the CLI's input line and not sent yet. */
  typing: boolean;
  /** The latest compaction, by Relay or by Claude Code itself. */
  lastCompactAt: number | null;
  /** When the chat's latest lane was finished; null without lanes. */
  batchDoneAt: number | null;
}

export type CompactReason = { kind: 'batch' | 'idle'; tokens: number };

/** Why the chat should be compacted now; null when it should not. */
export function compactReason(f: CompactFacts): CompactReason | null {
  const { session: s, now } = f;
  if (!f.enabled || !f.active || s.archived || (s.agent_cli ?? 'claude') !== 'claude' || s.status !== 'idle') return null;
  if (f.lanesBusy || f.asking || f.unsent || f.typing) return null;
  const tokens = s.context_tokens ?? 0;
  const last = s.last_active_at ?? 0;
  // Nothing was said since the last compaction: the context is what it was then.
  if (!last || (f.lastCompactAt !== null && f.lastCompactAt >= last)) return null;
  if (f.batchDoneAt !== null && f.batchDoneAt > (f.lastCompactAt ?? 0) && tokens >= AUTO_COMPACT.batchMinTokens) return { kind: 'batch', tokens };
  const ttl = s.cache_ttl_sec;
  const idle = (now - last) / 1000;
  if (ttl === CACHE_TTL_1H_SEC && tokens >= AUTO_COMPACT.idleMinTokens && idle >= ttl * AUTO_COMPACT.idleAt && ttl - idle >= AUTO_COMPACT.idleMarginSec) {
    return { kind: 'idle', tokens };
  }
  return null;
}

const wan = (n: number) => `${Math.round(n / 1000) / 10} 万`;

/** The line shown in the chat. */
export function compactNotice(r: CompactReason): string {
  return r.kind === 'batch'
    ? `这批需求都做完了，上下文有 ${wan(r.tokens)} token，自动压缩，之后每轮少读一些`
    : `对话闲置快 1 小时，缓存快过期了，上下文有 ${wan(r.tokens)} token，趁缓存还在自动压缩`;
}

export class AutoCompactor {
  private timer: NodeJS.Timeout | null = null;
  /** Sent and not over yet; the line in the chat stops a repeat from then on. */
  private readonly sending = new Set<string>();

  constructor(private readonly ctx: RouteContext) {}

  start(everyMs: number = AUTO_COMPACT.everyMs): void {
    if (this.timer) return;
    this.timer = setInterval(() => { void this.check().catch(() => {}); }, everyMs);
    this.timer.unref?.();
  }

  close(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Looks at every running chat once; returns the ids it compacted. */
  async check(now = Date.now()): Promise<string[]> {
    const done: string[] = [];
    if (this.ctx.isClosed || !this.ctx.settings.get().auto_compact) return done;
    for (const id of this.ctx.getActiveSessionIds()) {
      if (this.sending.has(id)) continue;
      const session = this.ctx.db.getSession(id);
      if (!session) continue;
      const reason = compactReason(await this.facts(session, now));
      if (!reason) continue;
      this.sending.add(id);
      try {
        await this.compact(session, reason);
        done.push(id);
      } catch (err) {
        console.error(`[relay-server] auto compact ${id}:`, err);
      } finally { this.sending.delete(id); }
    }
    return done;
  }

  async facts(session: Session, now: number): Promise<CompactFacts> {
    const { db } = this.ctx;
    const lanes = db.listTasks({ projectId: session.project_id }).filter((x) => x.session_id === session.id && x.batch_id);
    const busy = lanes.some((x) => BUSY.has(x.status));
    const store = this.ctx.engine?.store;
    return {
      session, now,
      enabled: this.ctx.settings.get().auto_compact,
      active: this.ctx.isSessionActive(session.id),
      lanesBusy: busy,
      // The chat's own questions, and a stopped lane of it. Whether a train may leave is not asked of the chat.
      asking: session.status === 'needs_you' || db.listNeedsYou({ sessionId: session.id, status: 'pending' }).some((x) => isAsked(x) || x.task_id),
      unsent: db.outbox(session.id).list().length > 0 || lanes.some((x) => store?.outbox(x.id)),
      typing: session.runner_mode === 'native' && await this.ctx.terminalScreen(session.id).typedInput(),
      lastCompactAt: db.lastEventAt(session.id, COMPACTED_CODES),
      batchDoneAt: busy || !lanes.length ? null : Math.max(...lanes.map((x) => x.updated_at)),
    };
  }

  /** The line first: it says why, and it marks the chat as compacted for the next look. */
  private async compact(session: Session, reason: CompactReason): Promise<void> {
    const note = this.ctx.db.appendEvent({
      session_id: session.id, kind: 'system',
      payload: { level: 'info', code: AUTO_COMPACT_CODE, message: compactNotice(reason), reason: reason.kind, tokens: reason.tokens },
    });
    this.ctx.sse.broadcast({ type: 'event', data: note });
    await this.ctx.deliver(session, '/compact', { autoCompact: reason.kind });
  }
}
