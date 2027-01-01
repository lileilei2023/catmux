// The data goes along with Saidone. What was "this machine" and what was a device
// reached over SSH trade places in it; everything else stays as it is.

import fs from 'node:fs';
import { createRequire } from 'node:module';
import type { DatabaseSync as Database } from 'node:sqlite';
import { ORIGIN_HOST_ID, type RemoteHost } from '@relay/shared';

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');

/** Columns that name a device; NULL is the machine Saidone runs on. */
const COLUMNS = [['sessions', 'remote_host_id'], ['projects', 'remote_host_id'], ['chat_tabs', 'remote_host_id']] as const;
/** The same inside JSON, under `remoteHostId`. */
const INSIDE = [['tasks', 'context_json'], ['artifacts', 'meta_json']] as const;

export interface Swap {
  /** The device that becomes "this machine". */
  becomesLocal: string;
  /** What "this machine" is called from then on. */
  localBecomes: RemoteHost;
}

function rename(db: Database, { becomesLocal, localBecomes }: Swap): void {
  const away = localBecomes.id;
  const there = new Set((db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((t) => t.name));
  for (const [table, column] of COLUMNS) {
    // The tabs come with the first start, not with the schema.
    if (!there.has(table)) continue;
    db.prepare(`UPDATE ${table} SET ${column} = CASE WHEN ${column} IS NULL THEN ? WHEN ${column} = ? THEN NULL ELSE ${column} END`).run(away, becomesLocal);
  }
  for (const [table, column] of INSIDE) {
    db.prepare(`UPDATE ${table} SET ${column} = json_set(${column}, '$.remoteHostId',
        CASE WHEN json_extract(${column}, '$.remoteHostId') IS NULL THEN ?
             WHEN json_extract(${column}, '$.remoteHostId') = ? THEN NULL ELSE json_extract(${column}, '$.remoteHostId') END)
      WHERE json_valid(${column}) AND json_type(${column}, '$.remoteHostId') IS NOT NULL`).run(away, becomesLocal);
  }
  // Limits are kept per machine, with '' for this one.
  db.prepare(`UPDATE agent_limits SET host_id = CASE host_id WHEN '' THEN ? WHEN ? THEN '' ELSE host_id END`).run(away, becomesLocal);
  db.prepare('DELETE FROM remote_hosts WHERE id IN (?, ?)').run(becomesLocal, away);
  const row = localBecomes as unknown as Record<string, string | number | null>;
  const known = (db.prepare('SELECT name FROM pragma_table_info(?)').all('remote_hosts') as Array<{ name: string }>).map((c) => c.name).filter((c) => row[c] !== undefined);
  db.prepare(`INSERT INTO remote_hosts (${known.join(', ')}) VALUES (${known.map(() => '?').join(', ')})`).run(...known.map((c) => row[c]));
}

export function backup(from: string, to: string): void {
  fs.rmSync(to, { force: true });
  const db = new DatabaseSync(from);
  try { db.prepare('VACUUM INTO ?').run(to); } finally { db.close(); }
  fs.chmodSync(to, 0o600);
}

/** A clean copy of a database nobody has open, with the machines renamed. */
export function copySwapped(from: string, to: string, swap: Swap): void {
  for (const end of ['', '-wal', '-shm', '-journal']) fs.rmSync(to + end, { force: true });
  backup(from, to);
  const db = new DatabaseSync(to);
  try {
    db.exec('PRAGMA foreign_keys = OFF; PRAGMA journal_mode = DELETE; BEGIN IMMEDIATE');
    rename(db, swap);
    db.exec('COMMIT');
    const [check] = db.prepare('PRAGMA integrity_check').all() as Array<{ integrity_check: string }>;
    if (check?.integrity_check !== 'ok') throw new Error('数据副本没有通过完整性检查');
  } finally { db.close(); }
  if (JSON.stringify(countRows(from)) !== JSON.stringify(countRows(to))) throw new Error('数据副本和原来的条数不一致');
}

/** Everything but the list of devices, which the swap changes. */
export function countRows(file: string): Record<string, number> {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name <> 'remote_hosts' ORDER BY name").all() as Array<{ name: string }>);
    return Object.fromEntries(tables.map(({ name }) => [name, Number((db.prepare(`SELECT count(*) AS n FROM "${name}"`).get() as { n: number }).n)]));
  } finally { db.close(); }
}

export function originHost(name: string, username: string): RemoteHost {
  const now = Date.now();
  return {
    id: ORIGIN_HOST_ID, name, host: 'saidone-origin.invalid', port: 22, username: username || 'user', identity_file: null, proxy_jump: null, default_cwd: null,
    claude_bin: 'claude', codex_bin: 'codex', agy_bin: 'agy', default_agent: 'claude', lease_generation: 1,
    status: 'offline', last_seen_at: null, last_error: null, created_at: now, updated_at: now,
  };
}
