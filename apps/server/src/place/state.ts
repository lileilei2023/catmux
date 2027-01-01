// What this computer remembers about where Saidone runs. Next to the database, and
// written in one step: only one of the two may ever work on the chats.

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { RemoteHost } from '@relay/shared';
import { DEFAULT_RELAY_DB_PATH } from '../db/database.js';

export interface PlaceState {
  mode: 'light' | 'resident';
  /** The device as it was known here; it is not in the data while it is "this machine" there. */
  target?: RemoteHost;
  /** Its port for Saidone. */
  port?: number;
  /** A switch to `target` that had begun to start Saidone there when this computer stopped. */
  starting?: boolean;
}

export const dbFile = (dbPath: string | undefined, env: NodeJS.ProcessEnv): string =>
  path.resolve(dbPath ?? env.RELAY_DB_PATH ?? DEFAULT_RELAY_DB_PATH);

const fileOf = (db: string) => path.join(path.dirname(db), 'place.json');

export function readPlace(db: string): PlaceState {
  let raw: string;
  try { raw = fs.readFileSync(fileOf(db), 'utf8'); } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { mode: 'light' };
    throw err;
  }
  // A file that cannot be read must not pass for "light": two would run then.
  const state = JSON.parse(raw) as PlaceState;
  if (state.mode !== 'light' && state.mode !== 'resident') throw new Error(`${fileOf(db)} 无法识别`);
  return state;
}

export function writePlace(db: string, state: PlaceState): void {
  const file = fileOf(db);
  const next = `${file}.${process.pid}`;
  const fd = fs.openSync(next, 'w', 0o600);
  fs.writeSync(fd, JSON.stringify(state, null, 2));
  fs.fsyncSync(fd);
  fs.closeSync(fd);
  fs.renameSync(next, file);
}

export const sha256 = (data: Buffer | string): string => createHash('sha256').update(data).digest('hex');
