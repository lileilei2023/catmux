import { expect, it } from 'vitest';
import { wantsOtherPipeline } from '../components/SwitchPipeline';

it('knows a lane that stopped for the rules of its pipeline', () => {
  for (const x of ['影响运行，需改走日常或严谨', '本线程只准改说明文字', '要换一条流水线', '只能改走严格档']) expect(wantsOtherPipeline(x)).toBe(true);
  for (const x of [null, '缺密钥', '单元测试没过', '没通过：静态检查', '换出口后卡片没有更新']) expect(wantsOtherPipeline(x)).toBe(false);
});
