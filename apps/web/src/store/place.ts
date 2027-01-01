import { useEffect, useSyncExternalStore } from 'react';
import type { PlaceCheckResult, PlaceInfo, PlaceMode } from '@relay/shared';
import { requestJson } from '../api/request';

// Where Saidone runs. One copy for the page; it is asked more often while something changes.

let now: PlaceInfo | null = null;
let timer = 0;
let users = 0;
const listeners = new Set<() => void>();
const subscribe = (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; };

function set(info: PlaceInfo): PlaceInfo {
  now = info;
  listeners.forEach(fn => fn());
  return info;
}

/** Nothing answers for a moment while one hands over to the other. */
export async function readPlace(): Promise<void> {
  window.clearTimeout(timer);
  try { set(await requestJson<PlaceInfo>('/api/place')); } catch { /* asked again below */ }
  if (!users) return;
  const busy = now?.move && !now.move.done;
  timer = window.setTimeout(readPlace, busy ? 700 : now?.link && !now.link.up ? 2000 : now?.mode === 'resident' ? 15_000 : 60_000);
}

export const checkPlace = (hostId: string) => requestJson<PlaceCheckResult>('/api/place/check', { method: 'POST', body: JSON.stringify({ host_id: hostId }) });

export async function movePlace(to: PlaceMode, hostId?: string): Promise<void> {
  set(await requestJson<PlaceInfo>('/api/place/move', { method: 'POST', body: JSON.stringify({ to, host_id: hostId }) }));
  void readPlace();
}

export const usePlace = (): PlaceInfo | null => useSyncExternalStore(subscribe, () => now, () => now);

/** Keeps the copy fresh; once per page. */
export function useWatchPlace(connection: string): void {
  useEffect(() => {
    users += 1;
    return () => { users -= 1; window.clearTimeout(timer); };
  }, []);
  // A lost stream is the first sign of a switch or a lost connection.
  useEffect(() => { void readPlace(); }, [connection]);
}

/** What to call the machine Saidone runs on: in resident mode it is not the one in front of the user. */
export const useHereName = (): string => {
  const place = usePlace();
  return place?.mode === 'resident' ? place.device?.name ?? place.here : '本机';
};
