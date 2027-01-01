import { expect, it } from 'vitest';
import { flowOf, loadMessageMode, messageModes, saveMessageMode } from '../utils/messageMode';

function memory() {
  const kept = new Map<string, string>();
  return { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => { kept.set(k, v); } };
}

it('remembers how messages are handled, per chat', () => {
  const store = memory();
  expect(loadMessageMode('a', store)).toBe('');
  saveMessageMode('a', 'plain', store);
  saveMessageMode('b', 'train', store);
  expect([loadMessageMode('a', store), loadMessageMode('b', store), loadMessageMode('c', store)]).toEqual(['plain', 'train', '']);
  saveMessageMode('a', '', store);
  expect(loadMessageMode('a', store)).toBe('');
  expect(loadMessageMode('b', store)).toBe('train');
  store.setItem('relay_message_modes', '{"a":1}');
  expect(loadMessageMode('a', store)).toBe('');
  // Old chats make room; a chat used again counts as new.
  for (let i = 0; i < 320; i += 1) { saveMessageMode(`s${i}`, 'plain', store); saveMessageMode('kept', 'train', store); }
  expect([loadMessageMode('s0', store), loadMessageMode('s319', store), loadMessageMode('kept', store)]).toEqual(['', 'plain', 'train']);
});

it('says what each choice does and sends what it says', () => {
  for (const splits of [true, false]) {
    for (const option of messageModes(splits)) expect(option.hint.length).toBeGreaterThan(8);
  }
  expect(messageModes(true).map(o => flowOf(o.mode, true))).toEqual(['auto', 'train', 'direct', 'plain']);
  expect(messageModes(false).map(o => flowOf(o.mode, false))).toEqual(['plain', 'train']);
});
