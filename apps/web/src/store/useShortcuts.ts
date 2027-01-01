import { useEffect, useRef } from 'react';
import { shortcutOf, type ShortcutId } from '../utils/shortcuts';

/** Runs what a pressed shortcut stands for. A dialog in front keeps the keys to itself. */
export function useShortcuts(actions: Partial<Record<ShortcutId, () => void>>): void {
  const now = useRef(actions);
  now.current = actions;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const id = e.defaultPrevented ? null : shortcutOf(e);
      const run = id && now.current[id];
      if (!run || document.querySelector('.overlay')) return;
      e.preventDefault();
      if (!e.repeat || id === 'prev' || id === 'next') run();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
}
