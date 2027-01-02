// What a run did, read from its own log on demand. Three formats: a Claude
// transcript, `codex exec --json`, and the plain output of a command.

import type { Run, RunLogEntry, RunLogResponse, StrayMessage } from '@relay/shared';
import type { HostExec } from './detached.js';
import { plainMessage, withoutEnvelope } from './codex-transcript.js';
import { linesFunction, pathWord } from './transcript-files.js';
import { mediaKind } from '@relay/shared';
import { transcriptImageBlocks } from '../routes/transcript-images.js';

const MAX_BYTES = 256 * 1024;
const TEXT_LIMIT = 8_000;
const RESULT_LIMIT = 2_000;
const INPUT_LIMIT = 200;

type Json = Record<string, unknown>;
const isRecord = (v: unknown): v is Json => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const str = (v: unknown) => (typeof v === 'string' ? v : '');

function cut(text: string, limit: number): string {
  const chars = Array.from(text.length > limit * 2 ? text.slice(0, limit * 2) : text);
  return chars.length > limit || text.length > limit * 2 ? `${chars.slice(0, limit).join('')}…` : text;
}

function parse(line: string): Json | null {
  try {
    const value: unknown = JSON.parse(line);
    return isRecord(value) ? value : null;
  } catch {
    return null;
  }
}

/** The one part of a tool's input that says what it is about. */
function inputLine(input: unknown): string {
  if (!isRecord(input)) return '';
  const main = ['file_path', 'notebook_path', 'command', 'pattern', 'path', 'url', 'query', 'description', 'prompt']
    .map((key) => str(input[key])).find(Boolean);
  return cut((main ?? JSON.stringify(input)).replace(/\s+/g, ' ').trim(), INPUT_LIMIT);
}

function blockText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((c) => (isRecord(c) ? str(c.text) : str(c))).filter(Boolean).join('\n');
}

const COMPACTED = 'This session is being continued from a previous conversation';

/**
 * What came in as a user message: the task and later instructions, but also
 * what Claude Code writes there itself. The latter becomes a short note, never
 * its raw tags or the text of a summary.
 */
