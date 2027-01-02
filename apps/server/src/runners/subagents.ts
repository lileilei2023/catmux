// Follows the subagents of Claude chats without asking any model: Claude Code
// writes each one to <chat>/subagents/agent-<id>.jsonl with a .meta.json beside
// it. One command per executor reads what was added to all of them.
//
// A run is over when Claude was told so (tool result, task notification) or its
// meta file says finished. The answer to a background launch is neither.
//
// Codex chats too: Codex writes each of its agents to a record of its own
// (~/.codex/sessions/…/rollout-…-<thread>.jsonl) whose first line names the
// parent thread, and writes there when a turn starts and ends.
//
// A Claude chat can also start Codex itself, with `codex exec` in its shell.
// Nothing in Codex's record names the chat, but the process does: it inherits
// CLAUDE_CODE_SESSION_ID and keeps its record open while it runs. It may
// outlive the chat, so it is over when its record or its process says so.

import type { Run, Session, SessionEvent, SubagentEventPayload, TaskNotice, ToolUseEventPayload } from '@relay/shared';
import type { RouteContext } from '../routes/context.js';
import { readUsage, UsageMeter } from '../usage/meter.js';
import { contextWindow, requestCostUsd } from '../usage/pricing.js';
import { agentName, CODEX_AGENT_ALSO, CODEX_AGENT_TYPES, CODEX_META_GREP, CodexAgentLog, parseCodexAgentMeta } from './codex-transcript.js';
import { shellQuote } from './remote/ssh-control.js';
import { linesFunction, plainExec } from './transcript-files.js';
import { EDIT_TOOL_NAMES, SUBAGENT_TOOL_NAMES } from './transcript-parser.js';

const TICK_MS = 4_000;
const SOON_MS = 1_000;
const MAX_BACKOFF_MS = 60_000;
/** Transcripts without a "finished" field: the last turn is over and nothing followed. */
const QUIET_MS = 60_000;
/** No sign of life, and no word on whether the chat still runs. */
const GIVE_UP_MS = 10 * 60_000;
const DEAD_MS = 10_000;
/** How long to look for the first answer of a subagent that was sent a new message. */
const RESUME_MS = 5 * 60_000;
const CODEX_UNKNOWN = '没有足够的 Codex 记录确认当前状态';
const CODEX_SCAN_MS = 30_000;
const MAX_BYTES = 256 * 1024;
/** How long to look closely for a `codex exec` after the command that starts one; later every CODEX_SCAN_MS. */
const CODEX_EXEC_MS = 5 * 60_000;
/** Its process is gone and its record silent: nobody will finish it. */
const CODEX_EXEC_DEAD_MS = 20_000;

/** Sets $P: one line "<Claude session or -> <record>" for every record a running Codex has open. */
const CODEX_OPEN = `codexopen() { if [ -r /proc/self/environ ]; then
find /proc/[0-9]*/fd -lname '*/rollout-*.jsonl' 2>/dev/null | while IFS= read -r l; do p=\${l#/proc/}; echo "\${p%%/*} $(readlink "$l")"; done
else PATH="$PATH:/usr/sbin" lsof -nP -w -a -u "$(id -u)" -c codex -Fpn 2>/dev/null | awk '/^p/ { p = substr($0, 2) } /^n.*\\/rollout-[^\\/]*\\.jsonl$/ { print p " " substr($0, 2) }'
fi | sort -u | while read -r p f; do
s=$(if [ -r /proc/self/environ ]; then tr '\\0' '\\n' < "/proc/$p/environ"; else ps -Eww -o command= -p "$p" | tr ' ' '\\n'; fi 2>/dev/null | sed -n 's/^CLAUDE_CODE_SESSION_ID=//p' | head -n 1)
echo "\${s:--} $f"; done; }
P=$(codexopen)`;

type Json = Record<string, unknown>;
const isRecord = (v: unknown): v is Json => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

/** Whether a tool call may start `codex exec`, also by way of a script it writes. */
const startsCodex = (name: string, input: Json): boolean =>
  (name === 'Bash' || name === 'Write') && /\bcodex\b[^]*\bexec\b|\bcodex\s+e\s/.test(String(input.command ?? input.content ?? ''));

