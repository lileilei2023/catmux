// What the accounts behind the CLIs have used up, and how large their context
// windows are. Nothing asks a model or polls by itself: the numbers are files
// the CLIs leave on the executor (see status-line.ts; Codex writes them into its
// transcript), read in the subagent tracker's command after a chat has moved.

import type { AgentCli, AgentLimits, LimitWindow, Session, SseEnvelope } from '@relay/shared';
import type { RouteContext } from '../routes/context.js';
import { shellQuoteRemotePath } from './remote/ssh-control.js';

const SOON_MS = 1_000;
/** While a chat works, its numbers are read this often at most. */
const GAP_MS = 10_000;
/** The status line runs shortly after an answer; a read before that does not count. */
const SETTLE_MS = 900;
/** How long a chat may take until its first numbers are there. */
const START_MS = 30_000;
const TOUCH_MS = 60_000;
const MAX_TIMER_MS = 2 ** 31 - 1;

type Json = Record<string, unknown>;
const record = (v: unknown): Json => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {});
const number = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);

interface Stored {
  plan: string | null;
  five_hour: LimitWindow | null;
  seven_day: LimitWindow | null;
  updated_at: number;
  /** When these values were first seen, by the executor's clock. The chat with the latest change is right. */
  since: number;
}

export interface LimitsRequest { host: string; script: string; at: number; ids: string[] }

export class LimitsTracker {
  /** Keyed by "<host id>/<agent>". */
  private readonly stored = new Map<string, Stored>();
  /** Chats to read, and since when. */
  private readonly wanted = new Map<string, number>();
  /** Chats in the middle of a turn. */
  private readonly live = new Set<string>();
  private readonly readAt = new Map<string, number>();
  private readonly terminalAt = new Map<string, number>();
  private timer?: NodeJS.Timeout;

  constructor(private readonly ctx: Pick<RouteContext, 'db' | 'sse' | 'isClosed' | 'isSessionActive' | 'subagents'>) {
    for (const row of ctx.db.listAgentLimits()) {
      try { this.stored.set(`${row.host_id}/${row.agent}`, JSON.parse(row.data_json) as Stored); } catch { /* Read anew. */ }
    }
    ctx.sse.listen((e) => this.observe(e));
    this.arm();
  }

  close(): void {
    clearTimeout(this.timer);
  }

  list(now = Date.now()): AgentLimits[] {
    return [...this.stored.keys()].map((key) => this.view(key, now))
      .filter((l) => l.host_id === null || this.ctx.db.getRemoteHost(l.host_id));
  }

  private view(key: string, now = Date.now()): AgentLimits {
    const { since: _, ...s } = this.stored.get(key)!;
    const [host, agent] = key.split('/');
    const window = (w: LimitWindow | null) => (w && w.resets_at <= now ? { used_pct: 0, resets_at: w.resets_at, stale: true } : w);
    return { agent: agent as AgentCli, host_id: host || null, ...s, five_hour: window(s.five_hour), seven_day: window(s.seven_day) };
  }

  // ---- When to read ----

  private observe(e: SseEnvelope): void {
    if (this.ctx.isClosed) return;
    if (e.type === 'usage') {
      if (!e.data.delta.isSubagent && this.ctx.isSessionActive(e.data.sessionId)) this.look(e.data.sessionId, GAP_MS);
    } else if (e.type === 'session') {
      const { id, status } = e.data;
      if (status !== 'running' && status !== 'needs_you') { if (this.live.delete(id)) this.look(id); } // The turn is over.
      else if (this.ctx.isSessionActive(id)) this.live.add(id);
    } else if (e.type === 'terminal') {
      // Codex reports nothing else while it works.
      const { sessionId } = e.data;
      if (Date.now() < (this.terminalAt.get(sessionId) ?? 0)) return;
      this.terminalAt.set(sessionId, Date.now() + GAP_MS);
      if (this.ctx.db.getSession(sessionId)?.agent_cli === 'codex') this.look(sessionId, GAP_MS, true);
    } else if (e.type === 'session_deleted') {
      this.live.delete(e.data.id);
      this.terminalAt.delete(e.data.id);
    }
  }

  /** Read a chat's numbers soon; with `gap` not right after the last time. */
  look(sessionId: string, gap = 0, wait = false): void {
    const session = this.ctx.db.getSession(sessionId);
    if (!session || !readable(session)) return;
    const host = session.remote_host_id ?? '';
    this.wanted.set(sessionId, Date.now());
    this.ctx.subagents.wake(host, wait ? gap : Math.max(SOON_MS, (this.readAt.get(host) ?? 0) + gap - Date.now()));
  }

