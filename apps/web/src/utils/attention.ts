import type { NeedsYouItem, Session } from '@relay/shared';

export const contextTokens = (session: Session): number | null => session.context_tokens || null;

/** Something happened in a chat since it was last looked at. `since` keeps old chats quiet on first use. */
export function hasNews(session: Session, seen: Record<string, number>, since: number): boolean {
  return !session.archived && session.status !== 'running' && (session.last_active_at ?? 0) > (seen[session.id] ?? since);
}

const LEAD_MS = 8 * 60_000;

/**
 * Chats that wait for an answer and whose cached context is about to expire. One reminder per pause: the key
 * holds the moment the pause began.
 */
export function dueCacheReminders(sessions: Session[], pending: NeedsYouItem[], now: number): Array<{ key: string; session: Session; minutes: number }> {
  const waiting = new Set(pending.filter(n => n.status === 'pending').map(n => n.session_id));
  return sessions.flatMap(session => {
    if (session.archived || !session.last_active_at || session.cache_ttl_sec < 3600) return [];
    if ((session.agent_cli ?? 'claude') !== 'claude') return [];
    if (session.status !== 'needs_you' && !(waiting.has(session.id) && session.status !== 'running')) return [];
    const left = session.last_active_at + session.cache_ttl_sec * 1000 - now;
    if (left <= 0 || left > LEAD_MS) return [];
    return [{ key: `cache:${session.id}:${session.last_active_at}`, session, minutes: Math.max(1, Math.round(left / 60_000)) }];
  });
}

/** Remembers what was already announced, also over a reload and in other tabs. */
export function onceStore(name: string, storage: Pick<Storage, 'getItem' | 'setItem'> | null, limit = 300) {
  const read = (): string[] => {
    try {
      const list = JSON.parse(storage?.getItem(name) ?? '[]') as unknown;
      return Array.isArray(list) ? list.filter((x): x is string => typeof x === 'string') : [];
    } catch { return []; }
  };
  let memory = read();
  /** True the first time a key is seen. */
  return (key: string): boolean => {
    const list = storage ? read() : memory;
    if (list.includes(key) || memory.includes(key)) return false;
    memory = [...new Set([...list, ...memory, key])].slice(-limit);
    try { storage?.setItem(name, JSON.stringify(memory)); } catch { /* private mode: memory is enough */ }
    return true;
  };
}
