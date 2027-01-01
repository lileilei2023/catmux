import { expect, it } from 'vitest';
import { readTerminalPreference, saveTerminalPreference } from '../utils/terminal-preference';

it('defaults to collapsed and restores each chat independently after reload', () => {
  const data = new Map<string, string>();
  const storage = { getItem: (key: string) => data.get(key) ?? null, setItem: (key: string, value: string) => { data.set(key, value); } };
  expect(readTerminalPreference(storage, 'a')).toBe(false);
  saveTerminalPreference(storage, 'a', true);
  expect(readTerminalPreference(storage, 'b')).toBe(false);
  expect(readTerminalPreference({ ...storage }, 'a')).toBe(true);
  saveTerminalPreference(storage, 'b', true);
  saveTerminalPreference(storage, 'a', false);
  expect(readTerminalPreference({ ...storage }, 'a')).toBe(false);
  expect(readTerminalPreference({ ...storage }, 'b')).toBe(true);
});