  waiting(host: string): boolean {
    return [...this.wanted.keys()].some((id) => (this.ctx.db.getSession(id)?.remote_host_id ?? '') === host);
  }

  // ---- Reading ----

  /** What to add to the command that goes to this executor anyway; null when no chat there has moved. */
  request(host: string): LimitsRequest | null {
    const sessions: Session[] = [];
    for (const id of new Set([...this.wanted.keys(), ...this.live])) {
      const session = this.ctx.db.getSession(id);
      if (!session || !readable(session)) { this.wanted.delete(id); this.live.delete(id); }
      else if ((session.remote_host_id ?? '') === host) sessions.push(session);
    }
    if (sessions.length === 0) return null;
    const codex = sessions.some((s) => s.agent_cli === 'codex');
    return {
      host, at: Date.now(), ids: sessions.map((s) => s.id),
      script: [codex ? CODEX_FUNCTION : '', ...sessions.map((s) => {
        const external = /^[\w-]+$/.test(s.claude_session_id ?? '') ? s.claude_session_id! : '';
        if (s.agent_cli === 'codex') return `codex ${s.id} ${shellQuoteRemotePath(s.cwd)} ${external}`;
        return external ? `f="$HOME/.relay/status/${external}.json"; [ -f "$f" ] && { echo "@C ${s.id}"; cat "$f"; }` : '';
      })].join('\n'),
    };
  }

  ingest(request: LimitsRequest, output: string): void {
    // A chat that is only starting has written nothing yet; that takes longer on a busy machine.
    const found = new Set([...output.matchAll(/^@[CX] (\S+)$/gm)].map((m) => m[1]));
    for (const id of request.ids) {
      if ((this.wanted.get(id) ?? Infinity) <= request.at - (found.has(id) ? SETTLE_MS : START_MS)) this.wanted.delete(id);
    }
    this.readAt.set(request.host, request.at);
    const lines = output.split('\n');
    lines.forEach((line, i) => {
      const mark = /^@([CX]) (\S+)$/.exec(line);
      const session = mark && this.ctx.db.getSession(mark[2]);
      if (!session) return;
      try {
        const data = record(JSON.parse(lines[i + 1]));
        if (mark[1] === 'C') this.claude(session, data); else this.codex(session, data);
      } catch {
        // Nothing there yet.
      }
    });
  }

  private claude(session: Session, s: Json): void {
    // The transcript has the tokens of the newest request; this file may be a moment behind it.
    // Claude's own percentage counts to where it compacts by itself, well before the
    // model's full window. That is the room that matters, and what the terminal shows.
    const tokens = number(s.context_tokens);
    const used = number(s.context_used);
    const room = tokens && used && used >= 2 ? Math.round((tokens / used) * 100) : number(s.context_window);
    this.context(session, room, session.context_tokens ? null : tokens, s.model);
    const at = number(s.at);
    const since = number(s.limits_at);
    const windows = record(s.rate_limits);
    const read = (key: string): LimitWindow | null => {
      const w = record(windows[key]);
      const used = number(w.used_percentage);
      const resets = number(w.resets_at);
      return used === null || !resets ? null : { used_pct: Math.min(100, used), resets_at: resets * 1000 };
    };
    const five = read('five_hour');
    const seven = read('seven_day');
    if (!at || !since || (!five && !seven)) return;
    // Claude leaves out a window that has ended; what is known about it stays.
    const old = this.stored.get(keyOf(session));
    this.save(session, {
      plan: null, five_hour: five ?? old?.five_hour ?? null, seven_day: seven ?? old?.seven_day ?? null,
      updated_at: at * 1000, since: since * 1000,
    });
  }

