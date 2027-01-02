// Turns menus on a chat's screen into "needs you" entries and answers them.
// Claude's hooks say more (the whole command, which subagent) and come first;
// the screen adds the options, finds the menus hooks do not know, and shows
// when one is gone, whoever answered it.

import type { NeedsYouItem, NeedsYouKind, Session } from '@relay/shared';
import type { RouteContext } from '../routes/context.js';
import { clip, hasInputLine, parseMenu, type TerminalMenu } from './terminal-menu.js';

const READ_EVERY_MS = 250;
/** A menu counts once it stood still this long; a redraw can look like one for a moment. */
const STEADY_MS = 1000;
/** Its entry is older than what the screen shows by at least this much. */
const HOOK_LEAD_MS = 1500;
const MOVE_TIMEOUT_MS = 2500;
const PERMISSION = /proceed|trust|allow|approve|permission|\brun\b|continue\?/i;
const YES = /^(?:yes|allow|approve|accept|ok)\b/i;

export class MenuError extends Error {
  readonly statusCode = 409;
}

interface Watched {
  timer: NodeJS.Timeout | null;
  readAt: number;
  key: string | null;
  since: number;
  /** The steady menu and its entry. */
  menu: TerminalMenu | null;
  itemId: string | null;
  /** The user put this one aside. */
  ignored: string | null;
  answering: boolean;
}

const squeeze = (text: string) => text.replace(/\s+/g, '');
export const isAsked = (item: NeedsYouItem) => Boolean(item.payload.hookEvent) || item.payload.reason === 'terminal_menu';

/** Whether a hook's request is the one on the screen. Several can wait in line; Claude shows one. */
function matches(item: NeedsYouItem, menu: TerminalMenu): boolean {
  const known = squeeze(JSON.stringify(item.payload.toolInput ?? {}, (_k, v: unknown) => (typeof v === 'string' ? squeeze(v) : v)).replaceAll('\\"', '"'));
  const rows = [...menu.body, menu.title].map((r) => squeeze(r).replaceAll('\\', '')).filter((r) => r.length >= 4);
  if (item.payload.reason === 'terminal_menu' && !item.payload.hookEvent) return item.payload.menuKey === menu.key;
  const plain = known.replaceAll('\\', '');
  return rows.some((r) => plain.includes(r));
}

export class MenuWatcher {
  private readonly watched = new Map<string, Watched>();

  constructor(private readonly ctx: RouteContext) {}

  close(): void {
    for (const id of [...this.watched.keys()]) this.forget(id);
  }

  forget(sessionId: string): void {
    const w = this.watched.get(sessionId);
    if (w?.timer) clearTimeout(w.timer);
    this.watched.delete(sessionId);
  }

  /** Something may have changed: new output, or a hook reported a request. */
  touch(sessionId: string): void {
    let w = this.watched.get(sessionId);
    if (!w) {
      w = { timer: null, readAt: 0, key: null, since: 0, menu: null, itemId: null, ignored: null, answering: false };
      this.watched.set(sessionId, w);
    }
    this.later(sessionId, w, Math.max(0, w.readAt + READ_EVERY_MS - Date.now()));
  }

  showing(sessionId: string): boolean {
    return Boolean(this.watched.get(sessionId)?.menu);
  }

  /** The user does not want to answer from here; do not raise the same menu again. */
  ignore(item: NeedsYouItem): void {
    const w = this.watched.get(item.session_id);
    if (w?.menu && w.itemId === item.id) { w.ignored = w.menu.key; w.itemId = null; }
  }

  private later(sessionId: string, w: Watched, ms: number): void {
    if (w.timer || this.ctx.isClosed) return;
    w.timer = setTimeout(() => {
      w.timer = null;
      void this.look(sessionId, w).catch(() => {});
    }, ms);
    w.timer.unref?.();
  }

  private asked(sessionId: string): NeedsYouItem[] {
    // Oldest first, the order in which Claude shows them.
    return this.ctx.db.listNeedsYou({ sessionId, status: 'pending' }).filter(isAsked).reverse();
  }

