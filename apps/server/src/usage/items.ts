// What a lane cost: its subagents and agents, plus the chat's own requests
// while the chat itself was building it.

import type { ItemUsage, Run, ToolUseEventPayload, UsageEventPayload } from '@relay/shared';
import type { RelayDatabase } from '../db/database.js';
import { EDIT_TOOL_NAMES } from '../runners/transcript-parser.js';
import { deltaCostUsd } from './meter.js';

/** One piece of spending, with what is known about its first file change. */
interface Part {
  prompt: number;
  read: number;
  output: number;
  requests: number;
  cost: number | null;
  firstEditAt: number | null;
  beforeEdit: number | null;
  endedAt: number | null;
}

const covers = (run: Run, at: number) => run.started_at <= at && at <= (run.ended_at ?? Infinity);

function ofRun(run: Run): Part {
  return {
    prompt: run.input_tokens + run.cache_read_tokens + run.cache_write_tokens, read: run.cache_read_tokens,
    output: run.output_tokens, requests: run.requests, cost: run.cost_usd,
    firstEditAt: run.first_edit_at ?? null, beforeEdit: run.before_edit_cost_usd ?? null, endedAt: run.ended_at,
  };
}

/** False when a subagent that changed files, or another agent, did the building. Helpers that only read do not count. */
function builtByChat(db: RelayDatabase, develop: Run): boolean {
  return !db.flow.listRuns({ taskId: develop.task_id! }).some((r) =>
    (r.kind === 'agent' || (r.kind === 'subagent' && r.first_edit_at != null)) &&
    r.started_at < (develop.ended_at ?? Infinity) && (r.ended_at ?? Infinity) > develop.started_at);
}

/** The chat's requests during one develop run, shared with the other lanes it was building at that moment. */
function ofChat(db: RelayDatabase, develop: Run): Part {
  const part: Part = { prompt: 0, read: 0, output: 0, requests: 0, cost: null, firstEditAt: null, beforeEdit: null, endedAt: develop.ended_at };
  const others = db.flow.listRuns({ sessionId: develop.session_id! }).filter((r) =>
    r.kind === 'block' && r.block === 'develop' && r.task_id && r.task_id !== develop.task_id && builtByChat(db, r));
  const rows = db.db.prepare(`SELECT kind, payload_json, created_at FROM events WHERE session_id = ? AND kind IN ('usage','tool_use')
    AND parent_tool_use_id IS NULL AND created_at >= ? AND created_at <= ? ORDER BY id`)
    .all(develop.session_id!, develop.started_at, develop.ended_at ?? Number.MAX_SAFE_INTEGER) as Array<{ kind: string; payload_json: string; created_at: number }>;
  const seen = new Set<string>();
  let current = { id: '', cost: 0 };
  for (const row of rows) {
    if (row.kind === 'tool_use') {
      const tool = JSON.parse(row.payload_json) as ToolUseEventPayload;
      if (part.firstEditAt === null && EDIT_TOOL_NAMES.has(tool.name)) {
        part.firstEditAt = row.created_at;
        if (part.cost !== null) part.beforeEdit = part.cost - (tool.messageId === current.id ? current.cost : 0);
      }
      continue;
    }
    const { usage } = JSON.parse(row.payload_json) as UsageEventPayload;
    if (!usage || usage.isSubagent) continue;
    const share = 1 / (1 + new Set(others.filter((r) => covers(r, row.created_at)).map((r) => r.task_id)).size);
    part.prompt += (usage.inputTokens + usage.cacheReadTokens + usage.cacheCreateTokens) * share;
    part.read += usage.cacheReadTokens * share;
    part.output += usage.outputTokens * share;
    if (!usage.messageId || !seen.has(usage.messageId)) part.requests += share;
    if (usage.messageId) seen.add(usage.messageId);
    if (current.id !== usage.messageId) current = { id: usage.messageId ?? '', cost: 0 };
    const cost = deltaCostUsd(usage);
    if (cost !== null) {
      part.cost = (part.cost ?? 0) + cost * share;
      current.cost += cost * share;
    }
  }
  return part;
}

export function laneUsage(db: RelayDatabase, taskId: string): ItemUsage {
  const runs = db.flow.listRuns({ taskId });
  const parts = [
    ...runs.filter((r) => r.kind !== 'block').map(ofRun),
    ...runs.filter((r) => r.kind === 'block' && r.block === 'develop' && r.session_id && builtByChat(db, r)).map((r) => ofChat(db, r)),
  ];
  const sum = (key: 'prompt' | 'read' | 'output' | 'requests') => parts.reduce((n, p) => n + p[key], 0);
  const prompt = sum('prompt');
  const requests = sum('requests');
  const tokens = Math.round(prompt + sum('output'));
  const priced = parts.filter((p) => p.cost !== null);
  const cost = priced.reduce((n, p) => n + p.cost!, 0);
  const edits = parts.flatMap((p) => p.firstEditAt ?? []);
  const firstEdit = edits.length ? Math.min(...edits) : null;
  const before = firstEdit === null ? 0 : priced.reduce((n, p) => n +
    (p.firstEditAt !== null ? p.beforeEdit ?? 0 : p.endedAt !== null && p.endedAt <= firstEdit ? p.cost! : 0), 0);
  return {
    cost_usd: priced.length > 0 ? cost : tokens > 0 ? null : 0,
    tokens,
    cache_hit_rate: prompt > 0 ? sum('read') / prompt : null,
    avg_context_tokens: requests > 0 ? Math.round(prompt / requests) : null,
    before_first_edit: firstEdit !== null && cost > 0 ? before / cost : null,
  };
}
