// Going back in a Claude conversation: Claude only knows what its transcript
// holds, so Relay writes a shortened copy under a new id and resumes that. The
// original file is never changed.

import { randomUUID } from 'node:crypto';
import { encodeClaudeProjectDir, messageKey, type SessionEvent } from '@relay/shared';
import { readInternalText } from './internal-text.js';
import { shellQuote, shellQuoteRemotePath } from './remote/ssh-control.js';
import type { ShellExec } from './tmux.js';

export class TranscriptCutError extends Error {
  readonly statusCode = 409;
}

export interface CutTarget {
  /** Every event of the chat, oldest first. */
  events: SessionEvent[];
  /**
   * From `cutPoint`. User message: keep what came before it. Reply: keep it and
   * what came before. null: keep everything.
   */
  at: SessionEvent | null;
}

export interface CutResult {
  /** null: nothing was said before that point, so the chat starts empty. */
  claudeSessionId: string | null;
  /** Size of the new file: everything in it is already in Relay's events. */
  offset: number;
}

export interface TranscriptPlace {
  cwd: string;
  claudeSessionId: string;
  /** Default ~/.claude/projects. */
  projectsRoot?: string;
  /** The new chat works in another folder; Claude looks for its transcript there. */
  newCwd?: string;
}

interface Row { offset: number; end: number; raw: Record<string, unknown> }
interface Prompt { offset: number; key: string; at: number }

const isRecord = (x: unknown): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x);

export function isInterruptNote(text: string): boolean {
  return text.startsWith('[Request interrupted by user');
}

/** Comparison key of a message; `/compact now` is stored by Claude as tags. */
export function promptKey(text: string): string {
  const internal = readInternalText(text);
  return messageKey(internal?.kind === 'command' ? internal.text : text);
}

function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  return Array.isArray(content)
    ? content.filter(isRecord).filter((b) => b.type === 'text').map((b) => String(b.text ?? '')).join('\n') : '';
}

/** What the user said, among the many rows with type "user". */
function asPrompt({ offset, raw }: Row): Prompt | null {
  const at = Date.parse(String(raw.timestamp ?? '')) || 0;
  if (raw.isSidechain === true) return null;
  if (raw.type === 'attachment') {
    // Sent during a turn: Claude picks it up between two steps, not as a "user" row.
    const a = isRecord(raw.attachment) ? raw.attachment : {};
    if (a.type !== 'queued_command' || (a.commandMode !== undefined && a.commandMode !== 'prompt')) return null;
    const key = promptKey(textOf(a.prompt));
    return key ? { offset, key, at } : null;
  }
  if (raw.type !== 'user' || raw.isMeta === true || raw.isCompactSummary === true) return null;
  if (raw.turnOrigin === 'task_notification' || (isRecord(raw.origin) && raw.origin.kind === 'task-notification')) return null;
  const content = isRecord(raw.message) ? raw.message.content : raw.content;
  if (Array.isArray(content) && content.some((b) => isRecord(b) && b.type === 'tool_result')) return null;
  const text = textOf(content);
  // Output of a command, a reminder: stored as "user", but nobody said it.
  const internal = readInternalText(text);
  if (internal && internal.kind !== 'command' && !(isRecord(raw.origin) && raw.origin.kind === 'human')) return null;
  const key = promptKey(text);
  return key && !isInterruptNote(text) ? { offset, key, at } : null;
}

export function userPrompts(events: SessionEvent[]): SessionEvent[] {
  return events.filter((e) => e.kind === 'user' && !e.parent_tool_use_id &&
    typeof e.payload?.text === 'string' && !isInterruptNote(e.payload.text) && promptKey(e.payload.text));
}

/**
 * The nearest point where the transcript can be cut: a user message or a reply.
 * Anything else (a tool call, a notice) means the end of its turn. null: the end.
 */
export function cutPoint(events: SessionEvent[], event: SessionEvent): SessionEvent | null {
  const prompts = userPrompts(events);
  if (prompts.some((e) => e.id === event.id)) return event;
  if (event.kind === 'assistant' && !event.parent_tool_use_id && typeof event.payload?.messageId === 'string') return event;
  return prompts.find((e) => e.id > event.id) ?? null;
}

