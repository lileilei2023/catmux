import { randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { ChatTab } from '@relay/shared';

export interface TabRow extends Pick<ChatTab, 'id' | 'session_id' | 'kind' | 'title' | 'url' | 'path' | 'created_at'> {
  /** Given by the user; shown instead of the title, which goes on following what is in the tab. */
  name: string | null;
  /** Kept here because the chat may be gone when the tab still has to be cleaned up. */
  remote_host_id: string | null;
  cwd: string;
  /** Closed by the user; the executor has not been told yet. */
  closing: 0 | 1;
}

/** Tabs outlive a reload and a restart of Relay. */
export class TabStore {
  constructor(private readonly db: DatabaseSync) {
    this.db.exec(`CREATE TABLE IF NOT EXISTS chat_tabs (
      id TEXT PRIMARY KEY, session_id TEXT NOT NULL, kind TEXT NOT NULL, title TEXT NOT NULL, url TEXT,
      remote_host_id TEXT, cwd TEXT NOT NULL, closing INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL)`);
    // Nullable, so that an earlier Saidone can still write to the table.
    const has = new Set(this.db.prepare('PRAGMA table_info(chat_tabs)').all().map((column) => column.name));
    for (const column of ['path', 'name']) if (!has.has(column)) this.db.exec(`ALTER TABLE chat_tabs ADD COLUMN ${column} TEXT`);
  }

  list(sessionId?: string): TabRow[] {
    const rows = this.db.prepare(`SELECT * FROM chat_tabs ${sessionId === undefined ? '' : 'WHERE session_id = ?'} ORDER BY created_at, rowid`)
      .all(...(sessionId === undefined ? [] : [sessionId]));
    return rows.map((row) => ({ ...row }) as unknown as TabRow);
  }

  get(id: string): TabRow | null {
    const row = this.db.prepare('SELECT * FROM chat_tabs WHERE id = ?').get(id);
    return row ? { ...row } as unknown as TabRow : null;
  }

  create(input: Pick<TabRow, 'session_id' | 'kind' | 'title' | 'remote_host_id' | 'cwd'> & { path?: string }): TabRow {
    const id = `tab_${randomBytes(8).toString('hex')}`;
    this.db.prepare('INSERT INTO chat_tabs (id, session_id, kind, title, path, remote_host_id, cwd, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, input.session_id, input.kind, input.title, input.path ?? null, input.remote_host_id, input.cwd, Date.now());
    return this.get(id)!;
  }

  setUrl(id: string, url: string, title: string): void {
    this.db.prepare('UPDATE chat_tabs SET url = ?, title = ? WHERE id = ?').run(url, title, id);
  }

  setName(id: string, name: string | null): void {
    this.db.prepare('UPDATE chat_tabs SET name = ? WHERE id = ?').run(name, id);
  }

  setClosing(id: string): void {
    this.db.prepare('UPDATE chat_tabs SET closing = 1 WHERE id = ?').run(id);
  }

  remove(id: string): void {
    this.db.prepare('DELETE FROM chat_tabs WHERE id = ?').run(id);
  }
}
