// Follows what an interactive Codex writes to its own session record
// (~/.codex/sessions/.../rollout-<time>-<id>.jsonl): its replies, the tools it
// used, and when a turn starts and ends. Nothing is sent to a model.
//
// Codex picks the id itself, so the record is found by the process: the CLI that
// Relay started holds its record open. Several Codex chats in one folder each
// find their own.

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import type { CodexUsageSnapshot, NormalizedEvent, RunnerCallbacks, ToolResultEventPayload, ToolUseEventPayload, UsageDelta } from '@relay/shared';
import { promptTokens, readCodexUsage, requestCacheHitRate } from '../usage/meter.js';
import { shellQuote, shellQuoteRemotePath } from './remote/ssh-control.js';

type Json = Record<string, unknown>;
const isRecord = (v: unknown): v is Json => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const str = (v: unknown): string => (typeof v === 'string' ? v : '');

export type CodexTurnEnd =
  | { kind: 'complete' }
  | { kind: 'aborted'; reason: string }
  | { kind: 'error'; message: string };

export interface CodexTranscriptCallbacks {
  onEvent: (event: NormalizedEvent) => void;
  onUsage?: (usage: UsageDelta) => void;
  onTurnStart?: () => void;
  onTurnEnd?: (end: CodexTurnEnd) => void;
}

const ROLLOUT_ID = /rollout-[^/]*?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;

/** The conversation id in a record's file name. */
export function codexIdFromPath(file: string): string | null {
  return ROLLOUT_ID.exec(file)?.[1] ?? null;
}

function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => (isRecord(part) && typeof part.text === 'string' && part.type !== 'encrypted_content' ? part.text : ''))
    .filter(Boolean)
    .join('\n');
}

function outputOf(output: unknown): string {
  if (typeof output === 'string') return output;
  if (isRecord(output)) return typeof output.content === 'string' ? output.content : textOf(output.content) || JSON.stringify(output);
  return textOf(output);
}

/** Shell commands look like Claude's Bash in the chat. */
function toolOf(name: string, input: Json): { name: string; input: Json } {
  const command = Array.isArray(input.command) ? input.command.map(String) : input.command ?? input.cmd;
  if (/^(?:shell|shell_command|exec_command|local_shell|container\.exec)$/.test(name) && command) {
    const line = Array.isArray(command)
      // ["bash", "-lc", "ls"] is "ls".
      ? (command.length === 3 && /(?:^|\/)(?:ba|z|)sh$/.test(command[0]) && /^-l?c$/.test(command[1]) ? command[2] : command.join(' '))
      : String(command);
    return { name: 'Bash', input: { command: line, ...(typeof input.workdir === 'string' ? { cwd: input.workdir } : {}) } };
  }
  return { name, input };
}

/**
 * Turns the lines of a Codex record into Relay events. Two generations of Codex
 * write different progress lines, but both write `response_item` for what the
 * model said and did, so those are the only source of replies and tools.
 */
export class CodexTranscriptParser {
  private readonly seen = new Set<string>();
  /** Codex's own agents by name, and the call that made each. */
  private readonly agents = new Map<string, string>();
  /** Calls shown under an agent, and calls not shown at all. */
  private readonly under = new Map<string, string>();
  private readonly hidden = new Set<string>();
  private active: boolean | null = null;
  private stopped = false;
  private recordId: string | undefined;
  private model: string | undefined;
  private counted: CodexUsageSnapshot | undefined;
  /** Reads lines without reporting them: an existing record that only tells the state. */
  quiet = false;

  constructor(private readonly cb: CodexTranscriptCallbacks, private readonly through = 0) {}

  /** Whether a turn runs; null until the record says. */
  get turnActive(): boolean | null {
    return this.active;
  }

  setUsageRecord(recordId: string, saved?: CodexUsageSnapshot): void {
    this.recordId = recordId;
    this.counted = saved?.recordId === recordId ? saved : undefined;
    this.model = undefined;
  }

