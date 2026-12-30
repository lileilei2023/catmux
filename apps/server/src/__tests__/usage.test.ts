import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { UsageDelta } from '@relay/shared';
import { RelayDatabase } from '../db/database.js';
import { ClaudeTranscriptParser } from '../runners/transcript-parser.js';
import { laneUsage } from '../usage/items.js';

let dir: string;
let db: RelayDatabase;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'relay-usage-')); db = new RelayDatabase(join(dir, 'db.sqlite')); });
afterEach(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });

function chat(model: string | null = 'claude-opus-5-6') {
  const project = db.createProject({ name: 'p', cwd: join(dir, `p${Math.random()}`) });
  return { project, session: db.createSession({ project_id: project.id, runner_mode: 'native', title: 't', cwd: project.cwd, model }) };
}

const NOW = Date.now();
const line = (id: string, usage: object, extra: object = {}, content: object[] = [{ type: 'text', text: 'x' }], model = 'claude-opus-5-6') =>
  JSON.stringify({ type: 'assistant', timestamp: new Date(NOW).toISOString(), ...extra, message: { id, model, role: 'assistant', content, usage } });
const usage = (input: number, read: number, w5: number, w1h: number, output: number) => ({
  input_tokens: input, cache_read_input_tokens: read, cache_creation_input_tokens: w5 + w1h, output_tokens: output,
  cache_creation: { ephemeral_5m_input_tokens: w5, ephemeral_1h_input_tokens: w1h },
});

/** What the server does with a delta. */
function feed(sessionId: string, lines: string[]) {
  const seen: UsageDelta[] = [];
  const parser = new ClaudeTranscriptParser({ sessionId }, {
    transcriptCursor: db.transcriptCursor(sessionId), onEvent: () => {},
    onUsage: (u) => {
      seen.push(u);
      db.applySessionUsage(sessionId, u);
      db.appendEvent({ session_id: sessionId, kind: 'usage', payload: { usage: u }, created_at: u.at });
    },
  });
  lines.forEach((l) => parser.parseLine(l));
  return seen;
}

it('counts a request once, with its last numbers, at the price of its model', () => {
  const { session, project } = chat();
  feed(session.id, [
    line('m1', usage(10, 1000, 0, 2000, 5)),
    line('m1', usage(10, 1000, 0, 2000, 5)),
    line('m1', usage(8, 1000, 0, 2000, 300)), // Final figures; one of them went down.
    line('m2', usage(100, 0, 400, 0, 50), {}, undefined, 'claude-haiku-5-5'),
  ]);
  const s = db.getSession(session.id)!;
  expect([s.total_input_tokens, s.total_cache_read, s.total_cache_create, s.total_output_tokens]).toEqual([108, 1000, 2400, 350]);
  // Opus 5.6: 4 / 20 / read 0.2 / 1h write 8. Haiku 5.5 below 100k: 0.1 / 0.5 / 5m write 0.125.
  const byHand = (8 * 4 + 300 * 20 + 1000 * 0.2 + 2000 * 8 + 100 * 0.1 + 50 * 0.5 + 400 * 0.125) / 1e6;
  expect(s.total_cost_usd).toBeCloseTo(byHand, 12);
  expect(db.getInsightsToday(project.id).estimatedCostUsd).toBeCloseTo(byHand, 6);
});

it('takes the context size from the main chat only', () => {
  const { session, project } = chat();
  feed(session.id, [line('m1', usage(10, 1000, 0, 2000, 5)), line('s1', usage(1, 90_000, 0, 0, 5), { isSidechain: true })]);
  const s = db.getSession(session.id)!;
  expect(s.context_tokens).toBe(3010);
  expect(s.cache_ttl_sec).toBe(3600);
  expect(db.getInsightsToday(project.id).breakdown).toMatchObject({ mainSessionTokens: 3015, subagentTokens: 90_006 });
});

it('does not charge the same request again when a restart falls between its lines', () => {
  const { session } = chat();
  feed(session.id, [line('m1', usage(10, 1000, 0, 2000, 5))]);
  db.saveTranscriptOffset(session.id, 500);
  const again = feed(session.id, [line('m1', usage(10, 1000, 0, 2000, 9)), line('m1', usage(10, 1000, 0, 2000, 9))]);
  expect(again).toHaveLength(1);
  const s = db.getSession(session.id)!;
  expect([s.total_cache_create, s.total_output_tokens]).toEqual([2000, 9]);
  expect(s.total_cost_usd).toBeCloseTo((10 * 4 + 1000 * 0.2 + 2000 * 8 + 9 * 20) / 1e6, 12);
});