/**
 * Claude writes the result of /compact in front of the command: a boundary, the
 * summary, then the command itself. Taking the command back takes those back too,
 * or the conversation would stay compacted.
 */
function startOfPrompt(rows: Row[], prompt: Prompt): number {
  if (!/^\/compact/.test(prompt.key)) return prompt.offset;
  for (let i = rows.findIndex((r) => r.offset === prompt.offset) - 1; i >= 0; i -= 1) {
    const { raw, offset } = rows[i];
    // An older boundary belongs to an earlier compaction, not to this command.
    if (raw.subtype === 'compact_boundary') return Date.parse(String(raw.timestamp ?? '')) >= prompt.at ? offset : prompt.offset;
    if (raw.isMeta !== true && raw.isCompactSummary !== true) break;
  }
  return prompt.offset;
}

/**
 * Which row belongs to which message. The order is the same on both sides, but
 * either may have extras (a message never delivered, one typed in the terminal),
 * and the same words can occur many times: match as many as possible, then
 * prefer the closest times.
 */
export function matchPrompts(events: Array<{ key: string; at: number }>, prompts: Prompt[]): Array<Prompt | null> {
  const n = events.length;
  const m = prompts.length;
  type Score = [matched: number, distance: number];
  const better = (a: Score, b: Score) => a[0] > b[0] || (a[0] === b[0] && a[1] < b[1]);
  const best: Score[][] = Array.from({ length: n + 1 }, () => Array.from({ length: m + 1 }, (): Score => [0, 0]));
  const pair = (i: number, j: number): Score | null => events[i].key === prompts[j].key
    ? [best[i + 1][j + 1][0] + 1, best[i + 1][j + 1][1] + Math.abs(events[i].at - prompts[j].at)] : null;
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      let top = best[i + 1][j];
      if (better(best[i][j + 1], top)) top = best[i][j + 1];
      const p = pair(i, j);
      best[i][j] = p && !better(top, p) ? p : top;
    }
  }
  const out: Array<Prompt | null> = [];
  for (let i = 0, j = 0; i < n; i += 1) {
    out[i] = null;
    while (j < m) {
      const p = pair(i, j);
      const here = best[i][j];
      if (p && p[0] === here[0] && p[1] === here[1]) { out[i] = prompts[j]; j += 1; break; }
      const skip = best[i + 1][j];
      if (skip[0] === here[0] && skip[1] === here[1]) break;
      j += 1;
    }
  }
  return out;
}

function find(place: TranscriptPlace): string {
  const root = shellQuoteRemotePath((place.projectsRoot ?? '~/.claude/projects').replace(/\/+$/, ''));
  const file = shellQuote(`${place.claudeSessionId}.jsonl`);
  // Claude resolves links in the folder's path, Relay does not: look by id as well.
  return `R=${root}; F="$R"/${shellQuote(encodeClaudeProjectDir(place.cwd))}/${file}
[ -f "$F" ] || for X in "$R"/*/${file}; do F=$X; done
`;
}

