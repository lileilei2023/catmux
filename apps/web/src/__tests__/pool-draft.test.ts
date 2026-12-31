import type { Item } from '@relay/shared';
import { expect, it } from 'vitest';
import { poolDraftText } from '../store/RelayContext';

it('composes the chosen group in order, with original numbers, acceptance, and provenance', () => {
  const item = (patch: Partial<Item>): Item => ({
    number: 4, title: '修复登录', accept: ['验证登录'], source: 'chat', priority: 'P1', session_id: 'chat-1', ...patch,
  } as Item);
  expect(poolDraftText([
    item({}),
    item({ number: 2, title: '修复缓存', source: 'issue', session_id: null, issue_number: 23, issue_url: 'https://example.com/issues/23', accept: ['显示命中率'] }),
  ])).toBe([
    '- #4 修复登录（P1 · 对话）', '  来源对话: chat-1', '  - 验收：验证登录',
    '- #2 修复缓存（P1 · GitHub Issue #23）', '  Issue: https://example.com/issues/23', '  - 验收：显示命中率',
  ].join('\n'));
});