  parseLine(line: string): void {
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      return;
    }
    if (!isRecord(raw) || !isRecord(raw.payload)) return;
    const p = raw.payload;
    const parsed = typeof raw.timestamp === 'string' ? Date.parse(raw.timestamp) : NaN;
    const at = Number.isNaN(parsed) ? Date.now() : parsed;
    if (raw.type === 'session_meta' && !this.recordId && typeof p.id === 'string') this.setUsageRecord(p.id);
    if (raw.type === 'turn_context') this.model = str(p.model) || undefined;
    if (raw.type === 'token_usage_record') return this.usage(p.thread_token_usage, p.usage, at);
    if (raw.type === 'event_msg') return this.progress(p, at);
    if (raw.type === 'response_item') return this.item(p, at);
  }

  private emit(event: NormalizedEvent): void {
    if (this.quiet || event.createdAt! <= this.through) return;
    this.cb.onEvent(event);
  }

  private once(key: string): boolean {
    if (!key) return true;
    if (this.seen.has(key)) return false;
    this.seen.add(key);
    return true;
  }

  private progress(p: Json, at: number): void {
    switch (p.type) {
      case 'token_count':
        if (isRecord(p.info)) this.usage(p.info.total_token_usage, p.info.last_token_usage, at);
        return;
      case 'task_started':
        this.active = true;
        this.stopped = false;
        if (!this.quiet) this.cb.onTurnStart?.();
        return;
      case 'task_complete':
        if (this.active === false && this.stopped) return;
        this.active = false;
        if (!this.quiet) this.cb.onTurnEnd?.({ kind: 'complete' });
        return;
      case 'turn_aborted':
        this.active = false;
        this.stopped = true;
        if (!this.quiet) this.cb.onTurnEnd?.({ kind: 'aborted', reason: str(p.reason) || 'interrupted' });
        return;
      case 'error': {
        // The turn is over; a task_complete may still follow.
        const message = str(p.message) || 'Codex 报告了一个错误';
        this.active = false;
        this.stopped = true;
        if (!this.quiet) this.cb.onTurnEnd?.({ kind: 'error', message });
        return;
      }
      case 'user_message': {
        const text = str(p.message);
        if (text.trim() && this.once(`user:${at}:${text}`)) this.emit({ kind: 'user', payload: { text }, createdAt: at });
        return;
      }
      case 'item_completed': {
        const item = isRecord(p.item) ? p.item : null;
        if (item?.type !== 'UserMessage') return;
        const text = textOf(item.content);
        if (text.trim() && this.once(`user:${str(item.id)}`)) this.emit({ kind: 'user', payload: { text }, createdAt: at });
        return;
      }
    }
  }

  private usage(total: unknown, latest: unknown, at: number): void {
    if (!this.recordId || !this.cb.onUsage || !isRecord(total)) return;
    const counts = readCodexUsage(total);
    if (!counts) return;
    const snapshot: CodexUsageSnapshot = {
      recordId: this.recordId, inputTokens: counts.input, cacheReadTokens: counts.cacheRead,
      cacheCreateTokens: counts.cacheWrite5m, outputTokens: counts.output,
    };
    const prev = this.counted;
    const delta = {
      inputTokens: snapshot.inputTokens - (prev?.inputTokens ?? 0),
      cacheReadTokens: snapshot.cacheReadTokens - (prev?.cacheReadTokens ?? 0),
      cacheCreateTokens: snapshot.cacheCreateTokens - (prev?.cacheCreateTokens ?? 0),
      outputTokens: snapshot.outputTokens - (prev?.outputTokens ?? 0),
    };
    // New and old formats may describe the same request; quota-only updates also repeat the totals.
    const sum = Object.values(delta).reduce((a, b) => a + b, 0);
    if (sum <= 0 || Object.values(delta).some((v) => v < 0)) return;
    const last = isRecord(latest) ? readCodexUsage(latest) : null;
    this.cb.onUsage({
      ...delta, at, codexSnapshot: snapshot, model: this.model, costUsd: null,
      requestCacheHitRate: last ? requestCacheHitRate(last) : null,
      contextTokens: last ? promptTokens(last) : undefined,
    });
    this.counted = snapshot;
  }

  private item(p: Json, at: number): void {
    switch (p.type) {
      case 'message': {
        if (p.role !== 'assistant') return;
        const text = textOf(p.content);
        if (!text.trim() || !this.once(`msg:${str(p.id) || `${at}:${text}`}`)) return;
        this.emit({
          kind: 'assistant', createdAt: at,
          payload: { text, messageId: str(p.id) || undefined, ...(p.phase === 'final_answer' ? { stopReason: 'end_turn' } : {}) },
        });
        return;
      }
      case 'function_call':
      case 'custom_tool_call':
      case 'local_shell_call':
      case 'web_search_call':
      case 'tool_search_call': {
        const id = str(p.call_id) || str(p.id);
        if (!this.once(`use:${id}`)) return;
        let input: Json = {};
        if (p.type === 'function_call') {
          try {
            const args: unknown = JSON.parse(str(p.arguments) || '{}');
            input = isRecord(args) ? args : { arguments: args };
          } catch {
            input = { arguments: p.arguments };
          }
        } else if (p.type === 'custom_tool_call') input = { input: str(p.input) };
        else if (isRecord(p.action)) input = p.action;
        if (p.type === 'function_call' && isCollabTool(str(p.name), p.namespace)) return this.collab(id, str(p.name), input, at);
        const fallback = p.type === 'local_shell_call' ? 'local_shell' : p.type === 'web_search_call' ? 'web_search' : 'tool_search';
        const tool = toolOf(str(p.name) || fallback, input);
        const payload: ToolUseEventPayload = { toolUseId: id, name: tool.name, input: tool.input };
        this.emit({ kind: 'tool_use', payload: payload as unknown as Json, createdAt: at });
        return;
      }
      case 'function_call_output':
      case 'custom_tool_call_output':
      case 'local_shell_call_output':
      case 'tool_search_output': {
        const id = str(p.call_id) || str(p.id);
        if (!this.once(`result:${id}`)) return;
        if (this.hidden.has(id)) return;
        const parent = this.under.get(id);
        const out = isRecord(p.output) ? p.output : null;
        const payload: ToolResultEventPayload = {
          toolUseId: id, content: outputOf(p.output), ...(out?.success === false || p.success === false ? { isError: true } : {}),
        };
        this.emit({ kind: 'tool_result', payload: payload as unknown as Json, createdAt: at, ...(parent ? { parentToolUseId: parent } : {}) });
        return;
      }
    }
  }

  /**
   * Codex's own team of agents. A new agent looks like Claude's Agent tool, so
   * it becomes a subtask; what is sent to one, or asked of it, is shown under
   * it. The task itself is encrypted and never shown.
   */
  private collab(id: string, name: string, args: Json, at: number): void {
    if (name === 'spawn_agent') {
      const task = agentName(args.task_name ?? args.agent_type) ?? '子代理';
      const said = plainMessage(args.message);
      this.agents.set(task, id);
      const input: Json = { description: task, task_name: task, subagent_type: 'codex', ...(said ? { prompt: said } : {}) };
      for (const key of ['model', 'reasoning_effort', 'fork_turns'] as const) if (args[key] !== undefined) input[key] = args[key];
      this.emit({ kind: 'tool_use', payload: { toolUseId: id, name: 'Agent', input }, createdAt: at });
      return;
    }
    const targets = [args.target, args.to, args.id, args.agent, ...(Array.isArray(args.targets) ? args.targets : []), ...(Array.isArray(args.ids) ? args.ids : [])]
      .map(agentName).filter((t): t is string => Boolean(t));
    const parent = targets.map((t) => this.agents.get(t)).find(Boolean);
    const message = /^(?:send_message|send_input|followup_task)$/.test(name);
    // Waiting for or listing agents is no step of its own when it cannot be put under one.
    if (!parent && !message) { this.hidden.add(id); return; }
    if (parent) this.under.set(id, parent);
    const said = plainMessage(args.message);
    const input: Json = { ...(targets[0] ? { to: targets[0] } : {}), ...(said ? { message: said } : {}), kind: name };
    this.emit({
      kind: 'tool_use', payload: { toolUseId: id, name: message ? 'SendMessage' : name, input }, createdAt: at,
      ...(parent ? { parentToolUseId: parent } : {}),
    });
  }
}

