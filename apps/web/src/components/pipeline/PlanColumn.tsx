// The steps before requirements are split, as rows like those of the lanes and the train. Steps done side
// by side stand in one row, and what brings their results together is an ordinary row right after them.

import { useState } from 'react';
import {
  PIPELINE_LIMITS, PLAN_INFO, PLAN_LIMITS, cellLabel, newPlanStep, putCell, takeCell,
  type MyBlock, type PlanCell, type PlanGather, type PlanGroup, type PlanStep, type PlanWorker, type Problem,
} from '@relay/shared';
import { moveBlock } from '../../utils/pipeline';
import { CodexModelFields, LaneModelFields } from '../LaneModel';
import { Problems, StepLine, StepMain, StepSwitch, useReorder } from './StepRow';

const WHO = { same: '当前对话', claude: 'Claude', codex: 'Codex' } as const;
const IDEAS: Array<{ name: string; prompt: string }> = [
  { name: '代码现状', prompt: '调研现有代码是怎么做的，哪些地方会受影响' },
  { name: '可选方案', prompt: '调研可选方案和别人的做法，写出各自的代价' },
  { name: '竞品调研', prompt: '调研同类产品怎么做，列出值得借鉴的和不适合我们的' },
  { name: '风险清单', prompt: '找出这批改动风险最高的地方，写明出问题怎么退回' },
];

const summary = (x: PlanStep) => (x.kind === 'ask' ? (x.prompt ? `${WHO[x.agent ?? 'claude']} · ${x.prompt}` : `${WHO[x.agent ?? 'claude']} · 还没写要做什么`) : x.prompt || PLAN_INFO[x.kind].hint);
const tags = (x: PlanStep) => (x.kind === 'wait' ? <span className="tag blue">会停下来问你</span> : <span className="tag orange">花 token</span>);
const clean = <T extends object>(x: T): T => Object.fromEntries(Object.entries(x).filter(([, v]) => v !== undefined)) as T;

/** Who does it; with it the model settings that only fit one of them. */
function Worker({ value, label, change }: { value: PlanWorker; label: string; change: (patch: Partial<PlanWorker>) => void }) {
  const agent = value.agent ?? 'claude';
  return <>
    <label className="field">{label}
      <select value={agent} onChange={e => {
        const next = e.target.value as NonNullable<PlanWorker['agent']>;
        change({ agent: next, ...(next !== 'claude' ? { model: undefined, effort: undefined } : {}), ...(next !== 'codex' ? { codexModel: undefined, codexEffort: undefined } : {}) });
      }}>
        <option value="claude">Claude</option><option value="codex">Codex</option><option value="same">当前对话</option>
      </select></label>
    {agent === 'claude' && <LaneModelFields label="用哪个模型" model={value.model} effort={value.effort} unset="用项目设置里的" onChange={p => change({ model: p.model, effort: p.effort })} />}
    {agent === 'codex' && <CodexModelFields model={value.codexModel} effort={value.codexEffort} onChange={change} />}
  </>;
}

const Text = ({ label, value, placeholder, change }: { label: string; value?: string; placeholder: string; change: (v: string | undefined) => void }) =>
  <label className="field">{label}
    <textarea rows={3} value={value ?? ''} maxLength={PIPELINE_LIMITS.prompt} placeholder={placeholder} onChange={e => change(e.target.value || undefined)} /></label>;
const Name = ({ label, value, placeholder, change }: { label: string; value?: string; placeholder: string; change: (v: string | undefined) => void }) =>
  <label className="field">{label}
    <input type="text" value={value ?? ''} maxLength={40} placeholder={placeholder} onChange={e => change(e.target.value || undefined)} /></label>;

function Settings({ step, change }: { step: PlanStep; change: (patch: Partial<PlanStep>) => void }) {
  if (step.kind === 'wait') return <>
    <Name label="名称" value={step.name} placeholder="例如：看计划" change={name => change({ name })} />
    <Text label="要我看什么" value={step.prompt} placeholder="例如：方案和要花的时间" change={prompt => change({ prompt })} />
  </>;
  if (step.kind === 'split') return <>
    <Name label="名称" value={step.name} placeholder="拆成需求" change={name => change({ name })} />
    <Text label="拆的时候注意什么" value={step.prompt} placeholder="可以不填，例如：改数据库的单独一条" change={prompt => change({ prompt })} />
  </>;
  return <>
    {!step.prompt && <div className="row wrap pipe-add"><span className="small">从常用的开始：</span>{IDEAS.map(x => <button key={x.name} type="button" className="prompt-chip"
      onClick={() => change({ name: step.name || x.name, prompt: x.prompt })}>{x.name}</button>)}</div>}
    <Name label="名称" value={step.name} placeholder="例如：竞品调研" change={name => change({ name })} />
    <Worker label="谁来做" value={step} change={change} />
    <Text label="做什么" value={step.prompt} placeholder="例如：调研竞品是怎么做的" change={prompt => change({ prompt })} />
  </>;
}