  private async look(sessionId: string, w: Watched): Promise<void> {
    w.readAt = Date.now();
    const rows = await this.ctx.terminalScreen(sessionId).rows();
    if (this.ctx.isClosed || this.watched.get(sessionId) !== w) return;
    const session = this.ctx.db.getSession(sessionId);
    if (!session || session.archived || !rows.some((r) => r.trim()) || !this.ctx.isSessionActive(sessionId)) return;
    const menu = parseMenu(rows);
    const key = menu?.key ?? null;
    if (key !== w.key || !w.since) { w.key = key; w.since = Date.now(); }
    const steady = Date.now() - w.since;
    if (steady < STEADY_MS) return this.later(sessionId, w, STEADY_MS - steady + 20);
    if (w.answering) return;

    const pending = this.asked(sessionId);
    if (menu) {
      w.menu = menu;
      this.enter(session, w, menu, pending);
      return;
    }
    w.menu = null;
    w.ignored = null;
    // Without a menu, whatever was asked is settled. A request can be reported
    // a little before its menu is drawn, and an unknown menu shows no input line.
    const settled = pending.filter((x) => Date.now() - x.created_at > HOOK_LEAD_MS && (Boolean(x.payload.menuKey) || hasInputLine(rows)));
    if (settled.length) this.ctx.closeRequests(sessionId, settled);
    if (pending.length > settled.length) this.later(sessionId, w, HOOK_LEAD_MS);
    else w.itemId = null;
  }

  private enter(session: Session, w: Watched, menu: TerminalMenu, pending: NeedsYouItem[]): void {
    if (w.ignored === menu.key) return;
    const hooked = pending.filter((x) => x.payload.hookEvent);
    const item = pending.find((x) => matches(x, menu))
      // A request without anything to compare, e.g. when the command has scrolled away.
      ?? (hooked.length === 1 && !(hooked[0].id === w.itemId && hooked[0].payload.menuKey !== menu.key && menu.body.length) ? hooked[0] : undefined);
    if (w.itemId && w.itemId !== item?.id) {
      const over = pending.filter((x) => x.id === w.itemId);
      if (over.length) this.ctx.closeRequests(session.id, over, true);
    }
    const asked = item?.payload.hookEvent && typeof item.payload.summary === 'string' ? item.payload.summary : '';
    const extra = {
      reason: 'terminal_menu', options: menu.options, menuKey: menu.key,
      prompt: asked ? [asked, menu.note, asked.includes(menu.title) ? '' : menu.title].filter(Boolean).join('\n') : menu.prompt,
    };
    if (item) {
      w.itemId = item.id;
      if (item.payload.menuKey === menu.key) return;
      const data = this.ctx.db.updateNeedsYouPayload(item.id, { ...item.payload, ...extra });
      if (data) this.ctx.sse.broadcast({ type: 'needs_you', data });
      this.ctx.holdForAnswer(session.id);
      return;
    }
    const kind: NeedsYouKind = PERMISSION.test(menu.prompt) ? 'permission' : 'question';
    const data = this.ctx.db.createNeedsYou({
      session_id: session.id, task_id: session.task_id, kind,
      title: clip(menu.title, 120) || '终端里有一个选择在等你', payload: extra,
    });
    w.itemId = data.id;
    this.ctx.holdForAnswer(session.id);
    this.ctx.sse.broadcast({ type: 'needs_you', data });
  }