function incoming(raw: string, record: Json): RunLogEntry[] {
  const text = raw.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').trim();
  const inside = (tag: string) => text.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`))?.[1].trim() ?? '';
  const note = (line: string): RunLogEntry[] => [{ kind: 'note', text: cut(line.replace(/\s+/g, ' '), INPUT_LIMIT) }];
  if (record.isCompactSummary === true || text.startsWith(COMPACTED)) return note('上下文已压缩，之前的过程只留下摘要');
  if (/^<command-(name|message|args)>/.test(text)) return note(`运行了 ${`${inside('command-name') || inside('command-message')} ${inside('command-args')}`.trim()}`);
  if (/^<task-notification>/.test(text)) return note(inside('summary') || '收到一条后台任务通知');
  if (/^<local-command-caveat>/.test(text)) return [];
  const output = text.match(/^<((?:local-command|bash)-(?:stdout|stderr|input))>/);
  if (output) {
    const said = text.replace(/<\/?(?:local-command|bash)-(?:stdout|stderr|input)>/g, '').replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').trim();
    return said && !/^Compacted\b/.test(said) ? [{ kind: 'output', text: cut(said, RESULT_LIMIT) }] : [];
  }
  if (/^\[Request interrupted by user/.test(text)) return note('被中断');
  return text ? [{ kind: 'task', text: cut(text, TEXT_LIMIT) }] : [];
}

/** Who wrote a message that came in while the subagent worked, as Claude Code records it (older versions: humanTurn only). */
const originOf = (value: Json): string => (isRecord(value.origin) ? str(value.origin.kind) : value.humanTurn === true ? 'human' : '');

/**
 * Text that came in while the subagent worked, without what Claude Code puts
 * around it: "The user sent a new message while you were working:", the note
 * after it, and the marks around pasted text.
 */
export function arrivedText(raw: string): string {
  return raw
    .replace(/^The (?:user|coordinator) sent a (?:new )?message while you were working:\n/, '')
    .replace(/\n+This is how Claude Code surfaces messages[\s\S]*$/, '')
    .replace(/\n+Address this before completing your current task\.\s*$/, '')
    .replace(/<pasted_content id="[^"]*">\n?([\s\S]*?)\n?<\/pasted_content id="[^"]*">/g, '$1')
    .trim();
}

/** A message from the person at the terminal, or from the chat, that came in while the subagent worked. */
function arrived(record: Json, text: string, origin: string): RunLogEntry[] {
  const at = Date.parse(str(record.timestamp)) || undefined;
  const said = arrivedText(text);
  if (!said) return [];
  if (origin === 'human') return [{ kind: 'task', text: cut(said, TEXT_LIMIT), at, stray: true }];
  if (origin === 'coordinator') return [{ kind: 'task', text: cut(said, TEXT_LIMIT), at }];
  return incoming(said, record).map((entry) => ({ ...entry, at }));
}

export function claudeEntries(record: Json): RunLogEntry[] {
  const attachment = record.attachment;
  if (record.type === 'attachment' && isRecord(attachment) && attachment.type === 'queued_command') {
    return arrived({ ...record, timestamp: record.timestamp ?? attachment.timestamp }, str(attachment.prompt), originOf(attachment));
  }
  const message = record.message;
  if (!isRecord(message) || (record.type !== 'assistant' && record.type !== 'user')) return [];
  if (record.isMeta === true) {
    const origin = originOf(record);
    return record.type === 'user' && (origin === 'human' || origin === 'coordinator') && typeof message.content === 'string'
      ? arrived(record, message.content, origin) : [];
  }
  const at = Date.parse(str(record.timestamp)) || undefined;
  const content = typeof message.content === 'string' ? [{ type: 'text', text: message.content }] : message.content;
  if (!Array.isArray(content)) return [];
  return content.filter(isRecord).flatMap((block): RunLogEntry[] => {
    if (block.type === 'text' && str(block.text).trim()) {
      return record.type === 'user' ? incoming(str(block.text), record).map((entry) => ({ ...entry, at }))
        : [{ kind: 'text', text: cut(str(block.text), TEXT_LIMIT), at }];
    }
    if (block.type === 'tool_use') {
      const input = isRecord(block.input) ? block.input : {};
      // Its answer to the chat, which newer versions hand in with a tool.
      if (block.name === 'SubagentHandback' && str(input.message).trim()) return [{ kind: 'text', text: cut(str(input.message), TEXT_LIMIT), at }];
      const file = str(input.file_path) || str(input.path);
      return [{ kind: 'tool', name: str(block.name), text: inputLine(input), at, ...(mediaKind(file) ? { files: [file] } : {}) }];
    }
    if (block.type === 'tool_result') {
      const images = transcriptImageBlocks(block.content);
      if (/^\{"success":true,"message":"Report delivered to your caller/.test(blockText(block.content))) return [];
      return [{ kind: 'result', text: cut(blockText(block.content), RESULT_LIMIT), at, ...(images.length ? { images } : {}) }];
    }
    return [];
  });
}

/** null when the line is not a codex event. */
export function codexEntries(event: Json): RunLogEntry[] | null {
  const type = str(event.type);
  if (!/^(thread|turn|item|relay)\.|^error$/.test(type)) return null;
  const failure = type === 'turn.failed' && isRecord(event.error) ? str(event.error.message) : type === 'error' ? str(event.message) : '';
  if (failure) return [{ kind: 'result', text: cut(failure, RESULT_LIMIT) }];
  const item = event.item;
  if (type !== 'item.completed' || !isRecord(item)) return [];
  switch (item.type) {
    case 'agent_message': return [{ kind: 'text', text: cut(str(item.text), TEXT_LIMIT) }];
    case 'error': return [{ kind: 'result', text: cut(str(item.message), RESULT_LIMIT) }];
    case 'command_execution': {
      const code = item.exit_code;
      const output = str(item.aggregated_output) + (typeof code === 'number' && code !== 0 ? `\n（退出码 ${code}）` : '');
      return [{ kind: 'tool', name: 'Bash', text: cut(str(item.command).replace(/\s+/g, ' '), INPUT_LIMIT) },
        ...(output.trim() ? [{ kind: 'result' as const, text: cut(output, RESULT_LIMIT) }] : [])];
    }
    case 'file_change': {
      const changes = Array.isArray(item.changes) ? item.changes.filter(isRecord) : [];
      return changes.map((c) => ({ kind: 'tool', name: c.kind === 'add' ? 'Write' : c.kind === 'delete' ? 'Delete' : 'Edit', text: str(c.path) }));
    }
    case 'reasoning': return [];
    default: return [{ kind: 'tool', name: str(item.tool) || str(item.type), text: inputLine(item.arguments ?? item) }];
  }
}

/** Lines of a Codex subagent's record worth showing. */
const CODEX_RECORD_TYPES = ['message', 'agent_message', 'function_call', 'custom_tool_call', 'local_shell_call', 'web_search_call',
  'function_call_output', 'custom_tool_call_output', 'local_shell_call_output', 'turn_aborted', 'error'];
const isCodexRecord = (ref: string) => /\/rollout-[^/]*\.jsonl$/.test(ref);

/**
 * One line of a Codex record (rollout-….jsonl). Lines before `start` are the
 * parent's history that a subagent was given, not its own work.
 */
export function codexRecordEntries(record: Json, start = 0): RunLogEntry[] {
  if (typeof record.ordinal === 'number' && record.ordinal < start) return [];
  const p = record.payload;
  if (!isRecord(p)) return [];
  const at = Date.parse(str(record.timestamp)) || undefined;
  if (record.type === 'event_msg') {
    const reason = str(p.reason);
    if (p.type === 'turn_aborted') return [{ kind: 'note', text: reason && reason !== 'interrupted' ? `被中断：${cut(reason, INPUT_LIMIT)}` : '被中断', at }];
    if (p.type === 'error') {
      const title = p.will_retry === true ? 'Codex 将重试' : 'Codex 出错';
      return [{ kind: 'note', text: str(p.message) ? `${title}：${cut(str(p.message), RESULT_LIMIT)}` : title, at }];
    }
    return [];
  }
  if (record.type !== 'response_item') return [];
  switch (p.type) {
    case 'message': {
      const text = plainMessage(blockText(p.content))?.trim();
      if (!text) return [];
      if (p.role === 'assistant') return [{ kind: 'text', text: cut(text, TEXT_LIMIT), at }];
      return p.role === 'user' ? [{ kind: 'task', text: cut(text, TEXT_LIMIT), at }] : [];
    }
    case 'agent_message': {
      const raw = blockText(p.content);
      const text = plainMessage(withoutEnvelope(raw));
      if (text) return [{ kind: 'task', text: cut(text, TEXT_LIMIT), at }];
      const what = /^Message Type: *NEW_TASK/.test(raw) ? '新任务' : '消息';
      return [{ kind: 'note', text: `收到 ${str(p.author) || '主代理'} 的${what}（内容已加密）`, at }];
    }
    case 'function_call': {
      let args: unknown = p.arguments;
      try { args = JSON.parse(str(p.arguments) || '{}'); } catch { /* as written */ }
      return [{ kind: 'tool', name: str(p.name), text: isRecord(args) ? inputLine(args) : cut(str(p.arguments), INPUT_LIMIT), at }];
    }
    case 'custom_tool_call': return [{ kind: 'tool', name: str(p.name), text: cut(str(p.input).replace(/\s+/g, ' ').trim(), INPUT_LIMIT), at }];
    case 'local_shell_call':
    case 'web_search_call': return [{ kind: 'tool', name: p.type === 'local_shell_call' ? 'Bash' : 'web_search', text: inputLine(p.action), at }];
    default: {
      const out = p.output;
      const text = typeof out === 'string' ? out : isRecord(out) ? str(out.content) || blockText(out.content) : blockText(out);
      return text.trim() ? [{ kind: 'result', text: cut(text, RESULT_LIMIT), at }] : [];
    }
  }
}

function plainEntries(text: string): RunLogEntry[] {
  const entries: RunLogEntry[] = [];
  let output: string[] = [];
  const flush = () => {
    // Without colour codes; of a line that redraws itself only the last state counts.
    const clean = output.map((line) => line.replace(/\r$/, '').replace(/\x1b\[[0-9;?]*[A-Za-z]/g, ''))
      .map((line) => line.slice(line.lastIndexOf('\r') + 1)).join('\n');
    if (clean.trim()) entries.push({ kind: 'output', text: clean });
    output = [];
  };
  for (const line of text.replace(/\n$/, '').split('\n')) {
    const event = line.startsWith('{') ? parse(line) : null;
    const known = event && codexEntries(event);
    if (known) { flush(); entries.push(...known); } else output.push(line);
  }
  flush();
  return entries;
}

/** Bytes that make whole lines, or whole characters when there is no line end to wait for. */
export function wholeBytes(bytes: Buffer, final: boolean): number {
  const line = bytes.lastIndexOf(0x0a) + 1;
  if (line > 0 && !final) return line;
  if (!final && bytes.length < MAX_BYTES) return 0;
  // Step back over a character whose last bytes are still missing.
  for (let back = 1; back <= Math.min(3, bytes.length); back += 1) {
    const byte = bytes[bytes.length - back];
    if ((byte & 0xc0) === 0x80) continue;
    const need = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : byte >= 0xc0 ? 2 : 1;
    return need > back ? bytes.length - back : bytes.length;
  }
  return bytes.length;
}

/** null when the file is gone. A transcript can be read up to `before`, e.g. the next message of the user's. */
export async function readRunLog(exec: HostExec, run: Pick<Run, 'log_ref' | 'status'>, after: number, before?: number): Promise<RunLogResponse | null> {
  const codex = Boolean(run.log_ref && isCodexRecord(run.log_ref));
  const over = run.status !== 'running' && (run.status !== 'waiting' || codex);
  if (!run.log_ref) return { entries: [], next: 0, done: over };
  const file = pathWord(run.log_ref);
  const from = Math.max(0, Math.floor(after) || 0);
  const transcript = run.log_ref.endsWith('.jsonl');
  const end = transcript && before && before > from ? before : null;
  if (end === null && before && before <= from) return { entries: [], next: from, done: true };
  const res = await exec(`${codex ? linesFunction(CODEX_RECORD_TYPES, MAX_BYTES) : linesFunction(['assistant', 'user', 'queued_command'], MAX_BYTES)}
f=${file}; [ -f "$f" ] || { echo gone; exit 0; }
echo "size $(($(wc -c < "$f")))"
${codex ? `printf '@O '; head -n 1 "$f" | grep -oE '"subagent_history_start_ordinal": *[0-9]+' | grep -oE '[0-9]+$'; echo\n` : ''}${transcript ? `lines "$f" ${from}${end ? ` ${end - from}` : ''}` : `tail -c +${from + 1} "$f" | head -c ${MAX_BYTES} | base64`}`);
  if (res.exitCode !== 0) throw new Error(res.stderr.trim() || '读不到执行机上的日志');
  const [head, ...rest] = res.stdout.split('\n');
  if (head === 'gone') return null;
  const size = Number(head.slice(5));
  if (transcript) {
    const read = rest.find((l) => l.startsWith('@E '));
    if (!read) throw new Error('读不到执行机上的日志');
    const next = from + Number(read.slice(3));
    const start = Number(rest.find((l) => l.startsWith('@O '))?.slice(3) || 0);
    const entries = dropRepeats(rest.flatMap((l) => { const r = parse(l); return !r ? [] : codex ? codexRecordEntries(r, start) : claudeEntries(r); }));
    // A line cut short by a crash stays unread for good; more than that means there is another page.
    return { entries, next, done: (end !== null && next >= end) || (over && (next >= size || next === from)) };
  }
  const bytes = Buffer.from(rest.join(''), 'base64');
  const last = over && from + bytes.length >= size;
  const used = wholeBytes(bytes, last);
  const next = last ? from + bytes.length : from + used;
  return { entries: used > 0 ? plainEntries(bytes.subarray(0, used).toString('utf8')) : [], next, done: over && next >= size };
}

/** Claude Code can record a message twice: queued while the subagent works, then as it takes it in. */
function dropRepeats(entries: RunLogEntry[]): RunLogEntry[] {
  return entries.filter((entry, i) => !entry.stray || !entries.slice(Math.max(0, i - 40), i)
    .some((e) => e.stray && e.text === entry.text && Math.abs((e.at ?? 0) - (entry.at ?? 0)) < 10 * 60_000));
}

const STRAY_LINE_LIMIT = 256 * 1024;

/**
 * Messages for the chat that reached one of its subagents instead: Claude Code
 * marks what the person at the terminal sent as coming from a human. One
 * command reads all the transcripts; only those lines leave the executor.
 */
export async function findStrays(exec: HostExec, runs: Array<Pick<Run, 'id' | 'log_ref'>>): Promise<StrayMessage[]> {
  const files = runs.filter((r) => r.log_ref?.endsWith('.jsonl') && /^[\w-]+$/.test(r.id));
  if (!files.length) return [];
  const res = await exec(files.map((r) => `f=${pathWord(r.log_ref!)}; [ -f "$f" ] && { echo "@F ${r.id}"; LC_ALL=C awk -v max=${STRAY_LINE_LIMIT} '
(index($0, "\\"kind\\":\\"human\\"") || index($0, "\\"humanTurn\\":true")) && length($0) < max { print "@O " n; print }
{ n += length($0) + 1 }' "$f"; }`).join('\n') + '\ntrue');
  if (res.exitCode !== 0) throw new Error(res.stderr.trim() || '读不到执行机上的子代理记录');
  const strays: StrayMessage[] = [];
  for (const part of res.stdout.split(/^@F /m).slice(1)) {
    const [runId, ...lines] = part.split('\n');
    const found: StrayMessage[] = [];
    for (let i = 0; i < lines.length; i += 1) {
      if (!lines[i].startsWith('@O ')) continue;
      const record = parse(lines[i + 1] ?? '');
      if (!record) continue;
      const offset = Number(lines[i].slice(3));
      for (const entry of claudeEntries(record)) {
        if (!entry.stray) continue;
        const known = found.some((f) => f.text === entry.text && Math.abs((f.at ?? 0) - (entry.at ?? 0)) < 10 * 60_000);
        if (!known) found.push({ runId: runId.trim(), text: entry.text, at: entry.at ?? null, offset });
      }
    }
    strays.push(...found);
  }
  return strays.sort((a, b) => (a.at ?? 0) - (b.at ?? 0));
}
