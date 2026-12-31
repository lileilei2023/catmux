import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { cacheHitRates } from '@relay/shared';
import { RelayDatabase } from '../db/database.js';

let dir: string;
let db: RelayDatabase;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'relay-hit-')); db = new RelayDatabase(join(dir, 'db.sqlite')); });
afterEach(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });

function chat() {
  const project = db.createProject({ name: 'p', cwd: join(dir, 'p') });
  return { project, session: db.createSession({ project_id: project.id, runner_mode: 'native', title: 't', cwd: project.cwd, model: 'claude-opus-5-6' }) };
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