const COLLAB_TOOLS = new Set(['spawn_agent', 'send_message', 'send_input', 'followup_task', 'wait_agent', 'interrupt_agent', 'list_agents', 'close_agent', 'resume_agent']);

/** "wait" is also the code cell's own, so only with the namespace. */
function isCollabTool(name: string, namespace: unknown): boolean {
  return namespace === 'collaboration' ? COLLAB_TOOLS.has(name) || name === 'wait' : COLLAB_TOOLS.has(name);
}

/** "/root/pass" and "pass" are the same agent. */
export function agentName(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const name = value.replace(/\/+$/, '').split('/').at(-1)?.trim();
  return name || null;
}

/** What Codex encrypts ("gAAAA…") is no text. */
export function plainMessage(value: unknown): string | null {
  if (typeof value !== 'string' || !value.trim() || /^gAAAA[\w=-]{20,}$/.test(value.trim())) return null;
  return value;
}

// ---- Finding the record ----

/** Where the CLI's process tree starts, as a shell snippet that prints a pid; or a pid Relay knows itself. */
export type CodexRoot = { script: string } | { pid: number } | null;

export interface CodexLocateResult {
  /** The executor's clock, seconds. */
  now: number | null;
  /** The record the CLI holds open. */
  open: string | null;
  /** The record of the id Relay already knows. */
  byId: string | null;
  /** Recent records, with the start of their first line and of their first user message, for when the process cannot tell. */
  candidates: Array<{ path: string; head: string; user: string }>;
}

/**
 * One shell script: the executor's clock, the record the process tree holds
 * open (Linux /proc, otherwise lsof), the record of a known id, and with
 * `candidates` the records written in the last minutes.
 */
