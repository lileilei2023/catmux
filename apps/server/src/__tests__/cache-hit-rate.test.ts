import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { cacheHitRates, type AgentCli } from '@relay/shared';
import { RelayDatabase } from '../db/database.js';
import { AgyTranscriptParser } from '../runners/agy-transcript.js';
import { CodexSessionObserver, codexStatusCallbacks } from '../runners/codex-transcript.js';
import { ClaudeTranscriptParser } from '../runners/transcript-parser.js';

let dir: string;
let db: RelayDatabase;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'relay-hit-')); db = new RelayDatabase(join(dir, 'db.sqlite')); });
afterEach(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });

function chat(agentCli: AgentCli = 'claude') {
  const project = db.createProject({ name: 'p', cwd: join(dir, 'p') });
  return { project, session: db.createSession({ project_id: project.id, runner_mode: 'native', title: 't', cwd: project.cwd, agent_cli: agentCli, model: agentCli === 'claude' ? 'claude-opus-5-6' : null }) };
}

it('has no rate before any usage, and only the main chat until a lane works', () => {
  const { session } = chat();
  expect(cacheHitRates(db.getSession(session.id)!)).toBeNull();
  db.applySessionUsage(session.id, { inputTokens: 100, cacheReadTokens: 9_000, cacheCreateTokens: 900, outputTokens: 50 });
  const s = db.getSession(session.id)!;
  expect(s.lane_usage).toBeUndefined();
  expect(cacheHitRates(s)).toEqual({ total: 0.9, main: 0.9, lane: null, last: 0.9 });
});

it('counts lanes into the whole-chat rate the same way as the cost, and keeps the countdown on the main chat', () => {
  const { project, session } = chat();
  db.applySessionUsage(session.id, { inputTokens: 0, cacheReadTokens: 900, cacheCreateTokens: 100, outputTokens: 10, ephemeral1hTokens: 100 }, 1_000);
  const task = db.createTask({ project_id: project.id, title: 'lane', description: '' });
  const lane = db.flow.createRun({ project_id: project.id, session_id: session.id, task_id: task.id, kind: 'subagent', agent: 'claude', title: 'lane' });
  const helper = db.flow.createRun({ project_id: project.id, session_id: session.id, kind: 'subagent', agent: 'claude', title: 'helper' });
  db.recordRunUsage(lane.id, { input_tokens: 0, cache_read_tokens: 500, cache_write_tokens: 500, output_tokens: 5, cost_usd: 1 }, 50_000);
  db.recordRunUsage(helper.id, { input_tokens: 0, cache_read_tokens: 100, cache_write_tokens: 0, output_tokens: 5, cost_usd: 0 }, 60_000);

  const s = db.getSession(session.id)!;
  expect(s.lane_usage).toEqual({ input: 0, cache_read: 500, cache_create: 500 });
  // The same tokens make the cost: main 1000 + lane 1000 + helper 100.
  expect(s.total_cache_read + s.total_cache_create + s.total_input_tokens).toBe(2_100);
  const rates = cacheHitRates(s)!;
  expect(rates.total).toBeCloseTo(1_500 / 2_100);
  expect(rates.main).toBeCloseTo(1_000 / 1_100);
  expect(rates.lane).toBe(0.5);
  expect(rates.last).toBe(0.9);
  // Lanes leave the main chat's cache clock alone.
  expect(s.last_active_at).toBe(1_000);
  expect(db.listSessions().find((x) => x.id === session.id)!.lane_usage).toEqual(s.lane_usage);
});

it('shows chats from before with what is already stored', () => {
  const { session } = chat();
  db.db.prepare('UPDATE sessions SET total_input_tokens = 3, total_cache_read = 997, total_cache_create = 0 WHERE id = ?').run(session.id);
  db.close();
  db = new RelayDatabase(join(dir, 'db.sqlite'));
  expect(cacheHitRates(db.getSession(session.id)!)!.total).toBeCloseTo(0.997);
});

