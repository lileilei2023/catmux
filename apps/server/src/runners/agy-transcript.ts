// Follows what an interactive Antigravity CLI writes to its own record of the
// conversation: ~/.gemini/antigravity-cli/brain/<id>/.system_generated/logs/
// transcript_full.jsonl (transcript.jsonl holds the same with long texts cut).
// One JSON object per step:
//
//   {"step_index":0,"source":"USER_EXPLICIT","type":"USER_INPUT","status":"DONE","created_at":"…Z","content":"<USER_REQUEST>\n…"}
//   {"step_index":2,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","content":"…","tool_calls":[{"name":"run_command","args":{…}}]}
//   {"step_index":3,"source":"MODEL","type":"RUN_COMMAND","status":"DONE","content":"…"}
//
// Nothing marks the end of a turn: it is the reply that asks for no tool. The
// record names neither the folder nor the process, so it is found by the
// message Relay sent. Nothing is sent to a model.

import type { NormalizedEvent } from '@relay/shared';
import { pickBySent, type CodexTranscriptCallbacks, type RecordKind } from './codex-transcript.js';
import { shellQuote, shellQuoteRemotePath } from './remote/ssh-control.js';

type Json = Record<string, unknown>;
const isRecord = (v: unknown): v is Json => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const str = (v: unknown): string => (typeof v === 'string' ? v : '');

/** What the user typed, without what Antigravity puts around it. */
export function agyRequest(content: string): string {
  const inner = /^\s*<USER_REQUEST>\r?\n?([\s\S]*?)(?:\r?\n?<\/USER_REQUEST>|$)/.exec(content)?.[1];
  return inner ?? content;
}

