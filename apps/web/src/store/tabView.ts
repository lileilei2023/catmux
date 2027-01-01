import { useSyncExternalStore } from 'react';

/** What is shown of a chat and its tabs. */
export interface TabView {
  /** 'chat' or the id of a tab. */
  front: string;
  /** The tab beside the chat, while the two are shown next to each other. */
  beside: string | null;
  /** The chat's part of the width. */
  share: number;
}

const FRONT = 'relay_tab:';
const SPLIT = 'relay_split:';
const START: TabView = { front: 'chat', beside: null, share: 0.5 };
const views = new Map<string, TabView>();
const listeners = new Set<() => void>();
const subscribe = (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; };

const read = (storage: () => Storage, key: string): unknown => { try { return JSON.parse(storage().getItem(key) ?? 'null'); } catch { return null; } };
const write = (storage: () => Storage, key: string, value: unknown) => {
  try { if (value === null) storage().removeItem(key); else storage().setItem(key, JSON.stringify(value)); } catch { /* until the page is left */ }
};
const visit = () => window.sessionStorage;
const always = () => window.localStorage;

/** The front tab is kept for the visit, the split for good. */
export function tabView(chat: string): TabView {
  let view = views.get(chat);
  if (!view) {
    const front = read(visit, FRONT + chat);
    const split = read(always, SPLIT + chat) as Partial<TabView> | null;
    view = { ...START, ...(typeof front === 'string' ? { front } : {}),
      ...(typeof split?.beside === 'string' ? { beside: split.beside } : {}), ...(typeof split?.share === 'number' ? { share: split.share } : {}) };
    views.set(chat, view);
  }
  return view;
}

export function setTabView(chat: string, patch: Partial<TabView>): void {
  const view = { ...tabView(chat), ...patch };
  views.set(chat, view);
  if (patch.front) write(visit, FRONT + chat, view.front);
  if ('beside' in patch || 'share' in patch) write(always, SPLIT + chat, view.beside === null && view.share === START.share ? null : { beside: view.beside, share: view.share });
  listeners.forEach(fn => fn());
}

/** Brings a tab to the front; next to the chat when that is how the chat is shown. */
export function showTab(chat: string, id: string): void {
  setTabView(chat, { front: id, ...(id !== 'chat' && tabView(chat).beside !== null ? { beside: id } : {}) });
}

export const useTabView = (chat: string): TabView => useSyncExternalStore(subscribe, () => tabView(chat));

/** The chat that is on screen with a tab next to it, if there is room for that. */
export const split: { shown: string | null } = { shown: null };
