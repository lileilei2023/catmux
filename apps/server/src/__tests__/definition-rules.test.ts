// The rules of the three-part definitions: one copy, shared with the editor.

import { describe, expect, it } from 'vitest';
import {
  ALL_SETTINGS, BUILTIN_PIPELINES, PLAN_INFO, definitionProblems, moveBlock, newPlanGroup, newPlanStep, validateDefinition, withIds,
  type DefinitionDraft, type PipelineBlock, type PlanCell, type PlanStep,
} from '@relay/shared';
import { definitionOf } from '../scheduler/pipeline-draft.js';
import { world } from './flow-world.js';

const train = BUILTIN_PIPELINES.find((p) => p.id === 'builtin:train')!;
const ask = (name: string): PlanStep => ({ ...newPlanStep('ask'), name, prompt: '查一下' });
const research = (): DefinitionDraft => withIds({
  name: '先调研', lane: train.lane, train: train.train,
  plan: [newPlanGroup([{ ...ask('Claude 调研'), agent: 'claude' }, { ...ask('Codex 调研'), agent: 'codex' }]), newPlanStep('wait'), newPlanStep('split')],
});
const withPlan = (plan: unknown[], rest: Partial<DefinitionDraft> = {}): string[] => validateDefinition({ ...research(), ...rest, plan: plan as PlanCell[] });

describe('definitions', () => {
  it('holds research side by side, gathering, waiting and the split', () => {
    expect(validateDefinition(research())).toEqual([]);
    const parsed = definitionOf(research());
    expect(parsed.draft).toEqual({ ...research(), ...parsed.draft, description: '' });
    expect(parsed.draft!.plan.map((x) => x.kind)).toEqual(['group', 'wait', 'split']);
  });

  it('keeps every number when blocks are moved and renamed', () => {
    const first = definitionOf(research()).draft!;
    const group = first.plan[0];
    if (group.kind !== 'group') throw new Error('no group');
    const moved = { ...first, name: '改名', plan: [{ ...group, steps: moveBlock(group.steps, 0, 1).map((s) => ({ ...s, name: `${s.name}（新）` })) }, ...first.plan.slice(1)], lane: moveBlock(first.lane, 2, 3) };
    const again = definitionOf(moved).draft!;
    expect(again.plan).toEqual(moved.plan);
    expect(again.lane.map((x) => x.id)).toEqual(moved.lane.map((x) => x.id));
    expect([...first.lane, ...first.train].every((x) => x.id)).toBe(true);
    expect([group.id, group.gather.id, ...group.steps.map((s) => s.id)].every(Boolean)).toBe(true);
  });

  it('says in plain words what stands in the wrong place', () => {
    const split = newPlanStep('split');
    const group = newPlanGroup([ask('甲'), ask('乙')]);
    const inner = (x: unknown) => [{ ...group, steps: [...group.steps, x] }, split];
    expect(withPlan(inner(newPlanGroup([ask('丙'), ask('丁')])))).toContain('「同时做」的组里不能再套组');
    expect(withPlan(inner(newPlanStep('wait')))).toContain('「停下来等我」不能放进「同时做」的组里');
    expect(withPlan(inner(newPlanStep('split')))).toContain('「拆成需求」不能放进「同时做」的组里');
    expect(withPlan(inner({ kind: 'check', on: true }))).toContain('「检查」不能放进「同时做」的组里');
    expect(withPlan([{ kind: 'develop', on: true }, split])).toContain('「开发」不能放在拆需求前');
    expect(withPlan([{ ...group, steps: [ask('甲')] }, split])).toContain('「同时做」的组里至少要放两件事');
    expect(withPlan([{ ...group, steps: ['1', '2', '3', '4', '5'].map(ask) }, split])).toContain('「同时做」的组里最多放 4 件事');
    expect(withPlan([{ ...group, steps: [ask('甲'), ask('甲')] }, split])).toContain('「同时做」的组里名字不能重复，不然分不清是谁的结果');
    expect(withPlan([{ ...group, gather: undefined }, split])).toContain('「同时做」的组要有「汇总」');
    expect(withPlan([group])).toContain('拆需求前的最后一步要是「拆成需求」');
    expect(withPlan([split, group])).toContain('「拆成需求」要放在拆需求前的最后');
    expect(withPlan([newPlanStep('split'), split])).toContain('「拆成需求」只能有一个');
    expect(withPlan([{ ...ask('甲'), prompt: '' }, split])).toContain('「甲」还没有写要它做什么');
    expect(withPlan([{ ...split, id: 'x' }], { lane: [{ ...train.lane[0], id: 'x' }, ...train.lane.slice(1)] })).toContain('有两块用了同一个编号');
    expect(withPlan([split], { lane: [{ kind: 'discuss', on: true }, ...train.lane] })).toContain('用了拆需求前的步骤，就不能再放「讨论计划」');
    for (const kind of ['ask', 'wait', 'split'] as const) {
      expect(withPlan([], { lane: [...train.lane, { kind, on: true } as unknown as PipelineBlock] })).toContain(`「${PLAN_INFO[kind].label}」只能放在拆需求前`);
    }
    expect(withPlan([], { train: [group as unknown as PipelineBlock, ...train.train] })).toContain('「同时做」现在只能放在拆需求前');
    // The rules of lanes and trains are the ones pipelines have.
    expect(withPlan([], { lane: [] })).toContain('每条 lane 要有且只有一个「开发」');
  });
});

