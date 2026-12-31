import { describe, expect, it } from 'vitest';
import { matchStrays } from '../utils/strays';

const min = 60_000;

describe('matchStrays', () => {
  it('finds the message a subagent got, by its start and its time, and where its part ends', () => {
    const sent = [
      { id: 1, text: 'build it', created_at: 0 },
      { id: 2, text: 'lane C conflicts:\n- a.css', created_at: 10 * min },
      { id: 3, text: '好', created_at: 20 * min },
      { id: 4, text: '[图1] 还是一样', created_at: 30 * min },
      { id: 5, text: '好', created_at: 40 * min },
    ];
    const strays = [
      { runId: 'r1', text: 'lane C conflicts:\n- a.css', at: 12 * min, offset: 100 },
      { runId: 'r2', text: 'other subagent', at: 13 * min, offset: 5 },
      // Relay added the list of attachments to what it typed.
      { runId: 'r1', text: '[图1] 还是一样\n\n附件（编号对应正文标记）：\n[图1] /tmp/x.png', at: 30 * min + 5000, offset: 900 },
      { runId: 'r1', text: '好', at: 41 * min, offset: 1500 },
    ];
    const found = matchStrays(sent, strays);
    expect([...found.keys()].sort()).toEqual([2, 4, 5]);
    expect(found.get(2)).toMatchObject({ runId: 'r1', offset: 100, until: 900 });
    expect(found.get(4)).toMatchObject({ offset: 900, until: 1500 });
    expect(found.get(5)).toMatchObject({ offset: 1500, until: null });
  });

  it('does not take a message for one sent after the subagent got it', () => {
    const found = matchStrays([{ id: 1, text: 'hello there', created_at: 50 * min }], [{ runId: 'r', text: 'hello there', at: 10 * min, offset: 0 }]);
    expect(found.size).toBe(0);
  });
});