export function codexLocateScript(o: { root: CodexRoot; id?: string; candidates: boolean; codexHome?: string; withinMinutes?: number }): string {
  if (o.id && !/^[\w-]+$/.test(o.id)) throw new Error('Invalid Codex session id');
  const home = o.codexHome ? shellQuoteRemotePath(o.codexHome) : '"${CODEX_HOME:-$HOME/.codex}"';
  const root = !o.root ? '' : 'pid' in o.root ? String(Math.floor(o.root.pid)) : `$( { ${o.root.script}; } 2>/dev/null | head -n 1)`;
  return `H=${home}/sessions
echo "@now $(date +%s)"
ROOT=${root || "''"}
case "$ROOT" in ''|*[!0-9]*) ROOT= ;; esac
if [ -n "$ROOT" ] && kill -0 "$ROOT" 2>/dev/null; then
  P=$(ps -A -o pid=,ppid= 2>/dev/null | awk -v root="$ROOT" '
    { parent[$1] = $2 } END { print root; for (p in parent) { q = p; for (n = 0; q in parent && q != root && n < 64; n++) q = parent[q]; if (q == root) print p } }' | sort -un)
  if [ -d /proc/$$/fd ]; then
    for p in $P; do ls -l /proc/$p/fd 2>/dev/null | sed -n 's/.* -> //p'; done
  else
    lsof -n -P -Fn -p "$(echo $P | tr ' ' ',')" 2>/dev/null | sed -n 's/^n//p'
  fi | grep '/rollout-[^/]*\\.jsonl$' | while IFS= read -r f; do
    # One process also holds the records of the subagents it started; those are not the chat.
    head -n 1 "$f" 2>/dev/null | LC_ALL=C grep -qE '"thread_source": *"subagent"|"source": *[{] *"subagent"' || { printf '@open %s\\n' "$f"; break; }
  done
fi
${o.id ? `find "$H" -name ${shellQuote(`rollout-*-${o.id}.jsonl`)} 2>/dev/null | sort | tail -n 1 | sed 's/^/@id /'\n` : ''}${o.candidates ? `find "$H" -name 'rollout-*.jsonl' -mmin -${Math.max(1, Math.floor(o.withinMinutes ?? 15))} 2>/dev/null | sort | tail -n 40 | while IFS= read -r f; do
  printf '@cand %s\\t' "$f"; head -c 2000 "$f" | head -n 1 | LC_ALL=C tr '\\t\\r' '  '; echo
  printf '@user %s\\t' "$f"; grep -m 1 -E '"type":"(user_message|UserMessage)"' "$f" 2>/dev/null | head -c 2000 | LC_ALL=C tr '\\t\\r\\n' '   '; echo
done
` : ''}exit 0`;
}

export function parseCodexLocate(stdout: string): CodexLocateResult {
  const result: CodexLocateResult = { now: null, open: null, byId: null, candidates: [] };
  for (const line of stdout.split('\n')) {
    if (line.startsWith('@now ')) result.now = Number(line.slice(5)) || null;
    else if (line.startsWith('@open ')) result.open ??= line.slice(6).trim() || null;
    else if (line.startsWith('@id ')) result.byId = line.slice(4).trim() || null;
    else if (line.startsWith('@cand ')) {
      const tab = line.indexOf('\t');
      if (tab > 6) result.candidates.push({ path: line.slice(6, tab), head: line.slice(tab + 1), user: '' });
    } else if (line.startsWith('@user ')) {
      const tab = line.indexOf('\t');
      const cand = tab > 6 ? result.candidates.find((c) => c.path === line.slice(6, tab)) : undefined;
      if (cand) cand.user = line.slice(tab + 1);
    }
  }
  return result;
}

const samePath = (a: string, b: string) => {
  const norm = (x: string) => x.replace(/\/+$/, '').replace(/^\/private(?=\/(?:tmp|var)\/)/, '');
  return norm(a) === norm(b);
};

/** A JSON string's inside that may be cut off. */
function unescape(value: string): string {
  // The cut can also go through a character.
  const raw = value.replace(/\uFFFD+$/, '').replace(/\\(?:u[0-9a-fA-F]{0,3})?$/, '');
  try {
    return JSON.parse(`"${raw}"`) as string;
  } catch {
    return raw;
  }
}

/** The text of the first user message in a line that may be cut off. */
function firstUserText(line: string): string | null {
  const m = /"(?:message|text)":"((?:[^"\\]|\\.)*)/.exec(line);
  return m ? unescape(m[1]) : null;
}

const squeeze = (text: string) => text.replace(/\s+/g, ' ').trim();

/** What was stored can be cut short; the start has to agree. */
function saidBy(sent: string[], text: string): boolean {
  const said = squeeze(text);
  return Boolean(said) && sent.some((m) => m.startsWith(said) || said.startsWith(m));
}

/** The one record whose first message this chat sent; null while there is none, or several. */
export function pickBySent(
  candidates: CodexLocateResult['candidates'], sent: string[], find: (line: string) => string | null, clean: (text: string) => string,
): string | null {
  const mine = sent.map(squeeze).filter(Boolean);
  const fits = candidates.filter(({ user }) => {
    const raw = find(user);
    return raw !== null && saidBy(mine, clean(unescape(raw)));
  });
  return fits.length === 1 ? fits[0].path : null;
}

/**
 * The record of this folder that started after `since`, nobody else follows and,
 * once Codex wrote the first message, holds one this chat sent. Null while there
 * is none, or several to choose from.
 */