it('migrates a known historical rate without treating the default zero as a measurement', () => {
  const { project, session: known } = chat();
  const unknown = db.createSession({ project_id: project.id, runner_mode: 'native', title: 'unknown', cwd: project.cwd, agent_cli: 'claude', model: known.model });
  db.db.exec('ALTER TABLE sessions DROP COLUMN last_request_cache_hit_rate');
  db.db.prepare('UPDATE sessions SET last_cache_hit_rate = 0.98, total_input_tokens = 20, total_cache_read = 980 WHERE id = ?').run(known.id);
  db.db.prepare('UPDATE sessions SET total_input_tokens = 100 WHERE id = ?').run(unknown.id);
  db.close();
  db = new RelayDatabase(join(dir, 'db.sqlite'));
  expect(cacheHitRates(db.getSession(known.id)!)!.last).toBe(0.98);
  expect(cacheHitRates(db.getSession(unknown.id)!)).toEqual({ total: 0, main: 0, lane: null, last: null });
});

it('keeps the full Claude request rate when a later line only adds output, and distinguishes zero from no prompt', () => {
  const { session } = chat();
  const parser = new ClaudeTranscriptParser({ sessionId: session.id }, {
    onEvent: () => {}, onUsage: (usage) => db.recordSessionUsage(session.id, usage),
  });
  const line = (id: string, input: number, cache: number, output: number) => JSON.stringify({
    type: 'assistant', message: { id, content: 'reply', usage: { input_tokens: input, cache_read_input_tokens: cache, output_tokens: output } },
  });
  parser.parseLine(line('one', 100, 900, 50));
  parser.parseLine(line('one', 300, 900, 50));
  parser.parseLine(line('one', 300, 900, 70));
  expect(cacheHitRates(db.getSession(session.id)!)).toMatchObject({ total: 0.75, last: 0.75 });
  parser.parseLine(line('two', 100, 0, 50));
  expect(cacheHitRates(db.getSession(session.id)!)).toMatchObject({ last: 0 });
  parser.parseLine(line('three', 0, 0, 10));
  expect(cacheHitRates(db.getSession(session.id)!)).toMatchObject({ last: null });
});

it('does not invent Antigravity token data for a real reply with no usage fields', () => {
  const { session } = chat('agy');
  const events: string[] = [];
  const parser = new AgyTranscriptParser({ onEvent: (e) => events.push(e.kind), onUsage: (usage) => db.recordSessionUsage(session.id, usage) });
  parser.parseLine(JSON.stringify({ step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'question' }));
  parser.parseLine(JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'answer' }));
  expect(events).toEqual(['user', 'assistant']);
  expect(cacheHitRates(db.getSession(session.id)!)).toBeNull();
});

const CODEX_ID = 'abcd1234-0000-4000-8000-000000000001';
const codexFile = `/tmp/rollout-2026-12-31T00-00-00-${CODEX_ID}.jsonl`;
const codexLine = (type: string, payload: object) => `${JSON.stringify({ type, payload })}\n`;
const codexUsage = (input_tokens: number, cached_input_tokens: number, cache_write_input_tokens: number, output_tokens: number) =>
  ({ input_tokens, cached_input_tokens, cache_write_input_tokens, output_tokens });
const codexCount = (total_token_usage: object, last_token_usage?: object) =>
  codexLine('event_msg', { type: 'token_count', info: { total_token_usage, last_token_usage } });

function watchCodex(sessionId: string, read: () => string, onEvent = () => {}) {
  db.updateSession(sessionId, { claude_session_id: CODEX_ID });
  return new CodexSessionObserver({
    sessionId, cwd: dir, hostKey: 'test-ssh', knownId: CODEX_ID, catchUp: true, root: () => null,
    io: { locate: async () => `@id ${codexFile}\n`, read: async (_path, offset) => Buffer.from(read()).subarray(offset) },
  }, codexStatusCallbacks({
    onEvent, onUsage: (usage) => db.recordSessionUsage(sessionId, usage),
    onTranscriptOffset: (offset) => db.saveTranscriptOffset(sessionId, offset), transcriptCursor: db.transcriptCursor(sessionId),
    onNeedsYou: async () => ({ decision: 'dismiss' }), onStatus: () => {},
  }, () => true, true));
}

