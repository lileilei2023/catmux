// The next message Claude Code suggests. It exists only on Claude's screen: grey
// text on the empty input line, a few seconds after a turn. Other grey text
// appears there as well, so what is not certain is not shown.

import type { RouteContext } from '../routes/context.js';

const READ_EVERY_MS = 300;
/** Claude's own hints: an example in a new chat, the queue, and the line to a subagent. */
const HINT = /^(?:Try "|Press up to |Message @)/;
/** The line is too narrow for the whole text; half a sentence is no use. */
const CUT = /…$/;

export class SuggestionWatcher {
  private readonly shown = new Map<string, string>();
  private readonly timers = new Map<string, NodeJS.Timeout>();
  /** Grey text seen while a turn was running. A suggestion only comes after one. */
  private readonly hints = new Map<string, Set<string>>();

  constructor(private readonly ctx: RouteContext) {}

  list(): Record<string, string> { return Object.fromEntries(this.shown); }

  /** The screen or the chat's state may have changed. */
  touch(sessionId: string): void {
    if (this.timers.has(sessionId) || this.ctx.isClosed) return;
    const timer = setTimeout(() => {
      this.timers.delete(sessionId);
      void this.look(sessionId).catch(() => {});
    }, READ_EVERY_MS);
    timer.unref?.();
    this.timers.set(sessionId, timer);
  }

  /** The suggestion is over: something was sent, or the CLI ended. */
  drop(sessionId: string): void { this.show(sessionId, null); }

  forget(sessionId: string): void {
    const timer = this.timers.get(sessionId);
    if (timer) clearTimeout(timer);
    this.timers.delete(sessionId);
    this.hints.delete(sessionId);
    this.drop(sessionId);
  }

  clear(): void { for (const id of [...this.shown.keys()]) this.drop(id); }

  close(): void {
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }

  private async look(sessionId: string): Promise<void> {
    if (this.ctx.isClosed || !this.ctx.settings.get().prompt_suggestions) return;
    const { text, busy } = await this.ctx.terminalScreen(sessionId).inputHint();
    if (this.ctx.isClosed) return;
    if (busy && text) this.hints.set(sessionId, (this.hints.get(sessionId) ?? new Set()).add(text));
    const session = this.ctx.db.getSession(sessionId);
    const good = text !== null && !busy && !HINT.test(text) && !CUT.test(text) && !this.hints.get(sessionId)?.has(text)
      && session?.status === 'idle' && !session.archived && (session.agent_cli ?? 'claude') === 'claude'
      && this.ctx.isSessionActive(sessionId) && this.ctx.turnIsOver(sessionId);
    this.show(sessionId, good ? text : null);
  }

  private show(sessionId: string, text: string | null): void {
    if ((this.shown.get(sessionId) ?? null) === text) return;
    if (text === null) this.shown.delete(sessionId);
    else this.shown.set(sessionId, text);
    this.ctx.sse.broadcast({ type: 'suggestion', data: { sessionId, text } });
  }
}
