import { expect, it } from 'vitest';
import { shortcutOf, shortcutText, SHORTCUTS, type ShortcutId } from '../utils/shortcuts';

/** An element that only knows what it is inside of. */
const within = (...names: string[]) => ({ closest: (selector: string) => (selector.split(', ').some(s => names.includes(s)) ? {} : null) });
const press = (key: string, more: object = {}) => ({ key, code: /^[a-z]$/i.test(key) ? `Key${key.toUpperCase()}` : key, metaKey: false, ctrlKey: false, altKey: false,
  isComposing: false, keyCode: 0, target: within(), ...more });

it('takes Cmd on a Mac and Ctrl elsewhere, and nothing more than asked for', () => {
  const both = (key: string, alt = false) => [shortcutOf(press(key, { metaKey: true, altKey: alt }), true), shortcutOf(press(key, { ctrlKey: true, altKey: alt }), false)];
  expect(both('k')).toEqual(['search', 'search']);
  expect(both('p')).toEqual(['files', 'files']);
  expect(both('n')).toEqual(['chat', 'chat']);
  expect(both('b')).toEqual(['left', 'left']);
  expect(both('b', true)).toEqual(['right', 'right']);
  expect(both('ArrowLeft', true)).toEqual(['prev', 'prev']);
  expect(both('ArrowRight', true)).toEqual(['next', 'next']);
  expect(both('ArrowLeft')).toEqual([null, null]);
  // On a Mac these move the cursor in a text.
  for (const key of ['k', 'p', 'n', 'b']) expect(shortcutOf(press(key, { ctrlKey: true }), true)).toBeNull();
  expect(shortcutOf(press('k', { metaKey: true }), false)).toBeNull();
  for (const mac of [true, false]) expect(shortcutOf(press('`', { ctrlKey: true }), mac)).toBe('terminal');
  expect(shortcutOf(press('k'), true)).toBeNull();
});

it('goes by the place of a key when Alt or a keyboard layout makes something else of it', () => {
  expect(shortcutOf(press('∑', { code: 'KeyW', altKey: true }), true)).toBe('close');
  expect(shortcutOf(press('∫', { code: 'KeyB', altKey: true, metaKey: true }), true)).toBe('right');
  expect(shortcutOf(press('·', { code: 'Backquote', ctrlKey: true }), true)).toBe('terminal');
  // Dvorak: the letter counts, not the place.
  expect(shortcutOf(press('k', { code: 'KeyV', metaKey: true }), true)).toBe('search');
  expect(shortcutOf(press('b', { code: 'KeyB', ctrlKey: true, altKey: true, getModifierState: () => true }), false)).toBeNull();
});

it('leaves keys to the terminal, to an input method and to a text', () => {
  for (const more of [{ target: within('.xterm') }, { isComposing: true }, { keyCode: 229 }]) {
    for (const mac of [true, false]) {
      for (const key of ['k', 'p', 'n', 'b', '`']) expect(shortcutOf(press(key, { metaKey: mac, ctrlKey: !mac, ...more }), mac)).toBeNull();
      expect(shortcutOf(press('w', { altKey: true, ...more }), mac)).toBeNull();
      expect(shortcutOf(press('?', more), mac)).toBeNull();
    }
  }
  expect(shortcutOf(press('?'), true)).toBe('help');
  expect(shortcutOf(press('?', { target: within('textarea') }), true)).toBeNull();
  expect(shortcutOf(press('k', { metaKey: true, target: within('textarea') }), true)).toBe('search');
  expect(shortcutOf(press('?', { metaKey: true }), true)).toBeNull();
});

it('writes the keys the way each system does, and none of them twice', () => {
  expect((['search', 'right', 'terminal', 'close', 'next'] as ShortcutId[]).map(id => shortcutText(id, true))).toEqual(['⌘K', '⌥⌘B', '⌃`', '⌥W', '⌥⌘→']);
  expect((['search', 'right', 'terminal', 'close', 'next'] as ShortcutId[]).map(id => shortcutText(id, false))).toEqual(['Ctrl+K', 'Ctrl+Alt+B', 'Ctrl+`', 'Alt+W', 'Ctrl+Alt+→']);
  for (const mac of [true, false]) expect(new Set(Object.keys(SHORTCUTS).map(id => shortcutText(id as ShortcutId, mac))).size).toBe(Object.keys(SHORTCUTS).length);
});