export function pickCodexCandidate(
  candidates: CodexLocateResult['candidates'], cwd: string, since: number, taken: (path: string) => boolean, sent: string[] = [],
): string | null {
  const mine = sent.map(squeeze).filter(Boolean);
  const fits = candidates.filter(({ path, head, user }) => {
    if (taken(path)) return false;
    const folder = /"cwd":"((?:[^"\\]|\\.)*)"/.exec(head)?.[1];
    const stamp = /"timestamp":"([^"]+)"/.exec(head)?.[1];
    if (!folder || !stamp) return false;
    let decoded = folder;
    try { decoded = JSON.parse(`"${folder}"`) as string; } catch { /* as written */ }
    if (!samePath(decoded, cwd) || Date.parse(stamp) / 1000 < since) return false;
    if (!mine.length) return true;
    const said = firstUserText(user);
    return said !== null && saidBy(mine, said);
  });
  return fits.length === 1 ? fits[0].path : null;
}

// ---- Following the record ----

export interface CodexIo {
  locate: (script: string) => Promise<string>;
  /** Bytes of the file from `offset` on; null when it cannot be read now. */
  read: (path: string, offset: number) => Promise<Buffer | null>;
}

export function localCodexRead(): CodexIo['read'] {
  return async (file, offset) => {
    let handle: fsp.FileHandle;
    try {
      handle = await fsp.open(file, 'r');
    } catch {
      return null;
    }
    try {
      const { size } = await handle.stat();
      if (size <= offset) return Buffer.alloc(0);
      const buf = Buffer.allocUnsafe(size - offset);
      let got = 0;
      while (got < buf.length) {
        const { bytesRead } = await handle.read(buf, got, buf.length - got, offset + got);
        if (bytesRead <= 0) break;
        got += bytesRead;
      }
      return buf.subarray(0, got);
    } finally {
      await handle.close();
    }
  };
}

export function codexTailCommand(file: string, offset: number): string {
  const q = shellQuoteRemotePath(file);
  return `if [ -f ${q} ]; then tail -c +${Math.max(0, Math.floor(offset)) + 1} ${q}; else exit 3; fi`;
}

/** What differs between the agents that keep such a record; following it is the same. */
export interface RecordKind {
  parser: (cb: CodexTranscriptCallbacks, through: number) => {
    parseLine: (line: string) => void; readonly turnActive: boolean | null; quiet: boolean;
    setUsageRecord?: (recordId: string, saved?: CodexUsageSnapshot) => void;
  };
  /** Prints what parseCodexLocate reads. */
  locate: (o: { root: CodexRoot; id?: string; candidates: boolean; withinMinutes?: number }) => string;
  pick: (candidates: CodexLocateResult['candidates'], cwd: string, since: number, taken: (path: string) => boolean, sent: string[]) => string | null;
  idOf: (path: string) => string | null;
}

export const codexRecords = (codexHome?: string): RecordKind => ({
  parser: (cb, through) => new CodexTranscriptParser(cb, through),
  locate: (o) => codexLocateScript({ ...o, codexHome }),
  pick: pickCodexCandidate,
  idOf: codexIdFromPath,
});

export interface CodexObserverOptions {
  /** Whose record it is; Codex's when left out. */
  kind?: RecordKind;
  sessionId: string;
  cwd: string;
  /** The executor; records are only unique per executor. */
  hostKey: string;
  io: CodexIo;
  root: () => CodexRoot;
  /** Codex's id, when Relay knows it from before. */
  knownId?: string;
  /** What Relay typed into this CLI so far, to tell its record from others in the folder. */
  sent?: () => string[];
  /** Only work out the state from what is already written, without repeating it in the chat. */
  catchUp?: boolean;
  /**
   * The CLI is only being started now, by the one who makes this observer. A first read may come after it has
   * already written a turn; what it writes is shown and counts for the state, only what was there before is not.
   */
  newCli?: boolean;
  pollIntervalMs?: number;
  codexHome?: string;
}

export interface CodexObserverCallbacks extends CodexTranscriptCallbacks {
  transcriptCursor?: RunnerCallbacks['transcriptCursor'];
  onTranscriptOffset?: (offset: number) => void;
  onSessionId?: (id: string) => void;
  /** After catching up: whether a turn is running. */
  onCaughtUp?: (turnActive: boolean | null) => void;
}

/** Records followed right now, per executor; another chat never takes one. */
const followed = new Map<string, string>();

const LOOK_AGAIN_MS = 10_000;

export class CodexSessionObserver {
  private readonly kind: RecordKind;
  private readonly parser: ReturnType<RecordKind['parser']>;
  private readonly pollMs: number;
  private path: string | null = null;
  private offset: number;
  private rest: Buffer = Buffer.alloc(0);
  private since: number | null = null;
  private timer: NodeJS.Timeout | null = null;
  private busy: Promise<void> | null = null;
  private again = false;
  private stopped = false;
  private lookedAt = 0;
  private pidWorks = false;
  private catchingUp: boolean;
  /** An older Relay may have saved the displayed transcript but not its usage. */
  private replayUsageThrough = 0;
  private readonly createdAt = Date.now();
  /** When the new CLI was started, by the clock that stamps the record; null while that is not known. */
  private ownSince: number | null;
  private watcher: fs.FSWatcher | null = null;

