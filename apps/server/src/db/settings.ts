import type { DatabaseSync } from 'node:sqlite';
import type { RelaySettings } from '@relay/shared';

const DEFAULTS: RelaySettings = { prompt_suggestions: true, auto_compact: true };

/** What holds for all projects and chats. */
export class SettingsStore {
  constructor(private readonly db: DatabaseSync) {
    this.db.exec('CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value_json TEXT NOT NULL)');
  }

  get(): RelaySettings {
    const saved = this.db.prepare('SELECT key, value_json FROM settings').all() as Array<{ key: string; value_json: string }>;
    const known = saved.filter((x) => x.key in DEFAULTS).map((x) => [x.key, JSON.parse(x.value_json)]);
    return { ...DEFAULTS, ...Object.fromEntries(known) };
  }

  update(patch: Partial<RelaySettings>): RelaySettings {
    const write = this.db.prepare('INSERT INTO settings VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json');
    for (const [key, value] of Object.entries(patch)) write.run(key, JSON.stringify(value));
    return this.get();
  }
}
