// What a run did, read from its own log on demand. Three formats: a Claude
// transcript, `codex exec --json`, and the plain output of a command.

import type { Run, RunLogEntry, RunLogResponse } from '@relay/shared';
import type { HostExec } from './detached.js';
import { linesFunction, pathWord } from './transcript-files.js';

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
  return content.map((c) => (isRecord(c) ? str(c.text) || (c.type === 'image' ? '[图片]' : '') : str(c))).filter(Boolean).join('\n');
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

export function claudeEntries(record: Json): RunLogEntry[] {
  const message = record.message;
  if (!isRecord(message) || record.isMeta === true || (record.type !== 'assistant' && record.type !== 'user')) return [];
  const at = Date.parse(str(record.timestamp)) || undefined;
  const content = typeof message.content === 'string' ? [{ type: 'text', text: message.content }] : message.content;
  if (!Array.isArray(content)) return [];
  return content.filter(isRecord).flatMap((block): RunLogEntry[] => {
    if (block.type === 'text' && str(block.text).trim()) {
      return record.type === 'user' ? incoming(str(block.text), record).map((entry) => ({ ...entry, at }))
        : [{ kind: 'text', text: cut(str(block.text), TEXT_LIMIT), at }];
    }
    if (block.type === 'tool_use') return [{ kind: 'tool', name: str(block.name), text: inputLine(block.input), at }];
    if (block.type === 'tool_result') return [{ kind: 'result', text: cut(blockText(block.content), RESULT_LIMIT), at }];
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

/** null when the file is gone. */
export async function readRunLog(exec: HostExec, run: Pick<Run, 'log_ref' | 'status'>, after: number): Promise<RunLogResponse | null> {
  const over = run.status !== 'running' && run.status !== 'waiting';
  if (!run.log_ref) return { entries: [], next: 0, done: over };
  const file = pathWord(run.log_ref);
  const from = Math.max(0, Math.floor(after) || 0);
  const transcript = run.log_ref.endsWith('.jsonl');
  const res = await exec(`${linesFunction(['assistant', 'user'], MAX_BYTES)}
f=${file}; [ -f "$f" ] || { echo gone; exit 0; }
echo "size $(($(wc -c < "$f")))"
${transcript ? `lines "$f" ${from}` : `tail -c +${from + 1} "$f" | head -c ${MAX_BYTES} | base64`}`);
  if (res.exitCode !== 0) throw new Error(res.stderr.trim() || '读不到执行机上的日志');
  const [head, ...rest] = res.stdout.split('\n');
  if (head === 'gone') return null;
  const size = Number(head.slice(5));
  if (transcript) {
    const end = rest.find((l) => l.startsWith('@E '));
    if (!end) throw new Error('读不到执行机上的日志');
    const next = from + Number(end.slice(3));
    const entries = rest.flatMap((l) => { const r = parse(l); return r ? claudeEntries(r) : []; });
    // A line cut short by a crash stays unread for good; more than that means there is another page.
    return { entries, next, done: over && (next >= size || next === from) };
  }
  const bytes = Buffer.from(rest.join(''), 'base64');
  const last = over && from + bytes.length >= size;
  const used = wholeBytes(bytes, last);
  const next = last ? from + bytes.length : from + used;
  return { entries: used > 0 ? plainEntries(bytes.subarray(0, used).toString('utf8')) : [], next, done: over && next >= size };
}