  /**
   * Chooses for the user. The menu is read again before the first key and before
   * Enter; when it is another one by then, nothing is confirmed.
   * False: the menu had already been answered.
   */
  async answer(item: NeedsYouItem, choice: { index: number } | { allow: boolean }): Promise<boolean> {
    const { ctx } = this;
    const id = item.session_id;
    const read = async () => parseMenu(await ctx.terminalScreen(id).rows());
    // Right after a (re)connect the screen is still empty, or shows lines from before, an old input
    // line among them; that does not mean the menu is gone. Only an input line that stays does.
    let menu = await read();
    let over = false;
    let since = 0;
    if (!menu) {
      await this.wait(async () => {
        const rows = await ctx.terminalScreen(id).rows();
        menu = parseMenu(rows);
        since = hasInputLine(rows) ? since || Date.now() : 0;
        over = since > 0 && Date.now() - since >= STEADY_MS;
        return Boolean(menu) || over;
      });
    }
    this.touch(id);
    if (!menu) {
      if (over || 'allow' in choice) return false;
      throw new MenuError('现在读不到终端里的选择，没有替你确认。请稍后再试，或到终端里选。');
    }
    const asked = menu;
    if (item.payload.menuKey ? item.payload.menuKey !== asked.key : !matches(item, asked)) {
      this.touch(id);
      throw new MenuError('终端里现在是另一个选择，没有替你确认。请刷新后再选。');
    }
    const session = ctx.db.getSession(id);
    const runner = session && ctx.getRunnerForSession(session);
    if (!runner?.writeTerminal) throw new MenuError('终端没有连接');
    const w = this.watched.get(id);
    if (w) w.answering = true;
    try {
      let target = -1;
      if ('index' in choice) {
        target = asked.options.findIndex((o) => o.index === choice.index);
        if (target < 0) throw new MenuError('没有这个选项');
      } else if (choice.allow) {
        target = asked.options.findIndex((o) => YES.test(o.label));
        if (target < 0) throw new MenuError('认不出哪一项是同意，请直接选择选项');
      }
      // A key that outlives its menu lands on the input line: ↓ there selects in the
      // list of subagents, and Esc stops the chat's turn, or the subagent on screen.
      const still = async () => {
        if ((await read())?.key !== asked.key) throw new MenuError('终端里的选择已经关掉了，没有替你确认。');
      };
      if (target < 0) {
        await still();
        await runner.writeTerminal(id, '\x1b');
      } else {
        for (let step = Math.abs(target - asked.selected); step > 0; step -= 1) {
          await still();
          await runner.writeTerminal(id, target > asked.selected ? '\x1b[B' : '\x1b[A');
          await new Promise((resolve) => setTimeout(resolve, 40));
        }
        const there = await this.wait(async () => {
          const now = await read();
          if (!now || now.key !== asked.key) throw new MenuError('终端里的选择变了，没有替你确认。请刷新后再选。');
          return now.selected === target;
        });
        if (!there) throw new MenuError('没能把光标移到这一项，没有替你确认。请在终端里选择。');
        await runner.writeTerminal(id, '\r');
      }
      await this.wait(async () => (await read())?.key !== asked.key);
      return true;
    } finally {
      if (w) { w.answering = false; w.menu = null; w.itemId = null; w.key = null; w.since = 0; }
      this.touch(id);
    }
  }

  private async wait(done: () => Promise<boolean>): Promise<boolean> {
    for (const end = Date.now() + MOVE_TIMEOUT_MS; Date.now() < end;) {
      if (await done()) return true;
      await new Promise((resolve) => setTimeout(resolve, 60));
    }
    return false;
  }
}

/** What a hook knows about a request, for someone who does not look at the terminal. */
export function describeRequest(toolName: string | undefined, input: Record<string, unknown>, agent: string | null): {
  title: string; prompt: string; kind: NeedsYouKind; options?: Array<{ index: number; label: string }>;
} {
  const questions = Array.isArray(input.questions) ? input.questions as Array<Record<string, unknown>> : [];
  const text = (value: unknown) => (typeof value === 'string' ? value.trim() : '');
  const who = agent ? `（${agent}）` : '';
  if (questions.length) {
    const q = questions[0];
    const options = (Array.isArray(q.options) ? q.options as Array<Record<string, unknown>> : [])
      .map((o, i) => ({ index: i + 1, label: [text(o.label), text(o.description)].filter(Boolean).join(' ') }));
    return { title: `${clip(text(q.question), 120)}${who}`, prompt: questions.map((x) => text(x.question)).join('\n'), kind: 'question', options };
  }
  if (toolName === 'ExitPlanMode') return { title: `计划等你确认${who}`, prompt: clip(text(input.plan), 1200), kind: 'question' };
  const what = text(input.command) || text(input.file_path) || text(input.notebook_path) || text(input.url)
    || (Object.keys(input).length ? JSON.stringify(input) : '');
  return {
    title: `请求权限：${toolName ?? 'Claude'}${who}`, kind: 'permission',
    prompt: [text(input.description), clip(what, 600)].filter(Boolean).join('\n'),
  };
}