describe('what can be saved', () => {
  it('takes every shipped pipeline as it is', () => {
    for (const p of BUILTIN_PIPELINES) expect(definitionOf(p).problems).toBeUndefined();
  });

  it('takes the blocks and groups before the split, and refuses unknown settings instead of dropping them', () => {
    for (const kind of ['ask', 'wait', 'split', 'group', 'gather']) expect(ALL_SETTINGS[kind]).toBeDefined();
    expect(definitionOf(research()).problems).toBeUndefined();
    const lane = train.lane.map((x) => (x.kind === 'check' ? { ...x, criteria: ['要过'], labels: ['a'] } : x));
    expect(definitionOf({ name: 'x', lane, train: train.train }).problems).toEqual(['「检查」的设置「criteria」不认识', '「检查」的设置「labels」不认识']);
    const bad = train.lane.map((x) => (x.kind === 'develop' ? { ...x, model: 'gpt-nothing' } : x));
    expect(definitionOf({ name: 'x', lane: bad, train: train.train }).problems).toEqual(['「开发」的设置「model」填得不对']);
  });

  it('saves the steps before the split with the pipeline, and refuses what stands in the wrong place', async () => {
    const w = await world();
    const body = { project_id: w.projectId, name: 'x', lane: train.lane, train: train.train };
    for (const [extra, why] of [
      [{ plan: [{ ...newPlanStep('ask'), name: '甲' }, newPlanStep('split')] }, '还没有写要它做什么'],
      [{ lane: [...train.lane, { kind: 'ask', on: true }] }, '「让 AI 做一件事」只能放在拆需求前'],
      [{ lane: train.lane.map((x) => ({ ...x, gather: {} })) }, '的设置「gather」不认识'],
    ] as const) {
      const res = await w.post('/api/pipelines', { ...body, ...extra });
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toContain(why);
    }
    const made = (await w.post('/api/pipelines', body)).json();
    const put = (payload: object) => w.handle.app.inject({ method: 'PUT', url: `/api/pipelines/${made.id}`, payload });
    const added = await put({ ...made, plan: research().plan });
    expect(added.statusCode).toBe(200);
    expect((await w.get(`/api/pipelines?projectId=${w.projectId}`)).pipelines.at(-1)).toEqual(added.json());
    expect(added.json().plan.map((x: PlanCell) => x.kind)).toEqual(['group', 'wait', 'split']);
    // Saved without a word about them, they stay; an empty list takes them away.
    expect((await put({ ...body, name: '改名' })).json()).toMatchObject({ name: '改名', plan: added.json().plan });
    expect((await put({ ...body, plan: [] })).json().plan).toEqual([]);
    // A setting of another kind of block is left out, as it always was.
    const more = await put({ ...body, lane: train.lane.map((x) => ({ ...x, rounds: 2 })) });
    expect(more.statusCode).toBe(200);
    expect(more.json().lane.every((x: PipelineBlock) => x.rounds === undefined)).toBe(true);
    await w.close();
  });
});

describe('where it says why', () => {
  it('points at the step a reason is about, also inside a group', () => {
    const group = newPlanGroup([{ ...ask('甲'), prompt: '' }, ask('乙')]);
    const lane = [...train.lane.slice(0, 2), { kind: 'custom', on: true, name: '构建' } as PipelineBlock, ...train.lane.slice(2)];
    const found = definitionProblems({ name: 'x', plan: [group, newPlanStep('split')], lane, train: train.train });
    expect(found).toContainEqual({ text: '「甲」还没有写要它做什么', part: 'plan', index: 0, id: group.steps[0].id });
    expect(found).toContainEqual({ text: '「构建」还没有写命令', part: 'lane', index: 2 });
    expect(definitionProblems({ name: 'x', plan: [], lane: [], train: [] })).toContainEqual({ text: '每条 lane 要有且只有一个「开发」', part: 'lane' });
    expect(definitionProblems({ name: ' ', plan: [], lane: train.lane, train: train.train })).toEqual([{ text: '给流水线起个名字' }]);
  });
});
