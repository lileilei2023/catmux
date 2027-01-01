import { expect, it } from 'vitest';
import { rank, rankFiles, score } from '../utils/search';

it('wants every word and puts the closest text first', () => {
  const list = ['重构登录页', '登录', '登录页换成新设计', 'Login page', 'blogin'];
  expect(rank(list, '登录', x => x)).toEqual(['登录', '登录页换成新设计', '重构登录页']);
  expect(rank(list, 'login', x => x)).toEqual(['Login page', 'blogin']);
  expect(rank(list, '设计 登录', x => x)).toEqual(['登录页换成新设计']);
  expect(rank(list, '不存在', x => x)).toEqual([]);
  expect(score('a', '  ')).toBe(0);
});

it('keeps the order of those that fit equally well', () => {
  expect(rank([{ id: 1, t: '终端' }, { id: 2, t: '终端' }], '终', x => x.t).map(x => x.id)).toEqual([1, 2]);
});

it('prefers the name of a file to its folders and keeps what only the server understood', () => {
  expect(rankFiles(['tabs/index.ts', 'src/my-tabs.ts', 'src/tabs.ts', 'src/t/a/b/s.ts'], 'tabs')).toEqual(['src/tabs.ts', 'src/my-tabs.ts', 'tabs/index.ts', 'src/t/a/b/s.ts']);
});