  private codex(session: Session, line: Json): void {
    const at = Date.parse(String(line.timestamp));
    const payload = record(line.payload);
    if (payload.type !== 'token_count' || !at) return;
    const info = record(payload.info);
    this.context(session, number(info.model_context_window), number(record(info.last_token_usage).input_tokens));
    const limits = record(payload.rate_limits);
    const found: Pick<Stored, 'five_hour' | 'seven_day'> = { five_hour: null, seven_day: null };
    for (const w of [record(limits.primary), record(limits.secondary)]) {
      const used = number(w.used_percent);
      const minutes = number(w.window_minutes);
      const inSeconds = number(w.resets_in_seconds);
      const resets = number(w.resets_at) ? number(w.resets_at)! * 1000 : inSeconds === null ? null : at + inSeconds * 1000;
      if (used === null || minutes === null || resets === null) continue;
      const window = { used_pct: Math.min(100, used), resets_at: resets };
      if (Math.abs(minutes - 300) <= 30) found.five_hour = window;
      else if (Math.abs(minutes - 10_080) <= 1_440) found.seven_day = window;
    }
    // Behind an API key or a gateway there are no limits, which is worth knowing too.
    this.save(session, { plan: typeof limits.plan_type === 'string' ? limits.plan_type : null, ...found, updated_at: at, since: at });
  }

  private context(session: Session, window: number | null, tokens: number | null, model?: unknown): void {
    const saved = this.ctx.db.saveContext(session.id, {
      ...(window ? { window } : {}), ...(tokens ? { tokens } : {}), ...(window && typeof model === 'string' ? { model } : {}),
    });
    if (saved) this.ctx.sse.broadcast({ type: 'session', data: saved });
  }

  private save(session: Session, next: Stored): void {
    const key = keyOf(session);
    const old = this.stored.get(key);
    if (old && next.since < old.since) return;
    const same = (a: LimitWindow | null, b: LimitWindow | null) => a?.used_pct === b?.used_pct && a?.resets_at === b?.resets_at;
    if (old && same(old.five_hour, next.five_hour) && same(old.seven_day, next.seven_day) && old.plan === next.plan) {
      if (next.updated_at < old.updated_at + TOUCH_MS) { old.since = next.since; return; }
    }
    this.stored.set(key, next);
    this.ctx.db.saveAgentLimits(session.remote_host_id ?? '', session.agent_cli ?? 'claude', next);
    this.ctx.sse.broadcast({ type: 'limits', data: this.view(key) });
    this.arm();
  }

  /** Tells the browsers when a window ends. */
  private arm(): void {
    clearTimeout(this.timer);
    const now = Date.now();
    const ends = [...this.stored.values()].flatMap((s) => [s.five_hour?.resets_at ?? 0, s.seven_day?.resets_at ?? 0]).filter((t) => t > now);
    if (ends.length === 0) return;
    const next = Math.min(...ends);
    this.timer = setTimeout(() => {
      if (this.ctx.isClosed) return;
      const time = Date.now();
      for (const [key, s] of this.stored) {
        if ([s.five_hour, s.seven_day].some((w) => w && w.resets_at > now && w.resets_at <= time)) this.ctx.sse.broadcast({ type: 'limits', data: this.view(key, time) });
      }
      this.arm();
    }, Math.min(next - now + 50, MAX_TIMER_MS));
    this.timer.unref?.();
  }
}

const keyOf = (s: Session) => `${s.remote_host_id ?? ''}/${s.agent_cli ?? 'claude'}`;
const readable = (s: Session) => s.runner_mode === 'native' && ['claude', 'codex'].includes(s.agent_cli ?? 'claude');

/**
 * codex SESSION FOLDER [THREAD]: the newest token count of the chat's transcript.
 * A new chat's thread id is unknown, so it is the one last written for that
 * folder by a Codex somebody types into, not by one of Relay's own jobs. (Old
 * versions of bash need both parentheses around a pattern inside "$()".)
 */
const CODEX_FUNCTION = `codex() {
  c="\${CODEX_HOME:-$HOME/.codex}/sessions"
  if [ -n "$3" ]; then f=$(find "$c" -name "rollout-*-$3.jsonl" 2>/dev/null | head -n 1)
  else
    w=$(cd "$2" 2>/dev/null && pwd -P) || return 0
    f=$(find "$c" -name 'rollout-*.jsonl' -mmin -60 -exec ls -t {} + 2>/dev/null | head -n 20 | while IFS= read -r g; do
      m=$(head -c 4096 "$g" | LC_ALL=C tr -d '\\000')
      case $m in (*'"originator":"codex_exec"'*) ;; (*"\\"cwd\\":\\"$w\\""*) printf '%s\\n' "$g"; break;; esac
    done)
  fi
  [ -f "$f" ] || return 0
  echo "@X $1"; tail -c 262144 "$f" | LC_ALL=C grep -a '"type":"token_count"' | tail -n 1
}`;
