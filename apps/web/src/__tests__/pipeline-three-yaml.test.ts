import { describe, expect, it } from 'vitest';
import { BUILTIN_PIPELINES, newPlanStep, validateDefinition, withIds, type DefinitionDraft, type PlanGroup, type PlanStep } from '@relay/shared';
import { PLAN_YAML_HELP, fromYaml, toYaml } from '../utils/pipeline-yaml';

const draft = (): DefinitionDraft => {
  const { name, plan, lane, train } = structuredClone(BUILTIN_PIPELINES.find(p => p.id === 'builtin:research_split')!);
  return withIds({ name, plan, lane, train, description: '' });
};

describe('a pipeline in three parts as text', () => {
  it('comes back as it was: side by side, gathering, waiting and splitting', () => {
    const own = draft();
    const group = own.plan[0] as PlanGroup;
    group.steps[0] = { ...group.steps[0], model: 'sonnet', effort: 'high', on: true };
    group.steps[1] = { ...group.steps[1], codexEffort: 'medium' };
    group.gather = { ...group.gather, agent: 'claude', prompt: '分歧单独列出' };
    own.plan[2] = { ...own.plan[2], prompt: '改数据库的单独一条', on: true } as PlanStep;
    own.plan.splice(1, 0, { ...newPlanStep('ask'), name: '风险', prompt: '第一行\n第二行: # 不是注释', on: false });
    for (const p of [own, withIds({ ...draft(), plan: [] })]) expect(fromYaml(toYaml(p), p)).toEqual({ draft: p, problems: [] });
  });
  it('reads the example it shows', () => {
    const { draft: p, problems } = fromYaml(PLAN_YAML_HELP, draft());
    expect(problems).toEqual([]);
    expect(validateDefinition(p as DefinitionDraft)).toEqual([]);
    expect(p!.plan!.map(x => x.kind)).toEqual(['group', 'wait', 'split']);
  });
  it('says which block is wrong and how', () => {
    const wrong = (text: string) => { const r = fromYaml(text, draft()); expect(r.draft).toBeNull(); return r.problems.join('；'); };
    expect(wrong('plan:\n  - ask: x\n    name: 现状\n    effort: 很高')).toMatch(/第 2 行（拆需求前第 1 块「现状」）：effort/);
    expect(wrong('plan:\n  - parallel:\n      - split\n      - wait:\n        agent: codex')).toMatch(/拆需求前第 1 块「同时做」的第 2 件「停下来等我」）：「停下来等我」不能设 agent/);
    expect(wrong('plan:\n  - parallel:\n      - parallel: []')).toContain('不能再套组');
    expect(wrong('plan:\n  - develop')).toContain('「开发」不能放在拆需求前');
    expect(wrong('lane:\n  - prepare\n  - ask: x')).toMatch(/每条 lane第 2 块）：「让 AI 做一件事」只能放在拆需求前/);
    expect(wrong('lane:\n  - check:\n    retry: 99')).toContain('每条 lane第 1 块「检查」');
  });
  it('leaves the old pipelines as they were', () => {
    const { plan: _, ...old } = draft();
    expect(toYaml(old)).not.toContain('plan:');
    expect(fromYaml('plan: []', old).problems).toEqual(['不认识「plan」，最外层只有 name、lane 和 train']);
  });
});
