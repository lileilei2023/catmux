// The Claude side of a batch. Saidone only speaks to the chat the person opened
// themselves: it asks for read-only subagents there, and reads what happened
// from the records Claude Code writes, never from what the chat says about it.

import type { HostExec } from '../runners/detached.js';

type Json = Record<string, unknown>;
const isRecord = (v: unknown): v is Json => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const parse = (text: string): Json[] => text.split('\n').flatMap((line) => {
  try { const x: unknown = JSON.parse(line); return isRecord(x) ? [x] : []; } catch { return []; }
});
const blocks = (e: Json): Json[] => {
  const content = isRecord(e.message) ? e.message.content : null;
  return Array.isArray(content) ? content.filter(isRecord) : [];
};
/** What was typed or said in an entry; a tool's output is not a message. */
const textOf = (e: Json): string => (isRecord(e.message) && typeof e.message.content === 'string'
  ? e.message.content : blocks(e).map((b) => (b.type === 'text' ? String(b.text ?? '') : '')).join(''));

/** In the message itself, and in the brief of each subagent. */
export const sendMark = (attemptId: string): string => `[saidone-send:${attemptId}]`;
export const runMark = (attemptId: string): string => `[saidone-run:${attemptId}]`;

export interface Launch {
  attemptId: string;
  label: string;
  type: string;
  effort?: string;
  /** Absolute path on the executor of what it is to do. */
  file: string;
}

export function dispatchText(launches: Launch[]): string {
  return [
    `Saidone 的调研步骤（固定格式，不是用户写的）。现在用 Agent 工具开下面的后台子代理${launches.length > 1 ? '，在同一条回复里一起开' : ''}。`,
    'prompt 原样照抄，不要改写。你自己不要读任务、不要做这件事、不要替它写结果。开完只回一句「已派出」，结果回来也不用复述。',
    '提示没有这个类型时，不要换别的类型，也不要自己做：说一句后结束本轮，Saidone 会再派一次。',
    ...launches.map((x, i) => `${i + 1}. subagent_type 写 "${x.type}"，description 写 "${x.label}"${x.effort ? `，effort 写 ${x.effort}` : ''}，run_in_background 写 true，不要写 model。prompt：读 ${x.file} ，按里面的要求做。${runMark(x.attemptId)}`),
    sendMark(launches[0].attemptId),
  ].join('\n');
}

const safe = (x: string) => {
  if (!/^[\w[\]:-]+$/.test(x)) throw new Error(`Invalid id: ${x}`);
  return x;
};

/** The lines of the chat's own record that mention this. */
async function mentions(exec: HostExec, claudeId: string, text: string): Promise<Json[]> {
  const res = await exec(`for f in "$HOME"/.claude/projects/*/${safe(claudeId)}.jsonl; do [ -f "$f" ] && grep -aF -- '${safe(text)}' "$f"; done; true`);
  if (res.exitCode !== 0) throw new Error(res.stderr.trim() || '读不到对话记录');
  return parse(res.stdout);
}

/**
 * Whether the chat took the message in. Sent to a busy chat it never becomes an
 * entry of its own: it is queued, and then folded into the turn.
 */
export function tookIn(entries: Json[], mark: string): boolean {
  return entries.some((e) => {
    if (e.isSidechain) return false;
    if (e.type === 'user') return textOf(e).includes(mark);
    if (e.type === 'queue-operation') return String(e.content ?? '').includes(mark);
    return e.type === 'attachment' && isRecord(e.attachment) && e.attachment.type === 'queued_command' && JSON.stringify(e.attachment).includes(mark);
  });
}

export async function arrived(exec: HostExec, claudeId: string, mark: string): Promise<boolean> {
  return tookIn(await mentions(exec, claudeId, mark), mark);
}

export type Found =
  /** No call with this brief yet. */
  | { state: 'none' }
  | { state: 'running' }
  | { state: 'passed'; result: string }
  | { state: 'failed'; why: string };

/**
 * What came of the subagent that was asked for. Its result is taken from its own
 * record, and only when that record says it is of the type asked for and answers
 * the call the chat made. Words the chat wrote itself count for nothing.
 */
export async function subagentOf(exec: HostExec, claudeId: string, mark: string, type: string): Promise<Found> {
  const calls = (await mentions(exec, claudeId, mark)).flatMap((e) => (e.type === 'assistant' && !e.isSidechain ? blocks(e) : []))
    .filter((b) => b.type === 'tool_use' && (b.name === 'Agent' || b.name === 'Task') && isRecord(b.input) && String(b.input.prompt ?? '').includes(mark))
    .map((b) => ({ id: String(b.id), type: String((b.input as Json).subagent_type ?? '') }));
  if (!calls.length) return { state: 'none' };
  const call = calls.filter((x) => x.type === type).at(-1);
  if (!call) return { state: 'failed', why: `对话开的子代理类型是「${calls.at(-1)!.type || '默认'}」，不是要求的 ${type}，结果不收` };

  const id = safe(call.id);
  const about = await mentions(exec, claudeId, id);
  const refused = about.flatMap(blocks).find((b) => b.type === 'tool_result' && b.tool_use_id === id && b.is_error);
  if (refused) return { state: 'failed', why: `子代理没开成：${(typeof refused.content === 'string' ? refused.content : JSON.stringify(refused.content)).slice(0, 500)}` };
  // The notice that it ended; the chat's record has it as a message, or queued.
  const notice = about.map((e) => (e.type === 'queue-operation' ? String(e.content ?? '') : e.type === 'attachment' && isRecord(e.attachment) ? String(e.attachment.prompt ?? '') : e.type === 'user' ? textOf(e) : ''))
    .find((x) => x.includes('<task-notification>') && x.includes(id));
  const status = /<status>(\w+)<\/status>/.exec(notice ?? '')?.[1];

  const res = await exec(`for d in "$HOME"/.claude/projects/*/${safe(claudeId)}/subagents; do for m in "$d"/agent-*.meta.json; do
[ -f "$m" ] && grep -qaF -- '"${id}"' "$m" || continue
printf '@M '; tr -d '\\n' < "$m"; echo; cat "\${m%.meta.json}.jsonl" 2>/dev/null; echo
done; done; true`);
  if (res.exitCode !== 0) throw new Error(res.stderr.trim() || '读不到子代理记录');
  const meta = parse(res.stdout.split('\n').filter((l) => l.startsWith('@M ')).map((l) => l.slice(3)).join('\n'))[0];
  if (status && status !== 'completed') return { state: 'failed', why: `子代理没有做完（${status}）` };
  if (!meta) return { state: 'running' };
  if (meta.toolUseId !== id || meta.agentType !== type) return { state: 'failed', why: `子代理记录对不上这次调用（类型 ${String(meta.agentType)}），结果不收` };

  const said = parse(res.stdout).filter((e) => e.type === 'assistant');
  const last = said.at(-1);
  const handback = said.flatMap(blocks).reverse().find((b) => b.type === 'tool_use' && b.name === 'SubagentHandback');
  const over = Boolean(handback) || (isRecord(last?.message) && last.message.stop_reason === 'end_turn');
  if (!over || (status !== 'completed' && meta.finished !== true)) return { state: 'running' };
  const result = handback && isRecord(handback.input) ? String(handback.input.message ?? '')
    : said.map(textOf).filter((x) => x.trim()).at(-1) ?? '';
  return result.trim() ? { state: 'passed', result } : { state: 'failed', why: '子代理结束了，却没有交结果' };
}