it('shows only tokens for a model without a price', () => {
  const { session } = chat();
  const [delta] = feed(session.id, [line('m1', usage(10, 0, 0, 0, 5), {}, undefined, 'mystery-1')]);
  expect(delta.costUsd).toBeNull();
  expect(db.getSession(session.id)).toMatchObject({ total_cost_usd: 0, total_input_tokens: 10 });
});

it('corrects old usage once, and leaves what it cannot price', () => {
  const priced = chat(); const alias = chat('opus[1m]'); const unknown = chat(null);
  const old = { inputTokens: 1000, cacheReadTokens: 1_000_000, cacheCreateTokens: 10_000, outputTokens: 1000, ephemeral1hTokens: 10_000 };
  const legacy = (1000 * 3 + 1_000_000 * 0.3 + 10_000 * 6 + 1000 * 15) / 1e6;
  for (const { session } of [priced, alias, unknown]) {
    db.appendEvent({ session_id: session.id, kind: 'usage', payload: { usage: old } });
    db.db.prepare('UPDATE sessions SET total_cost_usd = ?, usage_priced = 0 WHERE id = ?').run(legacy, session.id);
  }
  const right = (1000 * 4 + 1_000_000 * 0.2 + 10_000 * 8 + 1000 * 20) / 1e6;
  for (let start = 0; start < 2; start += 1) {
    db.close();
    db = new RelayDatabase(join(dir, 'db.sqlite'));
    expect(db.getSession(priced.session.id)!.total_cost_usd).toBeCloseTo(right, 10);
    expect(db.getSession(alias.session.id)!.total_cost_usd).toBeCloseTo(right, 10);
    expect(db.getSession(unknown.session.id)!.total_cost_usd).toBeCloseTo(legacy, 10);
  }
});

it('splits the chat between the lanes it builds, and adds the subagents of each', () => {
  const { session, project } = chat();
  const lane = (title: string) => db.createTask({ project_id: project.id, title, description: '' });
  const [a, b, c] = [lane('a'), lane('b'), lane('c')];
  const develop = (taskId: string, from: number, to: number) => db.flow.createRun({
    project_id: project.id, session_id: session.id, task_id: taskId, kind: 'block', block: 'develop', title: '开发', started_at: from, ended_at: to,
  });
  develop(a.id, 100, 200); develop(b.id, 150, 300); develop(c.id, 100, 300);
  const helper = (taskId: string, edited: number | null, cost: number) => db.flow.createRun({
    project_id: project.id, session_id: session.id, task_id: taskId, kind: 'subagent', title: 's', status: 'passed', started_at: 110, ended_at: 115,
    input_tokens: 100, requests: 1, cost_usd: cost, first_edit_at: edited, before_edit_cost_usd: edited ? cost / 4 : null,
  });
  helper(a.id, null, 1);  // Only looked around: the chat still built lane a.
  helper(c.id, 114, 2);   // Built lane c.
  const spend = (at: number, messageId: string, costUsd: number) => db.appendEvent({
    session_id: session.id, kind: 'usage', created_at: at,
    payload: { usage: { inputTokens: 0, cacheReadTokens: 900, cacheCreateTokens: 100, outputTokens: 0, costUsd, messageId } },
  });
  const edit = (at: number, messageId: string) => db.appendEvent({
    session_id: session.id, kind: 'tool_use', created_at: at, payload: { toolUseId: messageId, name: 'Edit', input: {}, messageId },
  });
  spend(50, 'm0', 100);                       // Before any lane.
  spend(120, 'm1', 3);                        // Only a.
  spend(160, 'm2', 4); edit(161, 'm2');       // a and b.
  spend(250, 'm3', 5);                        // Only b.
  const [ua, ub, uc] = [a, b, c].map((t) => laneUsage(db, t.id));
  expect(ua.cost_usd).toBeCloseTo(1 + 3 + 2);
  expect(ub.cost_usd).toBeCloseTo(2 + 5);
  expect(uc.cost_usd).toBeCloseTo(2);
  expect(ua.before_first_edit).toBeCloseTo((1 + 3) / 6);
  expect(uc.before_first_edit).toBeCloseTo(0.25);
  expect(ua.tokens).toBe(100 + 1000 + 500);
  expect(ub.cache_hit_rate).toBeCloseTo(0.9);
  expect(ub.avg_context_tokens).toBe(1000);
  expect(laneUsage(db, lane('d').id)).toEqual({ cost_usd: 0, tokens: 0, cache_hit_rate: null, avg_context_tokens: null, before_first_edit: null });
});