it('backfills Codex cache usage without repeating chat events and avoids counting mirrored snapshots or a replay after reopen', async () => {
  const { session } = chat('codex');
  const first = codexUsage(100, 0, 80, 5);
  const newTotal = codexUsage(300, 150, 100, 13);
  const last = codexUsage(200, 150, 20, 8);
  let transcript = codexLine('turn_context', { model: 'gpt-test' })
    + codexLine('response_item', { type: 'message', role: 'assistant', id: 'already-stored', content: 'old answer' })
    + codexCount(first, first);
  const events: string[] = [];
  db.updateSession(session.id, { claude_session_id: CODEX_ID });
  db.saveTranscriptOffset(session.id, Buffer.byteLength(transcript)); // An installation whose Codex observer did not meter usage.
  const old = watchCodex(session.id, () => transcript, () => events.push('duplicate'));
  try {
    await old.pollNow();
    expect(events).toEqual([]);
    expect(cacheHitRates(db.getSession(session.id)!)).toEqual({ total: 0, main: 0, lane: null, last: 0 });
    transcript += codexLine('token_usage_record', { thread_token_usage: newTotal, usage: last })
      + codexCount(newTotal, last) + codexCount(newTotal, last);
    await old.pollNow();
    expect(cacheHitRates(db.getSession(session.id)!)).toEqual({ total: 0.5, main: 0.5, lane: null, last: 0.75 });
    expect(db.getSession(session.id)).toMatchObject({ total_input_tokens: 50, total_cache_read: 150, total_cache_create: 100, total_output_tokens: 13, total_cost_usd: 0 });
    expect(db.listEvents(session.id).filter((e) => e.kind === 'usage')).toHaveLength(2);
  } finally { old.stop(); }

  db.saveTranscriptOffset(session.id, 0); // The usage transaction can commit before the byte cursor.
  db.close();
  db = new RelayDatabase(join(dir, 'db.sqlite'));
  const again = watchCodex(session.id, () => transcript);
  try {
    transcript += codexCount(newTotal, last);
    await again.pollNow();
    expect(db.listEvents(session.id).filter((e) => e.kind === 'usage')).toHaveLength(2);
    expect(cacheHitRates(db.getSession(session.id)!)).toEqual({ total: 0.5, main: 0.5, lane: null, last: 0.75 });

    // No rates can be inferred from quota-only/incomplete rows, or from an output-only request.
    transcript += codexLine('event_msg', { type: 'token_count', info: null })
      + codexCount({ input_tokens: 500, output_tokens: 16 });
    await again.pollNow();
    expect(db.listEvents(session.id).filter((e) => e.kind === 'usage')).toHaveLength(2);
    transcript += codexCount(codexUsage(300, 150, 100, 15), codexUsage(0, 0, 0, 2));
    await again.pollNow();
    expect(cacheHitRates(db.getSession(session.id)!)).toEqual({ total: 0.5, main: 0.5, lane: null, last: null });
  } finally { again.stop(); }
});

it('stores usage and dedupe checkpoint together, and trusts the saved cursor when the observer is behind', () => {
  const { session } = chat('codex');
  const add = (inputTokens: number, cacheReadTokens: number) => {
    const counts = { inputTokens, cacheReadTokens, cacheCreateTokens: 0, outputTokens: 1 };
    return db.recordSessionUsage(session.id, { ...counts, codexSnapshot: { recordId: CODEX_ID, ...counts } });
  };
  expect(add(10, 10)).not.toBeNull();
  db.db.exec(`CREATE TRIGGER reject_usage BEFORE INSERT ON events WHEN NEW.kind = 'usage' BEGIN SELECT RAISE(ABORT, 'simulated write failure'); END`);
  expect(() => add(20, 40)).toThrow('simulated write failure');
  expect(db.getSession(session.id)).toMatchObject({ total_cache_read: 10, total_input_tokens: 10, total_output_tokens: 1 });
  db.db.exec('DROP TRIGGER reject_usage');
  expect(add(20, 40)).not.toBeNull();
  expect(add(20, 40)).toBeNull();
  expect(db.getSession(session.id)).toMatchObject({ total_cache_read: 40, total_input_tokens: 20, total_output_tokens: 1 });
});