/** First line that says something, without markdown marks; a heading only when there is nothing else. */
export function oneLine(text: string | null | undefined): string | null {
  const lines = (text ?? '').split('\n').filter((l) => /[\p{L}\p{N}]/u.test(l));
  const line = (lines.find((l) => !/^\s*#/.test(l)) ?? lines[0])?.replace(/^[\s#>*\-]+|\*\*|`|\s+$/g, '');
  return line ? (line.length > 160 ? `${line.slice(0, 159)}…` : line) : null;
}

/** Prints a Codex record: $t is the thread, $f its record, $o where to read on; the first line only from the start. */
const CODEX_READ = `echo "@F $t $f"; [ "$o" = 0 ] && { printf '@M '; head -n 1 "$f" | grep -oE ${shellQuote(CODEX_META_GREP)} | tr '\\n' ' '; echo; }
clines "$f" $o`;

/** Running totals of one transcript. Always built from its first byte. */
class AgentLog {
  offset = 0;
  /** Read, but not in the run yet: more of the file was to come. */
  unsaved = false;
  grewAt = Date.now();
  startedAt: number | null = null;
  lastAt: number | null = null;
  lastText: string | null = null;
  /** The newest message ended the turn, so nothing is pending. */
  turnOver = false;
  model: string | null = null;
  private readonly meter = new UsageMeter();
  private readonly requests = new Set<string>();
  private readonly sum = { input: 0, read: 0, write: 0, output: 0 };
  private cost: number | null = null;
  private context: number | null = null;
  private current = { id: '', cost: 0 };
  private firstEditAt: number | null = null;
  private beforeEdit: number | null = null;

  /** Returns the tool calls on the line. */
  read(record: Json): Json[] {
    const message = record.message;
    if (record.type !== 'assistant' || !isRecord(message)) return [];
    const at = Date.parse(String(record.timestamp)) || Date.now();
    this.startedAt ??= at;
    this.lastAt = at;
    const id = typeof message.id === 'string' ? message.id : `line-${at}`;
    if (typeof message.model === 'string' && !message.model.startsWith('<')) this.model = message.model;
    if (isRecord(message.usage)) {
      const n = (key: string) => Number((message.usage as Json)[key]) || 0;
      this.context = n('input_tokens') + n('cache_read_input_tokens') + n('cache_creation_input_tokens') || this.context;
    }
    const delta = isRecord(message.usage) ? this.meter.add(id, this.model ?? undefined, readUsage(message.usage)) : null;
    if (delta) {
      this.requests.add(id);
      this.sum.input += delta.inputTokens; this.sum.read += delta.cacheReadTokens;
      this.sum.write += delta.cacheCreateTokens; this.sum.output += delta.outputTokens;
      if (this.current.id !== id) this.current = { id, cost: 0 };
      if (delta.costUsd != null) {
        this.cost = (this.cost ?? 0) + delta.costUsd;
        this.current.cost += delta.costUsd;
      }
    }
    const stop = message.stop_reason;
    this.turnOver = typeof stop === 'string' && stop !== 'tool_use' && stop !== 'pause_turn';
    const blocks = Array.isArray(message.content) ? message.content.filter(isRecord) : [];
    for (const block of blocks) if (block.type === 'text' && typeof block.text === 'string') this.lastText = block.text;
    const tools = blocks.filter((b) => b.type === 'tool_use');
    // How newer versions hand in their answer: the call ends the run.
    const answer = tools.find((b) => b.name === 'SubagentHandback');
    if (answer) {
      this.turnOver = true;
      if (isRecord(answer.input) && typeof answer.input.message === 'string') this.lastText = answer.input.message;
    }
    if (this.firstEditAt === null && tools.some((b) => EDIT_TOOL_NAMES.has(String(b.name)))) {
      this.firstEditAt = at;
      if (this.cost !== null) this.beforeEdit = this.cost - (this.current.id === id ? this.current.cost : 0);
    }
    return tools;
  }

  totals(): Partial<Run> {
    return {
      model: this.model ?? undefined, requests: this.requests.size, log_bytes: this.offset,
      context_tokens: this.context, context_window: contextWindow(this.model),
      input_tokens: this.sum.input, cache_read_tokens: this.sum.read, cache_write_tokens: this.sum.write,
      output_tokens: this.sum.output, cost_usd: this.cost,
      first_edit_at: this.firstEditAt, before_edit_cost_usd: this.beforeEdit,
    };
  }
}

interface AgentFile { id: string; meta: Json | null; records: Json[]; bytes: number; size: number }
interface CodexFile { id: string; path: string; meta: string | null; records: Json[]; bytes: number; size: number }
/** A Codex subagent's record as far as it was read. */
interface CodexFollow { log: CodexAgentLog; offset: number; grewAt: number; aliveAt?: number; unsaved: boolean; name: string | null; nickname: string | null }
/** Older records: how long one of a chat may be quiet and still be looked for again. */
const CODEX_LOOK_DAYS = 30;
interface Host { timer?: NodeJS.Timeout; due: number; busy: boolean; again: boolean; failures: number }

export class SubagentTracker {
  private readonly logs = new Map<string, AgentLog>();
  private readonly codex = new Map<string, CodexFollow>();
  /** Runs that ended while part of the transcript may be unread, with a time limit. */
  private readonly owed = new Map<string, number>();
  /** Claude subagents that were sent a message and have not answered it yet. */
  private readonly resumed = new Map<string, { at: number; since: number; call: string; requests: number; was: Pick<Run, 'status' | 'ended_at'> }>();
  /** Chats whose whole folder is to be listed, to find what was missed. */
  private readonly full = new Set<string>();
  private readonly wasActive = new Set<string>();
  private readonly codexScannedAt = new Map<string, number>();
  /** Claude chats that may have started a `codex exec`, and until when to look closely. */
  private readonly codexExecUntil = new Map<string, number>();
  /** Transcripts that belong to no known run, and how often they were seen. */
  private readonly nameless = new Map<string, number>();
  private readonly hosts = new Map<string, Host>();
  /** A round that is under way when this is set must not touch the database again. */
  private closed = false;

  constructor(private readonly ctx: Pick<RouteContext, 'db' | 'sse' | 'isClosed' | 'isSessionActive' | 'remoteSshOpts' | 'limits'>) {}

  /** Chats whose transcript is on disk; the others report their own numbers. */
  follows(session: Pick<Session, 'runner_mode' | 'agent_cli'>): boolean {
    return session.runner_mode === 'native' && ['claude', 'codex'].includes(session.agent_cli ?? 'claude');
  }

  private isCodex(session: Pick<Session, 'agent_cli'>): boolean {
    return session.agent_cli === 'codex';
  }

  /** A `codex exec` the Claude chat started in its shell. */
  private isExec(session: Pick<Session, 'agent_cli'>, run: Run): boolean {
    return run.agent === 'codex' && !this.isCodex(session);
  }

  private mayStartCodex(session: Session, name: string, input: Json): void {
    if (this.isCodex(session) || !startsCodex(name, input)) return;
    this.codexExecUntil.set(session.id, Date.now() + CODEX_EXEC_MS);
    this.look(session.id);
  }

  /** After a start: settle what was running when Relay went away. */
  resume(): void {
    for (const session of this.ctx.db.listSessions()) {
      if (!this.follows(session)) continue;
      const runs = this.runs(session.id);
      if (runs.some((r) => r.status === 'running') || (this.isCodex(session) && runs.length)) this.look(session.id);
      else if (session.active_subagents > 0) this.count(session.id);
    }
  }

  /** The chat's process is up: catch up with everything in its folder. */
  scan(sessionId: string): void {
    this.wasActive.add(sessionId);
    this.look(sessionId);
  }

  /**
   * The chat goes on under another id, and Claude's process has ended: take in
   * what its subagents left in the old folder, then settle them. The runs keep
   * the path of their transcript, so their logs stay readable.
   */
  async leave(session: Session): Promise<void> {
    if (!this.follows(session) || !this.runs(session.id).some((r) => r.status === 'running' || this.owed.has(r.id))) return;
    const key = session.remote_host_id ?? '';
    const host = this.hosts.get(key) ?? { due: Infinity, busy: false, again: false, failures: 0 };
    this.hosts.set(key, host);
    while (host.busy && !this.isClosed) await new Promise((resolve) => setTimeout(resolve, 50));
    host.busy = true;
    try {
      this.full.add(session.id);
      while (await this.poll(key) === 0);
    } catch {
      // Out of reach; what was read so far has to do.
    } finally {
      host.busy = false;
    }
    if (this.isClosed) return;
    for (const run of this.runs(session.id)) {
      if (this.isExec(session, run)) continue; // Goes on by itself, and is followed by its own record.
      if (run.status === 'running') this.stopped(session.id, run);
      this.owed.delete(run.id);
      this.forget(run.id);
    }
    this.scheduleHost(key, TICK_MS);
  }

  private get isClosed(): boolean {
    return this.closed || this.ctx.isClosed;
  }

  close(): void {
    this.closed = true;
    for (const host of this.hosts.values()) clearTimeout(host.timer);
    this.hosts.clear();
  }

  observe(sessionId: string, event: SessionEvent): void {
    if (event.kind !== 'tool_use' && event.kind !== 'subagent' && event.kind !== 'tool_result') return;
    const session = this.ctx.db.getSession(sessionId);
    if (!session || !this.follows(session)) return;
    if (event.kind === 'tool_result') {
      if (typeof event.payload.toolUseId !== 'string') return;
      if (!this.isCodex(session)) { this.refused(session, event.payload); return; }
      const run = this.ctx.db.flow.findRun(sessionId, event.payload.toolUseId);
      if (run?.kind !== 'subagent' || run.log_ref || run.ended_at !== null) return;
      const content = typeof event.payload.content === 'string' ? event.payload.content : '';
      let result: unknown;
      try { result = JSON.parse(content); } catch { /* plain terminal output */ }
      if (event.payload.isError || (isRecord(result) && (result.success === false || typeof result.error === 'string'))) {
        this.ended(session, run, 'failed', (isRecord(result) ? oneLine(String(result.error ?? result.message ?? '')) : null)
          ?? oneLine(content) ?? 'Codex 未能启动子任务', event.created_at);
      } else if (isRecord(result)) {
        const id = typeof result.agent_id === 'string' && /^[\w-]+$/.test(result.agent_id) &&
          !this.runs(sessionId).some(r => r.external_id === result.agent_id) ? result.agent_id : undefined;
        if (id || typeof result.task_name === 'string') {
          this.save(run.id, { ...(id ? { external_id: id } : {}), status: 'running', summary: null });
          this.count(sessionId);
          this.look(sessionId);
        }
      }
      return;
    }
    if (event.kind === 'tool_use') {
      const { toolUseId, name, input } = event.payload as unknown as ToolUseEventPayload;
      this.mayStartCodex(session, name, input);
      if (SUBAGENT_TOOL_NAMES.has(name) && toolUseId) this.launched(session, toolUseId, input, event.created_at);
      else if (name === 'SendMessage' || name === 'resume_agent') {
        const under = event.parent_tool_use_id ? this.ctx.db.flow.findRun(sessionId, event.parent_tool_use_id) : null;
        const run = under ?? this.runs(sessionId).find((r) => r.external_id && r.external_id === input.to)
          ?? (this.isCodex(session) ? this.codexRunNamed(session, agentName(input.to)) : undefined);
        if (run && run.status !== 'running') {
          if (this.isCodex(session) || run.agent !== 'claude') this.owed.set(run.id, event.created_at + RESUME_MS);
          else if (Date.now() - event.created_at < RESUME_MS) this.reopen(session, run, typeof toolUseId === 'string' ? toolUseId : '', event.created_at);
          this.schedule(session, SOON_MS);
        }
      }
      return;
    }
    const p = event.payload as unknown as SubagentEventPayload;
    if (!p.parentToolUseId) { this.look(sessionId); return; } // From a hook, which knows no tool call.
    const run = this.ctx.db.flow.findRun(sessionId, p.parentToolUseId);
    if (!run) return;
    if (p.agentId && !run.external_id) this.save(run.id, { external_id: p.agentId });
    if (p.state === 'completed' || p.state === 'failed') {
      this.ended(session, run, p.state === 'completed' ? 'passed' : 'failed', p.summary, event.created_at);
    }
  }

  /**
   * It takes up its work again from the moment it is told to, not only once its record shows that: until then
   * nothing that was read before says it is over.
   */
  private reopen(session: Session, run: Run, call: string, at: number): void {
    this.resumed.set(run.id, { at, since: Date.now(), call, requests: run.requests ?? 0, was: { status: run.status, ended_at: run.ended_at } });
    this.owed.delete(run.id);
    this.save(run.id, { status: 'running', ended_at: null });
    this.count(session.id);
  }

  /** The message did not reach it. */
  private refused(session: Session, payload: Json): void {
    const found = [...this.resumed].find(([, x]) => x.call === payload.toolUseId);
    if (!found) return;
    let result: unknown;
    try { result = JSON.parse(String(payload.content)); } catch { /* plain text */ }
    if (payload.isError || (isRecord(result) && result.success === false)) this.unresume(session.id, found[0]);
  }

  private unresume(sessionId: string, runId: string): void {
    const was = this.resumed.get(runId)?.was;
    this.resumed.delete(runId);
    if (!was || this.ctx.db.flow.getRun(runId)?.status !== 'running') return;
    this.save(runId, was);
    this.forget(runId);
    this.count(sessionId);
  }

  notice(sessionId: string, n: TaskNotice): void {
    const session = this.ctx.db.getSession(sessionId);
    if (!session || !this.follows(session)) return;
    const run = this.runs(sessionId).find((r) =>
      (n.taskId && r.external_id === n.taskId) || (n.toolUseId && r.tool_use_id === n.toolUseId));
    if (!run) return; // A shell command in the background.
    const status = n.status === 'completed' ? 'passed' : n.status === 'failed' ? 'failed' : 'interrupted';
    this.ended(session, run, status, n.result, n.at);
  }

  // ---- State ----

  private runs(sessionId: string): Run[] {
    return this.ctx.db.flow.listRuns({ sessionId }).filter((r) => r.kind === 'subagent');
  }

  private save(id: string, patch: Partial<Run>): void {
    const run = this.ctx.db.flow.updateRun(id, patch);
    if (run) this.ctx.sse.broadcast({ type: 'run', data: run });
  }

  private count(sessionId: string): void {
    const active = this.runs(sessionId).filter((r) => r.status === 'running').length;
    if (this.ctx.db.getSession(sessionId)?.active_subagents === active) return;
    const session = this.ctx.db.updateSession(sessionId, { active_subagents: active });
    if (session) this.ctx.sse.broadcast({ type: 'session', data: session });
  }

  private launched(session: Session, toolUseId: string, input: Json, at: number, parent?: Run): Run {
    const { flow } = this.ctx.db;
    const known = flow.findRun(session.id, toolUseId);
    const taskId = known?.task_id ?? this.laneOf(session, input, at) ?? parent?.task_id ?? null;
    if (known) {
      if (taskId !== known.task_id) this.save(known.id, { task_id: taskId });
      return known;
    }
    // The disk scan can see a child before the parent event is replayed.
    if (this.isCodex(session) && !toolUseId.startsWith('codex-')) {
      const name = agentName(input.task_name);
      const matches = this.runs(session.id).filter(r => r.tool_use_id === `codex-${r.external_id}` &&
        r.started_at >= at && r.started_at - at < RESUME_MS &&
        (r.title === name || r.title.split(/[ ·：]/)[0] === name));
      if (matches.length === 1) {
        const rebound = flow.updateRun(matches[0].id, { tool_use_id: toolUseId, task_id: taskId ?? matches[0].task_id })!;
        this.ctx.sse.broadcast({ type: 'run', data: rebound });
        return rebound;
      }
    }
    const exec = !this.isCodex(session) && toolUseId.startsWith('codex-');
    const run = flow.createRun({
      project_id: session.project_id, session_id: session.id, task_id: taskId, kind: 'subagent', agent: exec || this.isCodex(session) ? 'codex' : 'claude',
      title: oneLine(String(input.description ?? input.prompt ?? '')) ?? '子任务', tool_use_id: toolUseId, started_at: at,
      ...(this.isCodex(session) ? { status: 'waiting', summary: CODEX_UNKNOWN } : {}),
    });
    this.ctx.sse.broadcast({ type: 'run', data: run });
    this.count(session.id);
    // Codex names the record of a new agent nowhere in the chat: it is looked for.
    if (this.isCodex(session)) this.full.add(session.id);
    this.schedule(session, SOON_MS);
    return run;
  }

  /** The lane whose worktree the brief names, else the only one this chat is working on. */
  private laneOf(session: Session, input: Json, at: number): string | null {
    const lanes = this.ctx.db.listTasks({ projectId: session.project_id }).filter((t) => t.worktree_path);
    const brief = JSON.stringify(input);
    // Research before there are lanes belongs to none of them.
    if (brief.includes('[saidone-run:')) return null;
    const named = lanes.filter((t) => {
      for (let i = brief.indexOf(t.worktree_path!); i >= 0; i = brief.indexOf(t.worktree_path!, i + 1)) {
        // "/wt/lane-1" is not "/wt/lane-10".
        if (!/[\w-]/.test(brief[i + t.worktree_path!.length] ?? '')) return true;
      }
      return false;
    }).sort((a, b) => b.worktree_path!.length - a.worktree_path!.length)[0];
    if (named) return named.id;
    const working = lanes.filter((t) => t.session_id === session.id && t.created_at <= at &&
      (t.status === 'running' || t.status === 'repairing' || t.status === 'verifying'));
    return working.length === 1 ? working[0].id : null;
  }

  private ended(session: Session, run: Run, status: Run['status'], result: string | null | undefined, at: number): void {
    // A notice can be repeated after the subagent was already sent back to work.
    if (at <= (this.resumed.get(run.id)?.at ?? -Infinity)) return;
    this.resumed.delete(run.id);
    if (run.status === 'running' && (this.logs.get(run.id)?.lastAt ?? 0) > at + 2_000) return;
    if (run.status === status) return;
    this.save(run.id, {
      status, summary: oneLine(result) ?? run.summary, ended_at: Math.max(at, run.ended_at ?? 0),
    });
    this.owed.set(run.id, 0);
    this.count(session.id);
    this.schedule(session, SOON_MS);
  }

  // ---- Reading ----

  private look(sessionId: string): void {
    const session = this.ctx.db.getSession(sessionId);
    if (!session || !this.follows(session)) return;
    this.full.add(sessionId);
    this.schedule(session, SOON_MS);
  }

  /** Come by an executor soon, for what else is read there in the same command. */
  wake(hostKey: string, delay: number): void {
    this.scheduleHost(hostKey, delay);
  }

  private schedule(session: Pick<Session, 'remote_host_id'>, delay: number): void {
    this.scheduleHost(session.remote_host_id ?? '', delay);
  }

  private scheduleHost(key: string, delay: number): void {
    if (this.isClosed) return;
    const host = this.hosts.get(key) ?? { due: Infinity, busy: false, again: false, failures: 0 };
    this.hosts.set(key, host);
    const due = Date.now() + delay;
    if (host.busy) { host.again = true; return; }
    if (host.due <= due) return;
    clearTimeout(host.timer);
    host.due = due;
    host.timer = setTimeout(() => void this.tick(key, host), delay);
    host.timer.unref?.();
  }

  private async tick(key: string, host: Host): Promise<void> {
    host.due = Infinity;
    host.busy = true;
    host.again = false;
    let next: number | null;
    try {
      next = await this.poll(key);
      host.failures = 0;
    } catch {
      if (this.isClosed) return;
      host.failures += 1;
      next = Math.min(TICK_MS * 2 ** host.failures, MAX_BACKOFF_MS);
      // Out of reach and no chat open there: wait for the next sign of life instead.
      const open = [...this.wasActive].some((id) => this.ctx.isSessionActive(id) && (this.ctx.db.getSession(id)?.remote_host_id ?? '') === key);
      if (host.failures > 10 && !open) { next = null; host.failures = 0; }
    }
    host.busy = false;
    if (host.again && next === null) next = SOON_MS;
    if (next !== null) this.scheduleHost(key, next);
  }

  /** One round for one executor. Returns when to come back; null when nothing is left to follow. */
  async poll(hostKey = ''): Promise<number | null> {
    const { db } = this.ctx;
    if (this.isClosed) return null;
    const wanted = new Set(this.full);
    let rescan = false;
    for (const [id, last] of this.codexScannedAt) {
      const session = db.getSession(id);
      if (!session || !this.ctx.isSessionActive(id)) { this.codexScannedAt.delete(id); this.codexExecUntil.delete(id); continue; }
      if ((session.remote_host_id ?? '') !== hostKey) continue;
      rescan = true;
      if (Date.now() - last >= CODEX_SCAN_MS) { wanted.add(id); this.full.add(id); }
    }
    for (const run of db.flow.listRuns({ status: 'running' })) {
      if (run.kind === 'subagent' && run.session_id) wanted.add(run.session_id);
    }
    for (const id of this.owed.keys()) {
      const sessionId = db.flow.getRun(id)?.session_id;
      if (sessionId) wanted.add(sessionId); else this.owed.delete(id);
    }

    const sessions = new Map<string, Session>();
    let unidentified = false;
    const script: string[] = [];
    let execs = false;
    for (const id of wanted) {
      const session = db.getSession(id);
      if (session && (session.remote_host_id ?? '') !== hostKey) continue;
      if (!session) {
        this.full.delete(id);
        for (const run of this.runs(id)) if (run.status === 'running') this.stopped(id, run);
        continue;
      }
      const claudeId = session.claude_session_id;
      if (!claudeId || !/^[\w-]+$/.test(claudeId)) {
        this.full.delete(id);
        this.giveUp(session);
        if (this.isCodex(session) && this.runs(id).some(r => r.status === 'running' || (r.status === 'waiting' && this.ctx.isSessionActive(id)))) {
          this.full.add(id);
          unidentified = true;
        }
        continue;
      }
      sessions.set(id, session);
      if (this.isCodex(session)) { script.push(this.codexScript(session, claudeId, this.full.has(id))); continue; }
      script.push(this.readScript(session, claudeId, this.full.has(id)));
      if (this.full.has(id) || this.runs(id).some((r) => this.isExec(session, r) && (r.status === 'running' || this.owed.has(r.id)))) {
        script.push(this.execScript(session, claudeId));
        execs = true;
      }
    }
    const limits = this.ctx.limits.request(hostKey);
    if (sessions.size === 0 && !limits) return unidentified || rescan ? CODEX_SCAN_MS : null;

    const remote = hostKey ? db.getRemoteHost(hostKey) : null;
    if (hostKey && !remote) throw new Error('执行机不存在');
    const owed = new Set(this.owed.keys());
    const listed = [...sessions.keys()].filter((id) => this.full.has(id));
    const codexLines = execs || [...sessions.values()].some((s) => this.isCodex(s)) ? `\n${linesFunction(CODEX_AGENT_TYPES, MAX_BYTES, 'clines', CODEX_AGENT_ALSO)}` : '';
    const res = await plainExec(remote, this.ctx.remoteSshOpts)(`${limits?.script ?? ''}\n${linesFunction(['assistant'], MAX_BYTES)}${codexLines}\n${execs ? CODEX_OPEN : ''}\n${script.join('\n')}`);
    if (this.isClosed) return null;
    if (res.exitCode !== 0) throw new Error(res.stderr);
    for (const id of listed) this.full.delete(id);

    let more = false;
    const [first, ...parts] = res.stdout.split(/^@S /m);
    if (limits) this.ctx.limits.ingest(limits, first);
    for (const part of parts) {
      const head = part.slice(0, part.indexOf('\n'));
      const session = sessions.get(head.slice(0, head.indexOf(' ')));
      const dir = head.slice(head.indexOf(' ') + 1);
      if (!session) continue;
      if (dir === 'codex') {
        for (const [, thread] of part.matchAll(/^@A (.+)$/gm)) {
          const follow = this.codex.get(this.runs(session.id).find((r) => r.external_id === thread)?.id ?? '');
          if (follow) follow.aliveAt = Date.now();
        }
        for (const file of part.split(/^@F /m).slice(1).map(parseCodexFile)) more = this.ingestCodex(session, file) || more;
        continue;
      }
      for (const file of part.split(/^@F /m).slice(1).map(parseFile)) more = this.ingest(session, dir, file) || more;
    }
    for (const session of sessions.values()) {
      this.giveUp(session); this.count(session.id);
      if (this.isCodex(session)) {
        const runs = this.runs(session.id);
        if (listed.includes(session.id) && runs.length && this.ctx.isSessionActive(session.id)) this.codexScannedAt.set(session.id, Date.now());
        // Read current runs by path. Re-list to find unbound agents.
        if (runs.some(r => !r.log_ref && (r.status === 'running' || (r.status === 'waiting' && Date.now() - r.started_at < RESUME_MS)))) {
          this.full.add(session.id);
        }
      } else if (this.ctx.isSessionActive(session.id)) {
        const until = this.codexExecUntil.get(session.id);
        if (until !== undefined && Date.now() < until) this.full.add(session.id);
        // A script can start the next one much later.
        if (listed.includes(session.id) && (until !== undefined || this.runs(session.id).some((r) => this.isExec(session, r)))) {
          this.codexScannedAt.set(session.id, Date.now());
        }
      }
    }
    if (more) return 0;
    for (const [id, until] of this.owed) {
      const sessionId = db.flow.getRun(id)?.session_id;
      if (sessionId && sessions.has(sessionId) && owed.has(id) && Date.now() >= until) { this.owed.delete(id); this.forget(id); }
    }
    const following = [...sessions.keys()].some((id) => this.full.has(id) ||
      this.runs(id).some((r) => r.status === 'running' || this.owed.has(r.id)));
    const watching = [...sessions.keys()].some(id => this.codexScannedAt.has(id));
    return following || this.ctx.limits.waiting(hostKey) ? TICK_MS : unidentified || rescan || watching ? CODEX_SCAN_MS : null;
  }

  private readScript(session: Session, claudeId: string, full: boolean): string {
    const cases = this.runs(session.id).filter((r) => r.external_id && /^[\w-]+$/.test(r.external_id)).map((run) => {
      if (run.status === 'running' || this.owed.has(run.id)) return `${run.external_id}) o=${this.logs.get(run.id)?.offset ?? 0};;`;
      return full ? `${run.external_id}) [ $(($(wc -c < "$f"))) -le ${run.log_bytes ?? 0} ] && continue;;` : `${run.external_id}) continue;;`;
    });
    for (const [key, seen] of this.nameless) {
      const [owner, id] = key.split('/');
      if (owner === session.id && seen >= 3 && /^[\w-]+$/.test(id)) cases.push(`${id}) continue;;`);
    }
    return `for d in "$HOME"/.claude/projects/*/${claudeId}/subagents; do [ -d "$d" ] || continue
echo "@S ${session.id} $d"
for f in "$d"/agent-*.jsonl; do [ -f "$f" ] || continue
a=\${f##*/agent-}; a=\${a%.jsonl}; o=0
case $a in ${cases.join(' ')} *);; esac
echo "@F $a"; m="$d/agent-$a.meta.json"
[ -f "$m" ] && { printf '@M '; tr -d '\\n' < "$m"; echo; }
lines "$f" $o
done; done; true`;
  }

  /** Returns true when the file has more to read right away. */
  private ingest(session: Session, dir: string, file: AgentFile): boolean {
    const { db } = this.ctx;
    const toolUseId = typeof file.meta?.toolUseId === 'string' ? file.meta.toolUseId : null;
    const runs = this.runs(session.id);
    let run = runs.find((r) => r.external_id === file.id) ?? (toolUseId ? db.flow.findRun(session.id, toolUseId) : null);
    if (!run && !file.meta) {
      // Older versions wrote no meta file. A tool result names the agent later.
      const open = runs.filter((r) => r.status === 'running' && !r.external_id);
      if (open.length !== 1) {
        const key = `${session.id}/${file.id}`;
        this.nameless.set(key, (this.nameless.get(key) ?? 0) + 1);
        return false;
      }
      run = open[0];
    }
    if (!run) {
      const at = Date.parse(String(file.records[0]?.timestamp)) || Date.now();
      const call = toolUseId ? db.db.prepare(`SELECT payload_json FROM events WHERE session_id = ? AND kind = 'tool_use'
        AND json_extract(payload_json, '$.toolUseId') = ?`).get(session.id, toolUseId) as { payload_json: string } | undefined : undefined;
      const input = call ? (JSON.parse(call.payload_json) as ToolUseEventPayload).input : {};
      run = this.launched(session, toolUseId ?? `agent-${file.id}`, { ...file.meta, ...input }, at);
    }
    // The name decides from where the file is read next time, so it is kept at once.
    if (!run.external_id || !run.log_ref) run = db.flow.updateRun(run.id, { external_id: file.id, log_ref: `${dir}/agent-${file.id}.jsonl` })!;
    const followed = run.status === 'running' || this.owed.has(run.id);
    let log = this.logs.get(run.id);
    // Settled runs are read again from the start when they turn out to have grown.
    if (!log || !followed) this.logs.set(run.id, log = new AgentLog());
    for (const record of file.records) {
      for (const tool of log.read(record)) {
        this.mayStartCodex(session, String(tool.name), isRecord(tool.input) ? tool.input : {});
        if (SUBAGENT_TOOL_NAMES.has(String(tool.name)) && typeof tool.id === 'string') {
          this.launched(session, tool.id, isRecord(tool.input) ? tool.input : {}, log.lastAt!, run);
        }
      }
    }
    log.offset += file.bytes;
    log.unsaved ||= file.records.length > 0;
    if (file.size > MAX_BYTES) { if (!followed) this.owed.set(run.id, 0); return true; }
    if (file.bytes > 0) log.grewAt = Date.now();

    if (log.unsaved) {
      log.unsaved = false;
      const patch: Partial<Run> = {
        ...log.totals(), ...(typeof file.meta?.effort === 'string' ? { effort: file.meta.effort } : {}),
        summary: run.summary ?? (log.turnOver ? oneLine(log.lastText) : null) ?? undefined,
      };
      if (run.status !== 'running' && (log.lastAt ?? 0) > (run.ended_at ?? 0) + 2_000) {
        Object.assign(patch, { status: 'running', ended_at: null }); // It was sent a new message.
        this.owed.delete(run.id);
      }
      const saved = db.recordRunUsage(run.id, patch, log.lastAt ?? run.started_at)!;
      run = saved.run;
      this.ctx.sse.broadcast({ type: 'run', data: run });
      if (saved.delta) {
        this.ctx.sse.broadcast({ type: 'session', data: db.getSession(session.id)! });
        this.ctx.sse.broadcast({ type: 'usage', data: { sessionId: session.id, delta: saved.delta, today: db.getInsightsToday(session.project_id) } });
      }
    } else if (file.bytes > 0) {
      db.flow.updateRun(run.id, { log_bytes: log.offset });
    }

    const asked = this.resumed.get(run.id);
    if (asked && log.totals().requests! > asked.requests) this.resumed.delete(run.id);
    if (run.status === 'running') {
      if (this.resumed.has(run.id)) return false;
      const quiet = Date.now() - log.grewAt;
      const finished = file.meta?.finished;
      if (log.turnOver && (finished === true || (finished !== false && quiet > QUIET_MS))) {
        this.save(run.id, { status: 'passed', ended_at: log.lastAt, summary: oneLine(log.lastText) ?? run.summary });
      } else if (finished === true && quiet > GIVE_UP_MS) this.stopped(session.id, run);
      else return false;
    }
    if (!this.owed.has(run.id)) this.logs.delete(run.id);
    return false;
  }

  /** Subagents live inside the chat's process and end with it. */
  private giveUp(session: Session): void {
    const active = this.ctx.isSessionActive(session.id);
    const over = this.wasActive.has(session.id) || ['done', 'error', 'interrupted'].includes(session.status);
    for (const run of this.runs(session.id)) {
      if (run.status !== 'running') continue;
      const asked = this.resumed.get(run.id);
      if (asked && Date.now() - asked.since > RESUME_MS) { this.unresume(session.id, run.id); continue; }
      if (this.isExec(session, run)) {
        const follow = this.codex.get(run.id);
        if (Date.now() - Math.max(follow?.grewAt ?? run.started_at, follow?.aliveAt ?? 0) > CODEX_EXEC_DEAD_MS) this.stopped(session.id, run);
        continue;
      }
      if (this.isCodex(session) && (active || !over)) {
        const grewAt = this.codex.get(run.id)?.grewAt ?? run.started_at;
        if (Date.now() - grewAt > (run.log_ref ? GIVE_UP_MS : RESUME_MS)) {
          this.save(run.id, { status: 'waiting', summary: CODEX_UNKNOWN });
        }
        continue;
      }
      if (active) continue;
      let grewAt = this.codex.get(run.id)?.grewAt;
      if (grewAt === undefined) {
        let log = this.logs.get(run.id);
        if (!log) this.logs.set(run.id, log = new AgentLog());
        grewAt = log.grewAt;
      }
      // Codex keeps every record in one folder; a Claude chat that goes on under another id has a folder of its own.
      const elsewhere = !this.isCodex(session) && run.log_ref !== null && !run.log_ref.includes(`/${session.claude_session_id}/`);
      if (elsewhere || Date.now() - grewAt > (over ? DEAD_MS : GIVE_UP_MS)) this.stopped(session.id, run);
    }
  }

  private stopped(sessionId: string, run: Run): void {
    this.save(run.id, { status: 'interrupted', ended_at: run.agent === 'codex'
      ? Math.max(this.codex.get(run.id)?.log.lastAt ?? 0, Date.now())
      : this.logs.get(run.id)?.lastAt ?? Date.now() });
    this.forget(run.id);
    this.owed.delete(run.id);
    this.resumed.delete(run.id);
    this.count(sessionId);
  }

  private forget(runId: string): void {
    this.logs.delete(runId);
    this.codex.delete(runId);
  }

  // ---- Codex ----

  /** Most recent call with this name; when binding a record, only an unmatched call before its birth. */
  private codexRunNamed(session: Session, name: string | null, bornAt?: number): Run | undefined {
    if (!name) return undefined;
    const calls = this.ctx.db.db.prepare(`SELECT json_extract(payload_json, '$.toolUseId') AS call FROM events WHERE session_id = ?
      AND kind = 'tool_use' AND json_extract(payload_json, '$.name') = 'Agent' AND json_extract(payload_json, '$.input.task_name') = ?
      ORDER BY events.id DESC`).all(session.id, name) as Array<{ call: string | null }>;
    const runs = this.runs(session.id);
    for (const { call } of calls) {
      const run = runs.find((r) => r.tool_use_id === call);
      if (run && (bornAt === undefined || (!run.external_id && run.status !== 'failed' && run.started_at <= bornAt))) return run;
    }
    return undefined;
  }

  /**
   * Reads on: the records of the subagents being followed. With `full` also
   * looks through the records written since the chat began for those whose
   * first line names this chat, or one of its subagents, as the parent.
   */
  private codexScript(session: Session, threadId: string, full: boolean): string {
    const runs = this.runs(session.id);
    const followed = runs.filter((r) => r.external_id && /^[\w-]+$/.test(r.external_id) && r.log_ref && (r.status === 'running' || this.owed.has(r.id)));
    const out = [`echo "@S ${session.id} codex"`];
    if (!full) {
      for (const run of followed) {
        out.push(`t=${run.external_id}; f=${shellQuote(run.log_ref!)}; o=${this.codex.get(run.id)?.offset ?? 0}
[ -f "$f" ] && { ${CODEX_READ}; }`);
      }
      return `${out.join('\n')}\ntrue`;
    }
    const parents = [threadId, ...runs.map((r) => r.external_id).filter((id): id is string => Boolean(id && /^[\w-]+$/.test(id)))];
    const cases = runs.filter((r) => r.external_id && /^[\w-]+$/.test(r.external_id)).map((run) => {
      if (followed.includes(run)) return `${run.external_id}) o=${this.codex.get(run.id)?.offset ?? 0};;`;
      return run.log_ref ? `${run.external_id}) [ $(($(wc -c < "$f"))) -le ${run.log_bytes ?? 0} ] && continue;;` : `${run.external_id}) :;;`;
    });
    // Relay may have joined a Codex that was at work before: at least a day back.
    const minutes = Math.min(CODEX_LOOK_DAYS * 24 * 60, Math.max(24 * 60, Math.ceil((Date.now() - session.created_at) / 60_000) + 10));
    out.push(`find "\${CODEX_HOME:-$HOME/.codex}/sessions" -name 'rollout-*.jsonl' -mmin -${Math.max(1, minutes)} 2>/dev/null | while IFS= read -r f; do
head -c 4000 "$f" | head -n 1 | grep -qE '"parent_thread_id": *"(${parents.join('|')})"' || continue
t=\${f%.jsonl}; t=$(printf '%s' "$t" | grep -oE '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$') || continue
o=0
case $t in ${cases.join(' ')} *);; esac
${CODEX_READ}
done`);
    return `${out.join('\n')}\ntrue`;
  }

  /** The same for what a Claude chat started with `codex exec`; $P says which records are open (CODEX_OPEN). */
  private execScript(session: Session, claudeId: string): string {
    const out = [`echo "@S ${session.id} codex"`];
    const settled: string[] = [];
    const followed: string[] = [];
    for (const run of this.runs(session.id)) {
      if (!this.isExec(session, run) || !run.log_ref || !run.external_id || !/^[\w-]+$/.test(run.external_id)) continue;
      if (run.status !== 'running' && !this.owed.has(run.id)) {
        settled.push(`${run.external_id}) [ $(($(wc -c < "$f"))) -le ${run.log_bytes ?? 0} ] && continue;;`);
        continue;
      }
      followed.push(`${run.external_id}) continue;;`);
      // Alive is asked first: once the process is gone, what is read after that is all there will be.
      out.push(`t=${run.external_id}; f=${shellQuote(run.log_ref)}; o=${this.codex.get(run.id)?.offset ?? 0}
case "$P" in *"$f"*) echo "@A $t";; esac
[ -f "$f" ] && { ${CODEX_READ}; }`);
    }
    out.push(`printf '%s\\n' "$P" | while read -r s f; do [ "$s" = ${claudeId} ] || continue
t=\${f%.jsonl}; t=$(printf '%s' "$t" | grep -oE '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$') || continue
o=0
case $t in ${[...followed, ...settled].join(' ')} *);; esac
head -n 1 "$f" | grep -qE '"source": *"exec"' || continue
${CODEX_READ}
done
true`);
    return out.join('\n');
  }

  /** Returns true when the file has more to read right away. */
  private ingestCodex(session: Session, file: CodexFile): boolean {
    const { db } = this.ctx;
    const runs = this.runs(session.id);
    let run = runs.find((r) => r.external_id === file.id) ?? null;
    let follow = run ? this.codex.get(run.id) : undefined;
    const meta = file.meta !== null ? parseCodexAgentMeta(file.meta) : null;
    if (!run) {
      if (!meta) return false;
      const name = agentName(meta.path);
      const at = Date.parse(String(file.records[0]?.timestamp)) || Date.now();
      run = this.codexRunNamed(session, name, at) ?? null;
      if (!run) {
        run = this.launched(session, `codex-${file.id}`, { description: name ?? (this.isCodex(session) ? '子代理' : 'Codex'), task_name: name, cwd: meta.cwd }, at);
      }
    }
    const followed = run.status === 'running' || this.owed.has(run.id);
    // Settled runs are read again from the start when they turn out to have grown.
    if (!follow || !followed) {
      this.codex.set(run.id, follow = { log: new CodexAgentLog(), offset: 0, grewAt: Date.now(), unsaved: false, name: null, nickname: null });
    }
    if (meta) {
      follow.log.start = meta.start;
      follow.name = agentName(meta.path) ?? (this.isCodex(session) ? null : 'Codex');
      follow.nickname = meta.nickname;
      // The name decides from where the file is read next time, so it is kept at once.
      if (!run.external_id || !run.log_ref) {
        run = db.flow.updateRun(run.id, { external_id: file.id, log_ref: file.path, title: codexTitle(follow.name, follow.nickname, null) ?? run.title })!;
        this.ctx.sse.broadcast({ type: 'run', data: run });
      }
    }
    const { log } = follow;
    for (const record of file.records) log.read(record);
    follow.offset += file.bytes;
    follow.unsaved ||= file.records.length > 0;
    if (file.bytes > 0) follow.grewAt = Date.now();
    if (file.size > MAX_BYTES) { if (!followed) this.owed.set(run.id, 0); return true; }

    if (follow.unsaved) {
      follow.unsaved = false;
      const t = log.totals;
      const cost = requestCostUsd(t.model, { input: t.input, output: t.output, cacheRead: t.cacheRead, cacheWrite5m: t.cacheWrite, cacheWrite1h: 0 });
      const title = codexTitle(follow.name, follow.nickname, log.task ?? log.firstText);
      const patch: Partial<Run> = {
        model: t.model ?? undefined, requests: t.requests, log_bytes: follow.offset,
        input_tokens: t.input, cache_read_tokens: t.cacheRead, cache_write_tokens: t.cacheWrite, output_tokens: t.output, cost_usd: cost,
        context_tokens: log.context, context_window: log.window, ...(log.effort ? { effort: log.effort } : {}),
        ...(title ? { title } : {}),
      };
      // Use lifecycle timestamps rather than the time of a later usage record.
      // A wake and another result can both arrive between two polls.
      if (log.stateAt !== null && (run.ended_at === null || log.stateAt > run.ended_at)) {
        if (log.state === 'running' && (run.status !== 'waiting' || !run.log_bytes ||
            (follow.offset > (run.log_bytes ?? 0) && Date.now() - (log.progressAt ?? log.stateAt) <= GIVE_UP_MS))) {
          Object.assign(patch, { status: 'running', ended_at: null, summary: oneLine(log.progress) });
          this.owed.delete(run.id);
        } else if (log.state !== 'running' && log.state !== 'waiting') {
          const status = log.state === 'complete' ? 'passed' : log.state === 'aborted' ? 'interrupted' : 'failed';
          Object.assign(patch, { status, ended_at: log.stateAt, summary: oneLine(log.result) });
        }
      } else if (log.state === 'waiting' && run.status === 'running' && !this.isExec(session, run)) {
        Object.assign(patch, { status: 'waiting', summary: CODEX_UNKNOWN });
      }
      const saved = db.recordRunUsage(run.id, patch, log.lastAt ?? run.started_at)!;
      run = saved.run;
      this.ctx.sse.broadcast({ type: 'run', data: run });
      if (saved.delta) {
        this.ctx.sse.broadcast({ type: 'session', data: db.getSession(session.id)! });
        this.ctx.sse.broadcast({ type: 'usage', data: { sessionId: session.id, delta: saved.delta, today: db.getInsightsToday(session.project_id) } });
      }
      this.count(session.id);
    } else if (file.bytes > 0) {
      const patch: Partial<Run> = { log_bytes: follow.offset };
      if (run.status === 'running' && log.state === 'waiting' && !this.isExec(session, run)) Object.assign(patch, { status: 'waiting', summary: CODEX_UNKNOWN });
      run = db.flow.updateRun(run.id, patch)!;
      this.ctx.sse.broadcast({ type: 'run', data: run });
    }
    if (run.status === 'running') return false;
    if (!this.owed.has(run.id)) this.codex.delete(run.id);
    return false;
  }
}

/** "pass · Planck：核对第 1–7 项". */
function codexTitle(name: string | null, nickname: string | null, task: string | null): string | null {
  if (!name) return null;
  const who = nickname ? `${name} · ${nickname}` : name;
  const what = oneLine(task);
  const title = what ? `${who}：${what}` : who;
  return title.length > 160 ? `${title.slice(0, 159)}…` : title;
}

function parseCodexFile(part: string): CodexFile {
  const [head, ...lines] = part.split('\n');
  const space = head.indexOf(' ');
  const file: CodexFile = { id: head.slice(0, space).trim(), path: head.slice(space + 1).trim(), meta: null, records: [], bytes: 0, size: 0 };
  for (const line of lines) {
    if (line.startsWith('@E ')) { file.bytes = Number(line.slice(3)); continue; }
    if (line.startsWith('@M ')) { file.meta = line.slice(3); continue; }
    try {
      const value: unknown = JSON.parse(line);
      if (isRecord(value)) { file.records.push(value); file.size += Buffer.byteLength(line); }
    } catch {
      // Not a record.
    }
  }
  return file;
}

function parseFile(part: string): AgentFile {
  const [id, ...lines] = part.split('\n');
  const file: AgentFile = { id: id.trim(), meta: null, records: [], bytes: 0, size: 0 };
  for (const line of lines) {
    if (line.startsWith('@E ')) { file.bytes = Number(line.slice(3)); continue; }
    try {
      const value: unknown = JSON.parse(line.startsWith('@M ') ? line.slice(3) : line);
      if (!isRecord(value)) continue;
      if (line.startsWith('@M ')) file.meta = value;
      else { file.records.push(value); file.size += Buffer.byteLength(line); }
    } catch {
      // Not a record.
    }
  }
  return file;
}
