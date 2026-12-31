import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import type { DeviceModels } from '@relay/shared';
import { getDeviceModels } from '../api/statusApi';
import { useRelay } from './RelayContext';

/** Long enough for a visit to several chats; the server keeps its own copy as well. */
const FRESH_MS = 60_000;

// Every picker on the page shares what was read.
const known = new Map<string, DeviceModels>();
const asked = new Map<string, number>();
const listeners = new Set<() => void>();
const subscribe = (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; };

export interface DeviceModelsState {
  device: DeviceModels | null;
  busy: boolean;
  /** Asks again; `fresh` goes past the server's copy to the device itself. */
  reload: (fresh?: boolean) => Promise<void>;
}

/** What the agents on this device can run; null is the machine Relay is on. */
export function useDeviceModels(hostId: string | null | undefined): DeviceModelsState {
  const { remoteHosts } = useRelay();
  const host = hostId ? remoteHosts.find(h => h.id === hostId) : null;
  // Another address or command means another answer.
  const key = hostId ? [hostId, host?.host, host?.port, host?.username, host?.codex_bin].join() : '';
  const device = useSyncExternalStore(subscribe, () => known.get(key) ?? null);
  const [busyKey, setBusyKey] = useState<string | null>(null);

  const reload = useCallback(async (fresh = false) => {
    if (!fresh && Date.now() - (asked.get(key) ?? 0) < FRESH_MS) return;
    asked.set(key, Date.now());
    setBusyKey(key);
    try {
      known.set(key, await getDeviceModels(hostId ?? null, fresh));
      listeners.forEach(fn => fn());
    } catch {
      asked.delete(key);
    } finally { setBusyKey(now => (now === key ? null : now)); }
  }, [key, hostId]);

  const waiting = Boolean(hostId) && !host;
  useEffect(() => { if (!waiting) void reload(); }, [reload, waiting]);

  return { device, busy: busyKey === key, reload };
}
