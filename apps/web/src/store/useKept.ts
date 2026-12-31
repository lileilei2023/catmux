import { useCallback, useState } from 'react';

const read = <T,>(key: string, initial: T): T => {
  try { return JSON.parse(window.sessionStorage.getItem(key) ?? 'null') as T | null ?? initial; } catch { return initial; }
};

/** Like useState, and still there after leaving the page or reloading it. Another key has its own value. */
export function useKept<T>(key: string, initial: T): [T, (next: T | ((prev: T) => T)) => void] {
  const [all, setAll] = useState<Record<string, T>>({});
  const set = useCallback((next: T | ((prev: T) => T)) => setAll(prev => {
    const value = typeof next === 'function' ? (next as (prev: T) => T)(key in prev ? prev[key] : read(key, initial)) : next;
    try { window.sessionStorage.setItem(key, JSON.stringify(value)); } catch { /* until the page is left */ }
    return { ...prev, [key]: value };
  }), [key]);
  return [key in all ? all[key] : read(key, initial), set];
}