/** Arguments are written as JSON inside a string: "\"ls\"". */
function plainArgs(args: unknown): Json {
  if (!isRecord(args)) return {};
  return Object.fromEntries(Object.entries(args).map(([key, value]) => {
    if (typeof value !== 'string' || !/^\s*["[{]|^(?:true|false|-?\d+(?:\.\d+)?)$/.test(value)) return [key, value];
    try { return [key, JSON.parse(value) as unknown]; } catch { return [key, value]; }
  }));
}

/** The everyday tools look like Claude's in the chat. */
function toolOf(name: string, args: Json): { name: string; input: Json } {
  const file = str(args.Path) || str(args.AbsolutePath) || str(args.TargetFile);
  if (name === 'run_command' && str(args.CommandLine)) return { name: 'Bash', input: { command: str(args.CommandLine), ...(str(args.toolSummary) ? { description: str(args.toolSummary) } : {}) } };
  if (/^(?:read_file|view_file)$/.test(name) && file) return { name: 'Read', input: { file_path: file } };
  if (/^(?:write_file|write_to_file)$/.test(name) && file) return { name: 'Write', input: { file_path: file, content: str(args.Content) || str(args.CodeContent) } };
  if (name === 'edit_file' && file) return { name: 'Edit', input: { file_path: file, old_string: str(args.Target), new_string: str(args.Replacement) } };
  return { name, input: args };
}

export class AgyTranscriptParser {
  private readonly seen = new Set<string>();
  /** Calls without a result yet, oldest first: results do not say which call they belong to. */
  private waiting: string[] = [];
  private active: boolean | null = null;
  private last = 0;
  quiet = false;

  constructor(private readonly cb: CodexTranscriptCallbacks, private readonly through = 0) {}

  get turnActive(): boolean | null { return this.active; }

  parseLine(line: string): void {
    let raw: unknown;
    try { raw = JSON.parse(line); } catch { return; }
    if (!isRecord(raw) || typeof raw.type !== 'string') return;
    const status = str(raw.status).replace(/^CORTEX_STEP_STATUS_/, '');
    // A step still under way comes again once it is over.
    if (/^(?:PENDING|RUNNING|GENERATING|WAITING|QUEUED)$/.test(status)) return;
    const content = str(raw.content);
    // After /rewind the numbers start again from an earlier one.
    const key = `${String(raw.step_index)}:${raw.type}:${str(raw.created_at)}:${content.length}`;
    if (this.seen.has(key)) return;
    this.seen.add(key);
    const at = this.timeOf(raw.created_at);
    if (raw.type === 'USER_INPUT') return this.user(content, at);
    if (raw.type === 'PLANNER_RESPONSE') return this.reply(raw, content, status, at);
    if (raw.type === 'CHECKPOINT') return this.emit({ kind: 'system', payload: { level: 'info', code: 'agy_compacted', message: '上下文已压缩', ...(content ? { detail: content } : {}) }, createdAt: at });
    if (raw.type === 'ERROR_MESSAGE') return this.emit({ kind: 'system', payload: { level: 'error', code: 'agy_error', message: `Antigravity 报告了一个错误：${content || '没有说明'}` }, createdAt: at });
    if (raw.source !== 'MODEL') return;
    const id = this.waiting.shift();
    if (id) this.emit({ kind: 'tool_result', payload: { toolUseId: id, content, ...(/ERROR|FAIL|CANCEL|INTERRUPT/.test(status) ? { isError: true } : {}) }, createdAt: at });
  }

  private user(content: string, at: number): void {
    this.waiting = [];
    this.active = true;
    if (!this.quiet) this.cb.onTurnStart?.();
    const text = agyRequest(content);
    if (text.trim()) this.emit({ kind: 'user', payload: { text }, createdAt: at });
  }

  private reply(raw: Json, content: string, status: string, at: number): void {
    if (/CANCEL|INTERRUPT/.test(status)) return this.end({ kind: 'aborted', reason: 'interrupted' });
    // A failed planner step may still contain text or proposed calls. Neither
    // is an answer (including a Relay report) or evidence of a tool starting.
    if (/ERROR|FAIL/.test(status)) return this.end({ kind: 'error', message: str(raw.error) || content.trim() || '没有说明原因' });
    const calls = Array.isArray(raw.tool_calls) ? raw.tool_calls.filter(isRecord) : [];
    const answer = !calls.length && /^(?:DONE|SUCCESS|SUCCEEDED|COMPLETE|COMPLETED)$/.test(status) && Boolean(content.trim());
    if (content.trim()) this.emit({ kind: 'assistant', payload: { text: content, ...(answer ? { stopReason: 'end_turn' } : {}) }, createdAt: at });
    if (!calls.length) {
      // Thinking alone is a step on the way, not an answer.
      return answer ? this.end({ kind: 'complete' }) : undefined;
    }
    this.active = true;
    for (const [i, call] of calls.entries()) {
      const id = `agy-${at}-${String(raw.step_index)}-${i}`;
      const tool = toolOf(str(call.name) || 'tool', plainArgs(call.args));
      this.waiting.push(id);
      this.emit({ kind: 'tool_use', payload: { toolUseId: id, name: tool.name, input: tool.input }, createdAt: at });
    }
  }

  private end(how: Parameters<NonNullable<CodexTranscriptCallbacks['onTurnEnd']>>[0]): void {
    this.active = false;
    this.waiting = [];
    if (!this.quiet) this.cb.onTurnEnd?.(how);
  }

  /** Written in whole seconds: taken as they are, an answer would come before the message it answers. */
  private timeOf(value: unknown): number {
    const text = str(value);
    const parsed = Date.parse(text);
    const at = Number.isNaN(parsed) ? Date.now() : /\.\d+/.test(text) ? parsed : Math.max(parsed, Math.min(parsed + 999, Date.now()));
    this.last = Math.max(this.last, at);
    return this.last;
  }

  private emit(event: NormalizedEvent): void {
    if (this.quiet || event.createdAt! <= this.through) return;
    this.cb.onEvent(event);
  }
}

const LOGS = '.system_generated/logs';
const AGY_ID = /\/brain\/([\w-]+)\/\.system_generated\/logs\/transcript(?:_full)?\.jsonl$/;

export const agyIdFromPath = (file: string): string | null => AGY_ID.exec(file)?.[1] ?? null;

/** Same answer format as Codex's script: the clock, the record of a known id, the recent ones with their first message. */
export function agyLocateScript(o: { id?: string; candidates: boolean; home?: string; withinMinutes?: number }): string {
  if (o.id && !/^[\w-]+$/.test(o.id)) throw new Error('Invalid Antigravity conversation id');
  const home = o.home ? shellQuoteRemotePath(o.home) : '"$HOME/.gemini/antigravity-cli"';
  return `B=${home}/brain
echo "@now $(date +%s)"
best() { for f in "$1/${LOGS}/transcript_full.jsonl" "$1/${LOGS}/transcript.jsonl"; do [ -f "$f" ] && { echo "$f"; return; }; done; }
${o.id ? `f=$(best "$B/"${shellQuote(o.id)}); [ -n "$f" ] && echo "@id $f"\n` : ''}${o.candidates ? `find "$B" -mindepth 4 -maxdepth 4 -name 'transcript*.jsonl' -mmin -${Math.max(1, Math.floor(o.withinMinutes ?? 15))} 2>/dev/null | sed 's|/${LOGS}/[^/]*$||' | sort -u | tail -n 60 | while IFS= read -r d; do
  f=$(best "$d"); [ -n "$f" ] || continue
  printf '@cand %s\\t' "$f"; head -c 2000 "$f" | head -n 1 | LC_ALL=C tr '\\t\\r' '  '; echo
  printf '@user %s\\t' "$f"; grep -m 1 -E '"type": *"USER_INPUT"' "$f" 2>/dev/null | head -c 6000 | LC_ALL=C tr '\\t\\r\\n' '   '; echo
done
` : ''}exit 0`;
}

export function agyRecords(home?: string): RecordKind {
  return {
    parser: (cb, through) => new AgyTranscriptParser(cb, through),
    locate: (o) => agyLocateScript({ ...o, home }),
    idOf: agyIdFromPath,
    // Only what was said tells whose record it is, so nothing is taken before the first message.
    pick: (candidates, _cwd, since, taken, sent) => pickBySent(candidates.filter((x) => {
      const stamp = Date.parse(/"created_at": *"([^"]+)"/.exec(x.user)?.[1] ?? '');
      return !taken(x.path) && (Number.isNaN(stamp) || stamp / 1000 >= since);
    }), sent, (line) => {
      const raw = /"content": *"((?:[^"\\]|\\.)*)/.exec(line)?.[1];
      return raw === undefined ? null : raw;
    }, agyRequest),
  };
}
