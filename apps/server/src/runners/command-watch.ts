// Some slash commands only draw on the terminal, like /usage or one that does not
// exist: no turn starts, nothing reaches the transcript, and the chat would count
// as busy for good. The screen tells when the CLI waits for input again.

import { isCommand } from '@relay/shared';
import type { RouteContext } from '../routes/context.js';
import { hasInputLine, parseMenu } from './terminal-menu.js';

const LOOK_EVERY_MS = 1000;
/** Until then the message may still be on its way to the CLI. */
const SETTLE_MS = 4000;
const GIVE_UP_MS = 60 * 60_000;
const UNKNOWN = /(?:Unknown command: |Unrecognized command ')(\/[^\s']+)/;

/** null: a turn is running. Otherwise whether the CLI waits for a message. */
export function readScreen(rows: string[]): { ready: boolean; unknown: string | null } | null {
  if (rows.some((r) => /esc to interrupt/i.test(r))) return null;
  const ready = hasInputLine(rows) || (!parseMenu(rows) && rows.slice(-12).some((r) => /^› /.test(r)) && !rows.some((r) => /^\s*[❯]/.test(r)));
  return { ready, unknown: rows.map((r) => UNKNOWN.exec(r)?.[1]).filter(Boolean).at(-1) ?? null };
}

export class CommandWatcher {
  private readonly timers = new Map<string, NodeJS.Timeout>();

  constructor(private readonly ctx: RouteContext, private readonly settleMs = SETTLE_MS, private readonly everyMs = LOOK_EVERY_MS) {}

  sent(sessionId: string, text: string): void {
    this.forget(sessionId);
    if (isCommand(text) && this.ctx.db.getSession(sessionId)?.runner_mode === 'native') this.later(sessionId, { text: text.trim(), at: Date.now(), quiet: 0 });
  }

  forget(sessionId: string): void {
    clearTimeout(this.timers.get(sessionId));
    this.timers.delete(sessionId);
  }

  close(): void {
    for (const id of [...this.timers.keys()]) this.forget(id);
  }

  private later(sessionId: string, w: { text: string; at: number; quiet: number }): void {
    if (this.ctx.isClosed) return;
    const timer = setTimeout(() => {
      void this.look(sessionId, w).then((more) => {
        if (this.timers.get(sessionId) !== timer) return;
        this.timers.delete(sessionId);
        if (more) this.later(sessionId, w);
      }, () => { if (this.timers.get(sessionId) === timer) this.timers.delete(sessionId); });
    }, this.everyMs);
    timer.unref?.();
    this.timers.set(sessionId, timer);
  }

  /** Whether to look again. */
  private async look(sessionId: string, w: { text: string; at: number; quiet: number }): Promise<boolean> {
    const { ctx } = this;
    const screen = readScreen(await ctx.terminalScreen(sessionId).rows());
    if (ctx.isClosed) return false;
    const status = ctx.db.getSession(sessionId)?.status;
    // A turn has an end of its own, and so has a command that reports one.
    if (!screen || Date.now() - w.at > GIVE_UP_MS || (status !== 'running' && status !== 'needs_you') || !ctx.lastSaid(sessionId, w.text)) return false;
    w.quiet = screen.ready && status === 'running' ? w.quiet + 1 : 0;
    if (w.quiet < 2 || Date.now() - w.at < this.settleMs) return true;
    ctx.commandOver(sessionId, screen.unknown && w.text.startsWith(screen.unknown) ? screen.unknown : null);
    return false;
  }
}
