// The rules of the three-part definitions: one copy, shared with the editor.

import { describe, expect, it } from 'vitest';
import {
  ALL_SETTINGS, BUILTIN_PIPELINES, OPENED, PLAN_INFO, moveBlock, newPlanGroup, newPlanStep, validateDefinition, withIds,
  type DefinitionDraft, type PipelineBlock, type PlanCell, type PlanStep,
} from '@relay/shared';
import { beyondPipelines, definitionOf } from '../scheduler/pipeline-draft.js';
import { world } from './flow-world.js';

const train = BUILTIN_PIPELINES.find((p) => p.id === 'builtin:train')!;
const ask = (name: string): PlanStep => ({ ...newPlanStep('ask'), name, prompt: '查一下' });
const research = (): DefinitionDraft => withIds({
  name: '先调研', lane: train.lane, train: train.train,
  plan: [newPlanGroup([{ ...ask('Claude 调研'), agent: 'claude' }, { ...ask('Codex 调研'), agent: 'codex' }]), newPlanStep('wait'), newPlanStep('split')],
});
const withPlan = (plan: unknown[], rest: Partial<DefinitionDraft> = {}): string[] => validateDefinition({ ...research(), ...rest, plan: plan as PlanCell[] });
const open = { opened: ALL_SETTINGS };

describe('definitions', () => {
  it('holds research side by side, gathering, waiting and the split', () => {
    expect(validateDefinition(research())).toEqual([]);
    const parsed = definitionOf(research(), open);
    expect(parsed.draft).toEqual({ ...research(), ...parsed.draft, description: '' });
    expect(parsed.draft!.plan.map((x) => x.kind)).toEqual(['group', 'wait', 'split']);
  });

  it('keeps every number when blocks are moved and renamed', () => {
    const first = definitionOf(research(), open).draft!;
    const group = first.plan[0];
    if (group.kind !== 'group') throw new Error('no group');
    const moved = { ...first, name: '改名', plan: [{ ...group, steps: moveBlock(group.steps, 0, 1).map((s) => ({ ...s, name: `${s.name}（新）` })) }, ...first.plan.slice(1)], lane: moveBlock(first.lane, 2, 3) };
    const again = definitionOf(moved, open).draft!;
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

describe('what is open', () => {
  it('takes every shipped pipeline as it is', () => {
    for (const p of BUILTIN_PIPELINES) expect(definitionOf({ ...p, plan: [] }).problems).toBeUndefined();
  });

  it('refuses the new blocks, groups and unknown settings instead of dropping them', () => {
    for (const kind of ['ask', 'wait', 'split', 'group', 'gather']) expect(OPENED[kind]).toBeUndefined();
    expect(definitionOf(research()).problems).toEqual(expect.arrayContaining(['「同时做」还没有开放', '「停下来等我」还没有开放', '「拆成需求」还没有开放', '「Claude 调研」还没有开放', '「汇总」还没有开放']));
    const lane = train.lane.map((x) => (x.kind === 'check' ? { ...x, criteria: ['要过'], labels: ['a'] } : x));
    expect(definitionOf({ name: 'x', lane, train: train.train }).problems).toEqual(['「检查」的设置「criteria」还没有开放', '「检查」的设置「labels」还没有开放']);
    const bad = train.lane.map((x) => (x.kind === 'develop' ? { ...x, model: 'gpt-nothing' } : x));
    expect(definitionOf({ name: 'x', lane: bad, train: train.train }).problems).toEqual(['「开发」的设置「model」填得不对']);
  });

  it('refuses them on the old pipelines too', async () => {
    const w = await world();
    const body = { project_id: w.projectId, name: 'x', lane: train.lane, train: train.train };
    for (const extra of [{ plan: research().plan }, { lane: [...train.lane, { kind: 'ask', on: true }] }, { lane: train.lane.map((x) => ({ ...x, gather: {} })) }]) {
      const res = await w.post('/api/pipelines', { ...body, ...extra });
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toContain('还没有开放');
    }
    const made = (await w.post('/api/pipelines', body)).json();
    const put = await w.handle.app.inject({ method: 'PUT', url: `/api/pipelines/${made.id}`, payload: { ...made, plan: research().plan } });
    expect(put.statusCode).toBe(400);
    expect((await w.get(`/api/pipelines?projectId=${w.projectId}`)).pipelines.at(-1)).toEqual(made);
    // A setting of another kind of block is left out, as it always was.
    expect(beyondPipelines({ lane: train.lane.map((x) => ({ ...x, rounds: 2 })), train: [] })).toEqual([]);
    await w.close();
  });
});