  constructor(private readonly o: CodexObserverOptions, private readonly cb: CodexObserverCallbacks) {
    this.offset = cb.transcriptCursor?.offset ?? 0;
    this.kind = o.kind ?? codexRecords(o.codexHome);
    this.parser = this.kind.parser(cb, cb.transcriptCursor?.through ?? 0);
    this.catchingUp = Boolean(o.catchUp) && this.offset === 0;
    this.ownSince = o.newCli && o.hostKey === 'local' ? this.createdAt : null;
    this.pollMs = Math.max(50, o.pollIntervalMs ?? 1000);
  }

  get turnActive(): boolean | null {
    return this.parser.turnActive;
  }

  get transcriptPath(): string | null {
    return this.path;
  }

  start(): void {
    if (this.timer || this.stopped) return;
    void this.pollNow();
    this.timer = setInterval(() => void this.pollNow(), this.pollMs);
    this.timer.unref?.();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.watcher?.close();
    this.watcher = null;
    this.release();
  }

  /** Reads what is new; calls during a read are folded into one more. */
  async pollNow(): Promise<void> {
    if (this.stopped) return;
    if (this.busy) {
      this.again = true;
      return this.busy;
    }
    this.busy = (async () => {
      do {
        this.again = false;
        await this.step().catch(() => {});
      } while (this.again && !this.stopped);
    })().finally(() => { this.busy = null; });
    return this.busy;
  }

  private key(path: string): string {
    return `${this.o.hostKey}\n${path}`;
  }

  private release(): void {
    if (this.path && followed.get(this.key(this.path)) === this.o.sessionId) followed.delete(this.key(this.path));
  }

  private async step(): Promise<void> {
    const due = Date.now() - this.lookedAt >= (this.path ? LOOK_AGAIN_MS : Math.min(this.pollMs * 2, 2000));
    // Once found, only the process can tell of a newer record (e.g. after /new).
    if (!this.path || (this.pidWorks && due)) {
      if (due) await this.locate();
    }
    if (this.path) await this.read();
  }

  private async locate(): Promise<void> {
    this.lookedAt = Date.now();
    const root = this.o.root();
    // Any older record in the folder could be the one of a CLI from before; only its messages tell.
    const old = Boolean(this.o.catchUp && !this.o.knownId);
    // A Codex that holds its record only while it works may not tell yet; the folder's recent records can.
    const script = this.kind.locate({
      root, id: this.path ? undefined : this.o.knownId, candidates: !this.path,
      withinMinutes: old ? 7 * 24 * 60 : 15,
    });
    const askedAfter = Date.now() - this.createdAt;
    const found = parseCodexLocate(await this.o.io.locate(script));
    // The executor's clock, in whole seconds; rounded up, so that nothing from before counts as new.
    if (this.o.newCli && this.ownSince === null && found.now !== null) this.ownSince = (found.now + 1) * 1000 - askedAfter;
    const sent = this.o.sent?.() ?? [];
    if (this.stopped) return;
    // A CLI from before may have started any time; its messages tell its record then.
    if (found.now !== null && this.since === null) this.since = old ? 0 : found.now - 10;
    if (found.open) this.pidWorks = true;
    const next = found.open ?? (this.path ? null : found.byId)
      ?? (this.path || (old && !sent.length) ? null : this.kind.pick(found.candidates, this.o.cwd, this.since ?? 0, (p) => followed.has(this.key(p)), sent));
    if (!next || next === this.path) return;
    const owner = followed.get(this.key(next));
    if (owner && owner !== this.o.sessionId) return;
    const first = this.path === null;
    this.replayUsageThrough = 0;
    this.release();
    this.path = next;
    followed.set(this.key(next), this.o.sessionId);
    const id = this.kind.idOf(next);
    const sameRecord = first && id === this.o.knownId;
    const usageSnapshot = sameRecord ? this.cb.transcriptCursor?.codexSnapshot : undefined;
    if (id && this.parser.setUsageRecord) {
      this.parser.setUsageRecord(id, usageSnapshot);
      if (sameRecord && !usageSnapshot) {
        // Backfill actual usage in a pre-upgrade transcript without repeating the chat itself.
        this.replayUsageThrough = this.offset;
        this.offset = 0;
      }
    }
    if (!first || (id && id !== this.o.knownId)) {
      this.offset = 0;
      this.rest = Buffer.alloc(0);
    }
    if (id && id !== this.o.knownId) this.cb.onSessionId?.(id);
    this.watch();
  }

  private watch(): void {
    this.watcher?.close();
    this.watcher = null;
    if (this.o.hostKey !== 'local' || !this.path) return;
    try {
      this.watcher = fs.watch(this.path, () => void this.pollNow());
      this.watcher.on('error', () => { this.watcher?.close(); this.watcher = null; });
    } catch {
      this.watcher = null;
    }
  }

