// A subagent type that the chat does not know yet: the subagent never started,
// so Saidone asks for the same call once more by itself. Once for each dispatch;
// a second refusal stops the lane and says why. Never another type or model.
// Batch steps do the same for themselves (batch.ts).

import type { SessionEvent, Task } from '@relay/shared';
import { TYPE_NOT_FOUND } from './lane-agents.js';
import type { FlowEngine } from './engine.js';

type Json = Record<string, unknown>;

const againText = (type: string, input: Json): string => [
  `Saidone：刚才开子代理时提示没有类型「${type}」，子代理没有开起来。现在类型应该认得了。请用 Agent 工具照下面的参数再开一次，不要换类型或型号，不要自己做：`,
  `subagent_type "${type}"，description "${String(input.description ?? '')}"${input.effort ? `，effort ${String(input.effort)}` : ''}，run_in_background true，不要写 model。prompt 原样照抄下面 <prompt> 里的内容：`,
  '<prompt>', String(input.prompt ?? ''), '</prompt>',
].join('\n');

/** The lanes a call was for: the worktree its brief names, else its description, else the only one there is. */
function lanesOf(lanes: Task[], input: Json): Task[] {
  const prompt = String(input.prompt ?? '');
  const named = lanes.filter((t) => t.worktree_path && new RegExp(`${t.worktree_path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-])`).test(prompt));
  if (named.length) return named;
  const called = lanes.filter((t) => new RegExp(`^lane ${t.lane_key}(?![\\w-])`, 'i').test(String(input.description ?? '')));
  if (called.length) return called;
  return lanes.length === 1 ? lanes : [];
}

export function typeRefused(e: FlowEngine, sessionId: string, event: SessionEvent): void {
  if (event.kind !== 'tool_result' || !event.payload.isError) return;
  const content = typeof event.payload.content === 'string' ? event.payload.content : JSON.stringify(event.payload.content);
  const type = TYPE_NOT_FOUND.exec(content)?.[1];
  const call = String(event.payload.toolUseId ?? '');
  if (!type || !call) return;
  const row = e.db.db.prepare(`SELECT payload_json FROM events WHERE session_id = ? AND kind = 'tool_use'
    AND json_extract(payload_json, '$.toolUseId') = ? ORDER BY id DESC LIMIT 1`).get(sessionId, call) as { payload_json: string } | undefined;
  const input = row ? (JSON.parse(row.payload_json) as { input?: Json }).input : undefined;
  if (!input || String(input.prompt ?? '').includes('[saidone-run:')) return;
  for (const task of lanesOf(e.developing(sessionId), input)) {
    const seen = task.context?.typeRetry;
    if (seen?.calls.includes(call)) continue;
    const box = e.store.outbox(task.id);
    // Asked again and not sent yet: the chat tried once more on its own in the same turn.
    const pending = box?.kind === 'text' && box.raw;
    if (seen?.type === type && !pending) {
      e.stopLane(task, `子代理类型「${type}」重派了一次还是开不了：${content.slice(0, 300)}`);
      continue;
    }
    const context = task.context ?? { remoteHostId: null, cwd: task.worktree_path ?? '', agent: 'claude' as const };
    e.store.atomic(() => {
      e.setTask(task.id, { context: { ...context, typeRetry: { type, calls: [...seen?.calls ?? [], call] } } });
      if (!pending) e.store.setOutbox(task.id, { kind: 'text', text: againText(type, input), raw: true });
    });
  }
  // Sent when the chat's turn is over; at once if it already is.
  void e.flush(sessionId);
}
