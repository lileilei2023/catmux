import { useSyncExternalStore } from 'react';

/** tab: what "+" above a chat offers. all: everything there is. files: files of the current chat. */
export type LauncherMode = 'tab' | 'all' | 'files';
export interface LauncherState {
  mode: LauncherMode;
  /** The button it hangs from; in the middle of the window without one. */
  at?: { left: number; top: number };
}

let state: LauncherState | 'help' | null = null;
const listeners = new Set<() => void>();
const subscribe = (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; };
const put = (next: typeof state) => { state = next; listeners.forEach(fn => fn()); };

export const openLauncher = (mode: LauncherMode, at?: LauncherState['at']) => put({ mode, at });
export const openShortcutHelp = () => put('help');
export const closeLauncher = () => put(null);
export const useLauncher = () => useSyncExternalStore(subscribe, () => state);
