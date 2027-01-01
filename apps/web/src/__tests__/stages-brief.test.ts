import { expect, it } from 'vitest';
import type { Stage } from '@relay/shared';
import { inBrief } from '../components/Stages';

const row = (n: number, at: number) => Array.from({ length: n }, (_, i) => ({ state: i < at ? 'passed' : i === at ? 'running' : 'todo' }) as Stage);

it('folds only a long row, and never what has been reached', () => {
  expect(inBrief(row(8, 1))).toBe(8);
  expect(inBrief(row(9, 1))).toBe(9);
  expect(inBrief(row(17, 1))).toBe(8);
  expect(inBrief(row(17, 10))).toBe(13);
  expect(inBrief(row(17, 16))).toBe(17);
});