  private writtenByThisCli(line: string): boolean {
    if (this.ownSince === null) return false;
    const at = Date.parse(/"timestamp":"([^"]+)"/.exec(line)?.[1] ?? '');
    return at >= this.ownSince;
  }

  private async read(): Promise<void> {
    const path = this.path!;
    const chunk = await this.o.io.read(path, this.offset);
    if (this.stopped || path !== this.path || chunk === null) return;
    if (chunk.length > 0) {
      const chunkStart = this.offset - this.rest.length;
      this.offset += chunk.length;
      const all = this.rest.length ? Buffer.concat([this.rest, chunk]) : chunk;
      let start = 0;
      for (let nl = all.indexOf(0x0a, start); nl !== -1; nl = all.indexOf(0x0a, start)) {
        const line = all.subarray(start, nl).toString('utf8').trim();
        start = nl + 1;
        this.parser.quiet = (this.catchingUp && !this.writtenByThisCli(line)) || chunkStart + start <= this.replayUsageThrough;
        if (line) this.parser.parseLine(line);
      }
      this.parser.quiet = false;
      this.rest = Buffer.from(all.subarray(start));
      if (start > 0 && chunkStart + start >= this.replayUsageThrough) this.cb.onTranscriptOffset?.(chunkStart + start);
    }
    if (this.catchingUp) {
      this.catchingUp = false;
      this.cb.onCaughtUp?.(this.parser.turnActive);
    }
  }
}

/**
 * What the chat shows and which state it is in, from what the record says.
 * `live`: this CLI is still the chat's. `again`: Relay joined a CLI from before.
 */
export function codexStatusCallbacks(cb: RunnerCallbacks, live: () => boolean, again: boolean, name: 'Codex' | 'Antigravity' = 'Codex'): CodexObserverCallbacks {
  const prefix = name === 'Codex' ? 'codex' : 'agy';
  const notice = (level: 'info' | 'error', code: string, message: string) =>
    cb.onEvent({ kind: 'system', payload: { level, code, message }, createdAt: Date.now() });
  return {
    transcriptCursor: cb.transcriptCursor,
    onTranscriptOffset: cb.onTranscriptOffset,
    onSessionId: (id) => cb.onCliSessionId?.(id),
    onEvent: (event) => cb.onEvent(event),
    onUsage: (usage) => cb.onUsage(usage),
    onTurnStart: () => { if (live()) cb.onStatus('running'); },
    onTurnEnd: (end) => {
      if (end.kind === 'aborted') {
        notice('info', `${prefix}_turn_aborted`, end.reason === 'interrupted'
          ? `${name} 这一轮已停下，可以接着发消息。`
          : `${name} 这一轮没有做完（${end.reason}），可以接着发消息。`);
      } else if (end.kind === 'error') {
        notice('error', `${prefix}_turn_error`, `${name} 这一轮出错了：${end.message}`);
      }
      if (live()) cb.onStatus('idle');
    },
    // Only a chat Relay joins again takes its state from there; a new start has said it already.
    onCaughtUp: (active) => { if (again && live()) cb.onStatus(active ? 'running' : 'idle'); },
  };
}

// ---- Codex's own subagents ----

/**
 * The first line of a subagent's record, as the fields grep found there:
 * `"agent_path":"/root/pass" "agent_nickname":"Planck" …`.
 */
export interface CodexAgentMeta {
  id: string | null;
  parent: string | null;
  path: string | null;
  nickname: string | null;
  cwd: string | null;
  /** Lines before this ordinal are the parent's history, copied over. */
  start: number;
}

export function parseCodexAgentMeta(text: string): CodexAgentMeta {
  const field = (key: string) => new RegExp(`"${key}": *"([^"]*)"`).exec(text)?.[1] ?? null;
  const start = Number(/"subagent_history_start_ordinal": *(\d+)/.exec(text)?.[1] ?? 0);
  return { id: field('id'), parent: field('parent_thread_id'), path: field('agent_path'), nickname: field('agent_nickname'), cwd: field('cwd'), start };
}

/** The keys parseCodexAgentMeta reads, for `grep -oE` on the executor. */
export const CODEX_META_GREP = `"(id|parent_thread_id|agent_path|agent_nickname|cwd|subagent_history_start_ordinal)": *("[^"]*"|[0-9]+)`;

/** Lines of a record that tell a subagent's state, words and usage; the rest stays on the executor. */
export const CODEX_AGENT_TYPES = ['task_started', 'task_complete', 'turn_aborted', 'error', 'token_count', 'turn_context', 'user_message', 'agent_message'];
export const CODEX_AGENT_ALSO = ['"role": *"(assistant|user)"', '"type": *"(function_call|custom_tool_call|local_shell_call|web_search_call)"'];

