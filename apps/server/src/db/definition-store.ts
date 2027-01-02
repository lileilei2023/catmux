// Batches (the steps before requirements are split) and what they leave behind,
// and the user's own blocks. The pipelines themselves are in FlowStore.

import { randomUUID } from 'node:crypto';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import type {
  Attempt, Batch, MyBlock, Pipeline, Receipt, RunStatus, SaveResult, StepOutput,
} from '@relay/shared';
import type { FlowStore } from './flow-store.js';

type Row = Record<string, unknown>;

/**
 * Made when the first batch or block is looked for, not at start: a database
 * where none of this is used stays exactly as the builds before it left it.
 */
const TABLES = `
-- What running the steps before the split leaves behind. New tables
-- only: a build that does not know them never reads them.
-- One go at a pipeline's plan; it keeps the content it started with.
CREATE TABLE IF NOT EXISTS batches (
  id                  TEXT PRIMARY KEY,
  project_id          TEXT NOT NULL,
  session_id          TEXT,
  definition_id       TEXT NOT NULL,
  definition_version  INTEGER NOT NULL,
  content_json        TEXT NOT NULL,
  status              TEXT NOT NULL,
  created_at          INTEGER NOT NULL,
  updated_at          INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS attempts (
  id                  TEXT PRIMARY KEY,
  batch_id            TEXT NOT NULL,
  step_id             TEXT NOT NULL,
  attempt             INTEGER NOT NULL,
  agent               TEXT,
  status              TEXT NOT NULL,
  started_at          INTEGER NOT NULL,
  ended_at            INTEGER,
  UNIQUE(batch_id, step_id, attempt)
);
CREATE TABLE IF NOT EXISTS outputs (
  id                  TEXT PRIMARY KEY,
  attempt_id          TEXT NOT NULL,
  kind                TEXT NOT NULL,
  content             TEXT NOT NULL,
  created_at          INTEGER NOT NULL,
  UNIQUE(attempt_id, kind)
);
-- A handoff that was seen to arrive. One per attempt and kind.
CREATE TABLE IF NOT EXISTS receipts (
  id                  TEXT PRIMARY KEY,
  attempt_id          TEXT NOT NULL,
  handoff             TEXT NOT NULL,
  session_id          TEXT,
  detail              TEXT,
  created_at          INTEGER NOT NULL,
  UNIQUE(attempt_id, handoff)
);
CREATE TABLE IF NOT EXISTS my_blocks (
  id                  TEXT PRIMARY KEY,
  project_id          TEXT,
  name                TEXT NOT NULL,
  block_json          TEXT NOT NULL,
  created_at          INTEGER NOT NULL,
  updated_at          INTEGER NOT NULL
);
`;

const newId = (prefix: string) => `${prefix}_${randomUUID().slice(0, 8)}`;

export class DefinitionStore {
  /** Told about every change to a batch, so that open pages can read it again. */
  changed: ((batchId: string) => void) | null = null;

  constructor(private readonly db: DatabaseSync, private readonly flow: FlowStore) {}

  private prepare(sql: string) {
    this.db.exec(TABLES);
    return this.db.prepare(sql);
  }

  private rows<T>(sql: string, args: SQLInputValue[] = []): T[] {
    return (this.prepare(sql).all(...args) as Row[]).map((r) => ({ ...r }) as T);
  }

  private run(sql: string, ...args: SQLInputValue[]): void {
    this.prepare(sql).run(...args);
  }

  // ---- The user's own blocks ----

  /** By name within one owner: the same name again changes that one. `id` says which one is meant. */
  private byName<T extends { id: string; name: string }>(owned: T[], name: string, id: string | undefined, update: (old: T) => T, create: () => T): SaveResult<T> {
    const found = owned.filter((x) => (id ? x.id === id : x.name === name));
    if (id && !found.length) return { status: 'gone' };
    if (found.length > 1) return { status: 'choose', choices: found };
    return found.length ? { status: 'updated', saved: update(found[0]) } : { status: 'created', saved: create() };
  }