/** Copies the conversation up to a point. Throws when that point cannot be found. */
export async function cutTranscript(exec: ShellExec, place: TranscriptPlace, target: CutTarget): Promise<CutResult> {
  const { at } = target;
  if (!/^[\w-]+$/.test(place.claudeSessionId)) throw new TranscriptCutError('Claude 的对话编号无效，没有改动');
  const messageId = at?.kind === 'assistant' && typeof at.payload?.messageId === 'string' ? at.payload.messageId : '';

  // Only the rows that can be a cut point travel; a transcript may be very large.
  const res = await exec(`${find(place)}[ -f "$F" ] || exit 44
LC_ALL=C awk -v id=${shellQuote(messageId ? `"id":"${messageId}"` : '')} '{
  user = index($0, "\\"type\\":\\"user\\"") && !index($0, "\\"type\\":\\"tool_result\\"")
  if (user || index($0, "\\"subtype\\":\\"compact_boundary\\"") || index($0, "\\"type\\":\\"queued_command\\"") || (id != "" && index($0, id) && index($0, "\\"type\\":\\"assistant\\""))) printf "%.0f:%s\\n", off, $0
  last = off; off += length($0) + 1
} END { printf "size:%.0f\\nlast:%.0f\\n", off, last }' "$F"
[ "$(tail -c 1 "$F" | od -An -tx1 | tr -d ' ')" = 0a ] || echo partial`, { timeoutMs: 60_000 });
  if (res.exitCode === 44) throw new TranscriptCutError('执行机上找不到这段对话的 Claude 记录，没有改动');
  if (res.exitCode !== 0) throw new TranscriptCutError(`读不到执行机上的 Claude 记录，没有改动：${res.stderr.trim().slice(0, 300)}`);

  const rows: Row[] = [];
  let size = 0;
  let last = 0;
  for (const line of res.stdout.split('\n')) {
    const total = /^(size|last):(\d+)$/.exec(line);
    if (total?.[1] === 'size') size = Number(total[2]);
    if (total?.[1] === 'last') last = Number(total[2]);
    if (line === 'partial') size = last; // the last row is still being written
    const colon = line.indexOf(':');
    if (colon < 1 || !/^\d+$/.test(line.slice(0, colon))) continue;
    const offset = Number(line.slice(0, colon));
    try {
      const raw: unknown = JSON.parse(line.slice(colon + 1));
      if (isRecord(raw)) rows.push({ offset, end: offset + Buffer.byteLength(line.slice(colon + 1)) + 1, raw });
    } catch {
      // A row still being written.
    }
  }
  const prompts = rows.map(asPrompt).filter((x): x is Prompt => x !== null);

  const beforePrompt = (event: SessionEvent): number | null => {
    const sent = userPrompts(target.events);
    const matched = matchPrompts(sent.map((e) => ({ key: promptKey(String(e.payload.text)), at: e.created_at })), prompts);
    const prompt = matched[sent.findIndex((e) => e.id === event.id)];
    return prompt ? startOfPrompt(rows, prompt) : null;
  };

  let cut: number | null;
  if (!at) cut = size;
  else if (at.kind === 'user') cut = beforePrompt(at);
  else {
    // One reply is stored as several rows with the same id: text, then each tool call.
    const text = String(at.payload?.text ?? '');
    const own = messageId ? rows.filter((r) => r.raw.type === 'assistant' && isRecord(r.raw.message) && r.raw.message.id === messageId) : [];
    cut = own.filter((r) => textOf((r.raw.message as Record<string, unknown>).content) === text).at(-1)?.end ?? null;
  }
  if (cut === null) {
    throw new TranscriptCutError('在 Claude 的记录里找不到这条消息，没有改动。它可能没有送达，或对话在终端里被清空过。');
  }
  if (!prompts.some((p) => p.offset < cut)) return { claudeSessionId: null, offset: 0 };

  const id = randomUUID();
  const old = place.claudeSessionId;
  // Only the id fields change: paths in the text still point to the old session's files,
  // and changed text would cost the prompt cache. A message left in the queue would be sent again.
  const made = await exec(`umask 077
${find(place)}P=${place.newCwd && place.newCwd !== place.cwd ? `"$R"/${shellQuote(encodeClaudeProjectDir(place.newCwd))}` : '$(dirname "$F")'}
mkdir -p "$P"; N="$P"/${id}.jsonl
head -c ${cut} "$F" | LC_ALL=C sed -e '/^{"type":"queue-operation"/d' -e 's/"sessionId":"${old}"/"sessionId":"${id}"/g' -e 's/"session_id":"${old}"/"session_id":"${id}"/g' > "$N.tmp" || exit 1
mv "$N.tmp" "$N" && wc -c < "$N"`, { timeoutMs: 60_000 });
  const offset = Number(made.stdout.trim());
  if (made.exitCode !== 0 || !(offset > 0)) {
    throw new TranscriptCutError(`没能在执行机上写出新的 Claude 记录，没有改动：${made.stderr.trim().slice(0, 300)}`);
  }
  return { claudeSessionId: id, offset };
}
