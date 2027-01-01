import { expect, it } from 'vitest';
import { tightenCjk } from '../utils/markdown';

it('closes the hole behind a full-width mark, and leaves code and Latin text alone', () => {
  expect(tightenCjk('**先算满减：** 按原价')).toBe('**先算满减：**按原价');
  expect(tightenCjk('路径： `a： b` 里')).toBe('路径：`a： b` 里');
  expect(tightenCjk('Done. Next: go')).toBe('Done. Next: go');
  expect(tightenCjk('好的，  ')).toBe('好的，  ');
  expect(tightenCjk('看：**重点** 在这')).toBe('看：**重点** 在这');
});