  private readBlocks(where: string, args: SQLInputValue[]): MyBlock[] {
    return this.rows<Row>(`SELECT * FROM my_blocks ${where} ORDER BY created_at, rowid`, args)
      .map(({ block_json, ...rest }) => ({ ...rest, block: JSON.parse(String(block_json)) }) as unknown as MyBlock);
  }

  /** A project's own ones and those of every project. */
  listBlocks(projectId?: string): MyBlock[] {
    return projectId ? this.readBlocks('WHERE project_id = ? OR project_id IS NULL', [projectId]) : this.readBlocks('', []);
  }

  saveBlock(projectId: string | null, name: string, block: MyBlock['block'], id?: string): SaveResult<MyBlock> {
    const json = JSON.stringify(block);
    const one = (blockId: string) => this.readBlocks('WHERE id = ?', [blockId])[0];
    return this.flow.atomic(() => this.byName(this.readBlocks('WHERE project_id IS ?', [projectId]), name.trim(), id,
      (old) => {
        this.run('UPDATE my_blocks SET name = ?, block_json = ?, updated_at = ? WHERE id = ?', name.trim(), json, Date.now(), old.id);
        return one(old.id);
      },
      () => {
        const made = newId('blk'); const now = Date.now();
        this.run('INSERT INTO my_blocks VALUES (?, ?, ?, ?, ?, ?)', made, projectId, name.trim(), json, now, now);
        return one(made);
      }));
  }

  deleteBlock(id: string): boolean {
    return Number(this.prepare('DELETE FROM my_blocks WHERE id = ?').run(id).changes) > 0;
  }

  // ---- Batches, attempts, outputs, receipts ----

  createBatch(projectId: string, sessionId: string | null, pipeline: Pick<Pipeline, 'id' | 'updated_at' | 'plan' | 'lane' | 'train'>): Batch {
    const id = newId('bat'); const now = Date.now();
    const content = { plan: pipeline.plan, lane: pipeline.lane, train: pipeline.train };
    this.run('INSERT INTO batches VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', id, projectId, sessionId, pipeline.id, pipeline.updated_at, JSON.stringify(content), 'running', now, now);
    this.changed?.(id);
    return this.getBatch(id)!;
  }

  getBatch(id: string): Batch | null {
    const row = this.rows<Row>('SELECT * FROM batches WHERE id = ?', [id])[0];
    if (!row) return null;
    const { content_json, ...rest } = row;
    return { ...rest, content: JSON.parse(String(content_json)) } as unknown as Batch;
  }

  /** Newest last. Asking must not make the tables in a database where none of this is used. */
  listBatches(match: { projectId?: string; sessionId?: string; open?: boolean } = {}): Batch[] {
    if (!this.used()) return [];
    const where = ['1 = 1']; const args: SQLInputValue[] = [];
    if (match.projectId) { where.push('project_id = ?'); args.push(match.projectId); }
    if (match.sessionId) { where.push('session_id = ?'); args.push(match.sessionId); }
    if (match.open) where.push("status IN ('running', 'waiting')");
    return this.rows<{ id: string }>(`SELECT id FROM batches WHERE ${where.join(' AND ')} ORDER BY created_at, rowid`, args).map((x) => this.getBatch(x.id)!);
  }

  setBatch(id: string, status: Batch['status']): void {
    this.run('UPDATE batches SET status = ?, updated_at = ? WHERE id = ?', status, Date.now(), id);
    this.changed?.(id);
  }

  /** On its way: sent to a chat, or a job that was started. */
  beginAttempt(id: string): void {
    this.run("UPDATE attempts SET status = 'running', started_at = ?, ended_at = NULL WHERE id = ?", Date.now(), id);
    this.touched(id);
  }

  private touched(attemptId: string): void {
    const row = this.rows<{ batch_id: string }>('SELECT batch_id FROM attempts WHERE id = ?', [attemptId])[0];
    if (row) this.changed?.(row.batch_id);
  }