/** "Message Type: NEW_TASK\nTask name: …\nPayload:\n" is Codex's own envelope. */
export function withoutEnvelope(text: string): string {
  return text.replace(/^Message Type:[^\n]*\n(?:[A-Z][\w ]*:[^\n]*\n)*?Payload:\n?/, '').trim();
}

export interface CodexAgentTotals {
  model: string | null; requests: number; input: number; cacheRead: number; cacheWrite: number; output: number;
}

/**
 * Running totals of one subagent record, always from its first byte. Codex
 * writes the end of each turn, so the state needs no guessing.
 */
export class CodexAgentLog {
  start = 0;
  startedAt: number | null = null;
  lastAt: number | null = null;
  lastText: string | null = null;
  progress: string | null = null;
  progressAt: number | null = null;
  /** What it was asked, when Codex wrote it in plain text. */
  task: string | null = null;
  /** Its first words of its own, for when the task is encrypted. */
  firstText: string | null = null;
  state: 'waiting' | 'running' | 'complete' | 'aborted' | 'failed' = 'waiting';
  stateAt: number | null = null;
  result: string | null = null;
  readonly totals: CodexAgentTotals = { model: null, requests: 0, input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
  private lastTotal = -1;
  /** Prompt of the newest request, what fits, and the effort it runs with. */
  context: number | null = null;
  window: number | null = null;
  effort: string | null = null;

  read(record: Json): void {
    const p = record.payload;
    if (!isRecord(p)) return;
    if (record.type === 'turn_context') { if (typeof p.model === 'string' && p.model) this.totals.model = p.model; if (typeof p.effort === 'string') this.effort = p.effort; return; }
    if (typeof record.ordinal === 'number' && record.ordinal < this.start) return;
    const at = Date.parse(str(record.timestamp)) || Date.now();
    const step = (text: string) => { this.progress = text; this.progressAt = at; };
    const state = (value: CodexAgentLog['state'], result: string | null = null) => {
      this.state = value; this.stateAt = at; this.result = result;
    };
    if (record.type === 'event_msg') {
      switch (p.type) {
        case 'task_started': state('running'); this.lastText = null; this.progress = null; this.progressAt = at; break;
        case 'task_complete':
          if (this.state === 'failed' || this.state === 'aborted' || this.state === 'complete') return;
          state('complete', str(p.last_agent_message).trim() || this.lastText);
          break;
        case 'turn_aborted':
          if (this.state === 'failed' || this.state === 'aborted') return;
          state('aborted', str(p.reason) || null);
          break;
        case 'error':
          if (p.will_retry === true || this.state === 'failed' || this.state === 'aborted') return;
          state('failed', str(p.message) || 'Codex 报告了一个错误');
          break;
        case 'user_message': if (str(p.message).trim()) this.task ??= str(p.message).trim(); break;
        case 'token_count': {
          const total = isRecord(p.info) && isRecord(p.info.total_token_usage) ? p.info.total_token_usage : null;
          if (!total) return;
          const counts = readCodexUsage(total);
          if (!counts) return;
          const sum = promptTokens(counts) + counts.output;
          if (sum <= this.lastTotal) return;
          this.lastTotal = sum;
          const info = p.info as Json;
          const last = isRecord(info.last_token_usage) ? readCodexUsage(info.last_token_usage) : null;
          if (last) this.context = promptTokens(last);
          if (Number(info.model_context_window) > 0) this.window = Number(info.model_context_window);
          this.totals.requests += 1;
          Object.assign(this.totals, { input: counts.input, cacheRead: counts.cacheRead, cacheWrite: counts.cacheWrite5m, output: counts.output });
          break;
        }
        default: return;
      }
    } else if (record.type === 'response_item') {
      if (p.type === 'agent_message' || (p.type === 'message' && p.role === 'user')) {
        const text = withoutEnvelope(textOf(p.content));
        if (text && !/^#\s*AGENTS\.md|^<(?:environment_context|user_instructions|INSTRUCTIONS)/.test(text)) this.task ??= text;
      } else if (p.type === 'message' && p.role === 'assistant') {
        const text = textOf(p.content);
        if (text.trim()) {
          this.lastText = text;
          this.firstText ??= text;
          step(text);
        }
      } else if (p.type === 'function_call' || p.type === 'custom_tool_call' || p.type === 'local_shell_call' || p.type === 'web_search_call') {
        let input: unknown = p.action;
        if (p.type === 'function_call') {
          try { input = JSON.parse(str(p.arguments)); } catch { /* fall back to the name */ }
        }
        const tool = toolOf(str(p.name) || (p.type === 'local_shell_call' ? 'local_shell' : str(p.type)), isRecord(input) ? input : {});
        const detail = plainMessage(tool.input.command ?? tool.input.file_path ?? tool.input.path);
        step([tool.name, detail].filter(Boolean).join(' '));
      } else return;
    } else return;
    this.startedAt ??= at;
    this.lastAt = at;
  }
}
