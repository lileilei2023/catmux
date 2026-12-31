const prefix = 'relay:terminal-open:';

export function readTerminalPreference(storage: Pick<Storage, 'getItem'>, id: string): boolean {
  try { return storage.getItem(prefix + id) === '1'; } catch { return false; }
}

export function saveTerminalPreference(storage: Pick<Storage, 'setItem'>, id: string, open: boolean): void {
  try { storage.setItem(prefix + id, open ? '1' : '0'); } catch { /* still works in memory */ }
}
