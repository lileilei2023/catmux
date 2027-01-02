// Definitions and their runs live in new tables; what was there before stays as it was.

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BUILTIN_PIPELINES, type DefinitionContent } from '@relay/shared';
import { RelayDatabase } from '../db/database.js';

const NEW_TABLES = ['definitions', 'definition_versions', 'batches', 'attempts', 'outputs', 'receipts', 'my_blocks'];
const train = BUILTIN_PIPELINES[0];
const content: DefinitionContent = { plan: [], lane: train.lane, train: train.train };
let dir: string;
let file: string;
let db: RelayDatabase;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'relay-def-'));
  file = join(dir, 'relay.sqlite');
  db = new RelayDatabase(file);
});
afterEach(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });

/** Every table that is not one of the new ones, as it is written in the file. */
const dump = (d: RelayDatabase) => (d.db.prepare("SELECT name, sql FROM sqlite_master WHERE type IN ('table','index','trigger') ORDER BY name").all() as Array<{ name: string; sql: string | null }>)
  .filter((t) => !NEW_TABLES.includes(t.name) && !t.name.startsWith('sqlite_autoindex_'))
  .map((t) => ({ ...t, rows: d.db.prepare('SELECT 1 FROM sqlite_master WHERE type = ? AND name = ?').get('table', t.name) ? d.db.prepare(`SELECT * FROM "${t.name}" ORDER BY rowid`).all() : null }));

const project = () => db.createProject({ name: 'P', cwd: join(dir, 'repo') });

describe('new tables', () => {
  it('leaves old pipelines and started lanes as they were, byte for byte', () => {
    const p = project();
    const own = db.flow.createPipeline(p.id, { name: '我的', lane: train.lane, train: train.train });
    db.updateProject(p.id, { pipeline_id: own.id });
    const task = db.createTask({ project_id: p.id, title: 't', description: 'd' });
    db.flow.pinPipeline('tasks', task.id, own);
    const before = JSON.stringify(dump(db));
    db.close();
    db = new RelayDatabase(file);
    expect(JSON.stringify(dump(db))).toBe(before);
    const made = () => db.db.prepare(`SELECT name FROM sqlite_master WHERE name IN (${NEW_TABLES.map(() => '?').join()})`).all(...NEW_TABLES);
    expect(made()).toEqual([]);

    const def = db.flow.definitions.create(p.id, '新的', '', content);
    expect(made()).toHaveLength(NEW_TABLES.length);
    db.flow.definitions.choose(db.getProject(p.id)!, def.id);
    db.flow.definitions.update(def.id, '新的', '', { ...content, train: [] });
    expect(db.getProject(p.id)!.pipeline_id).toBe(own.id);
    expect(db.flow.getPipeline(own.id)).toEqual(own);
    expect(db.flow.pinnedPipeline('tasks', task.id)).toEqual({ id: own.id, name: own.name, lane: own.lane, train: own.train });
  });

  it('keeps a choice only until another pipeline is chosen', () => {
    const p = project();
    const def = db.flow.definitions.create(p.id, '新的', '', content);
    db.flow.definitions.choose(p, def.id);
    expect(db.flow.definitions.chosen(db.getProject(p.id)!)?.id).toBe(def.id);
    db.updateProject(p.id, { pipeline_id: 'builtin:direct_pr' });
    expect(db.flow.definitions.chosen(db.getProject(p.id)!)).toBeNull();
  });

  it('keeps one row for a try, its result and its handoff, however often they are written', () => {
    const p = project();
    const store = db.flow.definitions;
    const batch = store.createBatch(p.id, null, store.create(p.id, '新的', '', content));
    const first = store.addAttempt({ batch_id: batch.id, step_id: 's', attempt: 1, agent: 'claude' });
    const again = store.addAttempt({ batch_id: batch.id, step_id: 's', attempt: 1, agent: 'codex' });
    expect([first.created, again.created]).toEqual([true, false]);
    expect(again.attempt).toEqual(first.attempt);
    expect(store.addAttempt({ batch_id: batch.id, step_id: 's', attempt: 2 }).created).toBe(true);
    expect(store.listAttempts(batch.id)).toHaveLength(2);
    for (const write of [() => store.addReceipt(first.attempt.id, 'sent', 'ses'), () => store.addOutput(first.attempt.id, 'report', '结果')]) {
      expect([write().created, write().created]).toEqual([true, false]);
    }
    expect(db.db.prepare('SELECT (SELECT COUNT(*) FROM receipts) AS r, (SELECT COUNT(*) FROM outputs) AS o').get()).toEqual({ r: 1, o: 1 });
  });

  it('keeps what a batch started with, and goes with its project', () => {
    const p = project();
    const store = db.flow.definitions;
    const def = store.create(p.id, '新的', '', content);
    const batch = store.createBatch(p.id, null, def);
    const att = store.addAttempt({ batch_id: batch.id, step_id: 's', attempt: 1 }).attempt;
    store.addOutput(att.id, 'report', 'x');
    const next = store.update(def.id, '新的', '', { ...content, train: [] })!;
    expect(next.version).toBe(2);
    expect(store.getBatch(batch.id)!.content).toEqual(content);
    expect(store.versionContent(def.id, 1)).toEqual(content);
    db.deleteProjectCascade(p.id);
    for (const table of NEW_TABLES) expect(db.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()).toEqual({ n: 0 });
  });
});