  listOutputs(attemptId: string): StepOutput[] {
    return this.rows('SELECT * FROM outputs WHERE attempt_id = ? ORDER BY created_at, rowid', [attemptId]);
  }

  listReceipts(attemptId: string): Receipt[] {
    return this.rows('SELECT * FROM receipts WHERE attempt_id = ? ORDER BY created_at, rowid', [attemptId]);
  }

  private used(): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'batches' OR name = 'my_blocks'").get());
  }

  /** Writing the same try twice keeps the first; `created` says which it was. */
  addAttempt(a: Pick<Attempt, 'batch_id' | 'step_id' | 'attempt'> & Partial<Pick<Attempt, 'agent' | 'status'>>): { attempt: Attempt; created: boolean } {
    const added = this.prepare(`INSERT INTO attempts VALUES (?, ?, ?, ?, ?, ?, ?, NULL)
      ON CONFLICT(batch_id, step_id, attempt) DO NOTHING`).run(newId('att'), a.batch_id, a.step_id, a.attempt, a.agent ?? null, a.status ?? 'running', Date.now());
    const attempt = this.rows<Attempt>('SELECT * FROM attempts WHERE batch_id = ? AND step_id = ? AND attempt = ?', [a.batch_id, a.step_id, a.attempt])[0];
    if (Number(added.changes) > 0) this.changed?.(a.batch_id);
    return { attempt, created: Number(added.changes) > 0 };
  }

  listAttempts(batchId: string): Attempt[] {
    return this.rows('SELECT * FROM attempts WHERE batch_id = ? ORDER BY started_at, rowid', [batchId]);
  }

  endAttempt(id: string, status: RunStatus): void {
    this.run('UPDATE attempts SET status = ?, ended_at = ? WHERE id = ?', status, Date.now(), id);
    this.touched(id);
  }

  addOutput(attemptId: string, kind: string, content: string): { output: StepOutput; created: boolean } {
    const added = this.prepare('INSERT INTO outputs VALUES (?, ?, ?, ?, ?) ON CONFLICT(attempt_id, kind) DO NOTHING')
      .run(newId('out'), attemptId, kind, content, Date.now());
    const output = this.rows<StepOutput>('SELECT * FROM outputs WHERE attempt_id = ? AND kind = ?', [attemptId, kind])[0];
    return { output, created: Number(added.changes) > 0 };
  }

  addReceipt(attemptId: string, handoff: string, sessionId: string | null = null, detail: string | null = null): { receipt: Receipt; created: boolean } {
    const added = this.prepare('INSERT INTO receipts VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(attempt_id, handoff) DO NOTHING')
      .run(newId('rcp'), attemptId, handoff, sessionId, detail, Date.now());
    const receipt = this.rows<Receipt>('SELECT * FROM receipts WHERE attempt_id = ? AND handoff = ?', [attemptId, handoff])[0];
    return { receipt, created: Number(added.changes) > 0 };
  }

  deleteProject(projectId: string): void {
    // What was adopted into pipelines, kept in the old tables.
    if (this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'definitions'").get()) {
      this.db.prepare('DELETE FROM definition_versions WHERE definition_id IN (SELECT id FROM definitions WHERE project_id = ?)').run(projectId);
      this.db.prepare('DELETE FROM definitions WHERE project_id = ?').run(projectId);
    }
    // Nothing to remove, and no reason to make the tables for it.
    if (!this.used()) return;
    const batches = 'SELECT id FROM batches WHERE project_id = ?';
    const attempts = `SELECT id FROM attempts WHERE batch_id IN (${batches})`;
    this.run(`DELETE FROM receipts WHERE attempt_id IN (${attempts})`, projectId);
    this.run(`DELETE FROM outputs WHERE attempt_id IN (${attempts})`, projectId);
    this.run(`DELETE FROM attempts WHERE batch_id IN (${batches})`, projectId);
    for (const table of ['batches', 'my_blocks']) this.run(`DELETE FROM ${table} WHERE project_id = ?`, projectId);
  }
}