export function PlanColumn({ plan, onChange, problems, myBlocks, keepBlock, forgetBlock }: {
  plan: PlanCell[];
  onChange: (plan: PlanCell[]) => void;
  problems: Problem[];
  myBlocks: MyBlock[];
  keepBlock: (name: string, block: PlanStep) => void;
  forgetBlock: (block: MyBlock) => void;
}) {
  const [open, setOpen] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const move = (from: number, to: number) => { const next = moveBlock(plan, from, to); if (next !== plan) onChange(next); };
  const reorder = useReorder(move);
  const has = (kind: string) => plan.some(c => c.kind === kind);
  const toggle = (id: string) => setOpen(open === id ? null : id);
  /** Changes one step, gathering or group, wherever it is. */
  const patch = (id: string, change: object) => onChange(plan.map(c => (c.id === id ? clean({ ...c, ...change } as PlanCell)
    : c.kind !== 'group' ? c : { ...c, steps: c.steps.map(s => (s.id === id ? clean({ ...s, ...change } as PlanStep) : s)), gather: c.gather.id === id ? clean({ ...c.gather, ...change } as PlanGather) : c.gather })));
  const remove = (id: string) => { onChange(takeCell(plan, id).plan); setOpen(null); };

  /** A new step stands before the split, which comes along when there is none yet. */
  function add(step: PlanStep) {
    const at = plan.findIndex(c => c.kind === 'split');
    onChange(step.kind === 'split' ? [...plan, step] : at < 0 ? [...plan, step, newPlanStep('split')] : [...plan.slice(0, at), step, ...plan.slice(at)]);
    setAdding(false);
    setOpen(step.id);
  }
  const ask = (): PlanStep => ({ ...newPlanStep('ask'), agent: 'claude' });
  function beside(ref: string) {
    const step = ask();
    onChange(putCell(plan, step, { ref, pos: 'par' }));
    setOpen(step.id);
  }

  /** What else a step can do, under its settings. */
  function actions(step: PlanStep, group?: PlanGroup) {
    const full = group && group.steps.length >= PLAN_LIMITS.parallel;
    const needed = step.kind === 'split' && plan.length > 1;
    return <div className="pipe-acts">
      {step.kind === 'ask' && <button type="button" className="textbtn" disabled={full} onClick={() => beside(group?.id ?? step.id)}>加一件同时做的事</button>}
      {group && <button type="button" className="textbtn" onClick={() => onChange(putCell(plan, step, { ref: group.id, pos: 'after' }))}>拆回单独做</button>}
      {(step.kind === 'ask' || step.kind === 'wait') && <button type="button" className="textbtn" disabled={!step.name?.trim()} title={step.name?.trim() ? undefined : '先给它起个名字'}
        onClick={() => { const { id: _, on: __, ...block } = step; keepBlock(step.name!.trim(), { ...block, on: true, id: '' }); }}>存成我的积木</button>}
      <button type="button" className="textbtn red" disabled={needed} onClick={() => remove(step.id)}>删掉这步</button>
      {full && <p className="small">最多 {PLAN_LIMITS.parallel} 件同时做。</p>}
      {step.kind === 'wait' && <p className="small">「{PLAN_INFO.wait.label}」要单独做，不能和别的同时。</p>}
      {needed && <p className="small">有别的步骤时，这一步必须有，放在最后。</p>}
    </div>;
  }
  const panel = (step: PlanStep, group?: PlanGroup) => <div className="pipe-settings">
    <Settings step={step} change={p => patch(step.id, p)} />
    {actions(step, group)}
  </div>;

  const mine = myBlocks.filter(x => x.block.kind === 'ask' || x.block.kind === 'wait');
  const at = (index: number, id?: string) => problems.filter(x => x.index === index && x.id === id).map(x => x.text);

  return <section className="pipe-col pipe-plan" aria-label="开工前">
    <h3>开工前<span>每批需求走一次，然后才拆给每条 lane</span></h3>
    <ol {...reorder.list}>
      {plan.map((cell, i) => {
        const li = reorder.item(i, plan.length);
        const up = cell.kind !== 'split' && i > 0 ? () => move(i, i - 1) : undefined;
        const down = cell.kind !== 'split' && i < plan.length - 1 && plan[i + 1].kind !== 'split' ? () => move(i, i + 1) : undefined;
        if (cell.kind !== 'group') return <li key={cell.id} {...li} className={`pipe-block ${cell.on ? '' : 'is-off'} ${at(i).length ? 'is-wrong' : ''} ${li.className}`}>
          <StepLine name={cellLabel(cell)} summary={summary(cell)} tags={tags(cell)} on={cell.on} onToggle={on => patch(cell.id, { on })}
            open={open === cell.id} onOpen={() => toggle(cell.id)} grip={reorder.grip(i, cellLabel(cell))} onUp={up} onDown={down} />
          <Problems list={at(i)} />
          {open === cell.id && panel(cell)}
        </li>;
        const name = cell.gather.name?.trim() || '汇总';
        const inner = cell.steps.find(s => s.id === open);
        return <li key={cell.id} {...li} className={`pipe-block pipe-many ${cell.on ? '' : 'is-off'} ${problems.some(x => x.index === i) ? 'is-wrong' : ''} ${li.className}`}>
          <div className="pipe-par" role="group" aria-label="同时做">
            {cell.steps.map(s => <div key={s.id} className={`pipe-side ${s.on ? '' : 'is-off'}`}>
              <div className="row"><StepMain name={cellLabel(s)} summary={summary(s)} open={open === s.id} onOpen={() => toggle(s.id)} />
                <StepSwitch name={cellLabel(s)} on={s.on} onToggle={on => patch(s.id, { on })} /></div>
              <Problems list={at(i, s.id)} />
            </div>)}
          </div>
          {inner && panel(inner, cell)}
          <StepLine name={name === '汇总' ? name : `汇总「${name}」`} summary={`上面 ${cell.steps.length} 件同时做完，由 ${WHO[cell.gather.agent ?? 'claude']} 合成一份`} tags={<span className="tag orange">花 token</span>}
            on={cell.on} onToggle={on => patch(cell.id, { on })} open={open === cell.gather.id} onOpen={() => toggle(cell.gather.id)} grip={reorder.grip(i, name)} onUp={up} onDown={down} />
          <Problems list={at(i)} />
          {open === cell.gather.id && <div className="pipe-settings">
            <Name label="汇总出来的东西叫什么" value={cell.gather.name} placeholder="例如：计划" change={v => patch(cell.gather.id, { name: v })} />
            <Worker label="谁来汇总" value={cell.gather} change={p => patch(cell.gather.id, p)} />
            <Text label="汇总时注意什么" value={cell.gather.prompt} placeholder="可以不填，例如：分歧单独列出" change={prompt => patch(cell.gather.id, { prompt })} />
            <div className="pipe-acts">
              <button type="button" className="textbtn" disabled={cell.steps.length >= PLAN_LIMITS.parallel} onClick={() => beside(cell.id)}>加一件同时做的事</button>
              <button type="button" className="textbtn red" onClick={() => remove(cell.id)}>整组删掉</button>
            </div>
          </div>}
        </li>;
      })}
      {!plan.length && <li className="small pipe-none">没有步骤，一句话直接拆成需求</li>}
    </ol>
    <Problems list={problems.filter(x => x.index === undefined).map(x => x.text)} />
    {adding
      ? <div className="row wrap pipe-add">
        <button type="button" className="prompt-chip" title={PLAN_INFO.ask.hint} onClick={() => add(ask())}>{PLAN_INFO.ask.label}</button>
        <button type="button" className="prompt-chip" title={PLAN_INFO.wait.hint} onClick={() => add(newPlanStep('wait'))}>{PLAN_INFO.wait.label}</button>
        {!has('split') && <button type="button" className="prompt-chip" title={PLAN_INFO.split.hint} onClick={() => add(newPlanStep('split'))}>{PLAN_INFO.split.label}</button>}
        {mine.map(x => <span key={x.id} className="pipe-mine">
          <button type="button" className="prompt-chip" title="我的积木" onClick={() => add({ ...(x.block as PlanStep), name: x.name, on: true, id: newPlanStep('ask').id })}>{x.name}</button>
          <button type="button" className="icon" aria-label={`从我的积木删掉 ${x.name}`} onClick={() => forgetBlock(x)}>×</button></span>)}
        <button type="button" className="textbtn" onClick={() => setAdding(false)}>取消</button></div>
      : <button type="button" className="textbtn" onClick={() => setAdding(true)}>＋ 加一步</button>}
  </section>;
}
