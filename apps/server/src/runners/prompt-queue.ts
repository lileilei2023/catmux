import type { AgentCli, RunnerCallbacks } from '@relay/shared';
import type { PtyProcess } from './native/pty-process.js';

/** Claude's input line, as opposed to "❯ 1. ..." in a startup menu. */
const CLAUDE_INPUT_RE = /─{3,}[\s\S]{0,100}❯\u00a0/;
const STALL_NOTICE_MS = 20_000;
/** Codex turns on bracketed paste once its input box is up. */
const CODEX_READY = '\x1b[?2004h';
const CODEX_READY_FALLBACK_MS = 10_000;

/**
 * Types messages into a CLI once its input line is up. Startup menus (folder
 * trust, SSH banners) come first, and anything typed into them would be lost or
 * answer the menu by accident.
 */
export class PromptQueue {
  private readonly pending: string[] = [];
  private ready = false;
  private closed = false;
  private tail = '';
  private readyTimer: NodeJS.Timeout | null = null;
  private enterTimer: NodeJS.Timeout | null = null;
  private stallTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly pty: PtyProcess,
    private readonly agentCli: AgentCli,
    private readonly callbacks: RunnerCallbacks,
    opts: { first?: string; readyAfterMs?: number },
  ) {
    if (opts.first) this.pending.push(opts.first);
    if (agentCli !== 'claude' || opts.readyAfterMs !== undefined) {
      const wait = opts.readyAfterMs ?? (agentCli === 'codex' ? CODEX_READY_FALLBACK_MS : 400);
      this.readyTimer = setTimeout(() => this.markReady(), Math.max(0, wait));
      this.readyTimer.unref?.();
    } else {
      this.watchForStall();
    }
  }

  /** Feed every PTY chunk; a no-op once the CLI is ready. */
  feed(chunk: string): void {
    if (this.ready || this.closed) return;
    // The input line can be split across PTY reads.
    this.tail = (this.tail + chunk).slice(-2048);
    const ready = this.agentCli === 'claude' ? CLAUDE_INPUT_RE.test(this.tail)
      : this.agentCli === 'codex' ? this.tail.includes(CODEX_READY) : true;
    if (ready) this.markReady();
  }

  send(text: string): void {
    this.pending.push(text);
    if (!this.ready) this.watchForStall();
    this.flush();
  }

  /** Drop everything not yet submitted. */
  clear(): void {
    this.pending.length = 0;
    if (this.enterTimer) clearTimeout(this.enterTimer);
    this.enterTimer = null;
  }

  close(): void {
    this.closed = true;
    this.clear();
    if (this.readyTimer) clearTimeout(this.readyTimer);
    if (this.stallTimer) clearTimeout(this.stallTimer);
    this.readyTimer = null;
    this.stallTimer = null;
  }

  private markReady(): void {
    if (this.ready || this.closed || this.pty.exited) return;
    this.ready = true;
    this.tail = '';
    if (this.readyTimer) clearTimeout(this.readyTimer);
    if (this.stallTimer) clearTimeout(this.stallTimer);
    this.readyTimer = null;
    this.stallTimer = null;
    this.flush();
  }

  private watchForStall(): void {
    if (this.stallTimer || this.agentCli !== 'claude') return;
    this.stallTimer = setTimeout(() => {
      this.stallTimer = null;
      if (this.ready || this.closed || this.pty.exited || !this.pending.length) return;
      this.callbacks.onEvent({
        kind: 'system',
        payload: {
          level: 'warn',
          code: 'cli_waiting_for_confirmation',
          message: 'Claude 还没有进入输入状态，可能在终端里等你确认（例如是否信任此目录）。请打开终端处理，消息会在就绪后自动发出。',
        },
        createdAt: Date.now(),
      });
    }, STALL_NOTICE_MS);
    this.stallTimer.unref?.();
  }

  private flush(): void {
    while (this.ready && !this.enterTimer && !this.closed && !this.pty.exited && this.pending.length) {
      const text = this.pending.shift()!;
      const codex = this.agentCli === 'codex';
      // Typed into Antigravity, each line of a longer text would be sent on its own.
      const paste = this.agentCli === 'agy' && /[\r\n]/.test(text.replace(/[\r\n]+$/, ''));
      if (this.agentCli !== 'claude' && !codex && !paste) {
        this.pty.write(/[\r\n]$/.test(text) ? text : text + '\r');
        continue;
      }
      // They treat Enter in the same burst as pasted text as a newline.
      // Codex gets every message as a paste: typed, it can lose keys.
      const body = text.replace(/[\r\n]+$/, '');
      this.pty.write(codex || /[\r\n]/.test(body) ? '\x1b[200~' + body + '\x1b[201~' : body);
      this.enterTimer = setTimeout(() => {
        this.enterTimer = null;
        if (this.closed || this.pty.exited) return;
        this.pty.write('\r');
        this.flush();
      }, 150);
    }
  }
}
