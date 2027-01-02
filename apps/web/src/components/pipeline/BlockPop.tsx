// The settings of one block of the part before the split, the menu behind a "+", and a new block of one's own.

import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { PIPELINE_LIMITS, PLAN_INFO, PLAN_LIMITS, cellLabel, type PlanGather, type PlanGroup, type PlanStep, type PlanWorker } from '@relay/shared';
import { CodexModelFields, LaneModelFields } from '../LaneModel';

const IDEAS: Array<{ name: string; prompt: string }> = [
  { name: '竞品调研', prompt: '调研同类产品怎么做，列出值得借鉴的和不适合我们的' },
  { name: '风险清单', prompt: '找出这批改动风险最高的地方，写明出问题怎么退回' },
];

/** Who does it; with it the model settings that only fit one of them. */
function Worker({ value, label, unset, change }: { value: PlanWorker; label: string; unset: 'claude' | 'same'; change: (patch: Partial<PlanWorker>) => void }) {
  const agent = value.agent ?? unset;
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

export function StepSettings({ step, change }: { step: PlanStep; change: (patch: Partial<PlanStep>) => void }) {
  return <>
    <h4>{PLAN_INFO[step.kind].label}</h4>
    <p className="small">{PLAN_INFO[step.kind].hint}</p>
    {step.kind === 'ask' && <>
      {!step.prompt && <div className="row wrap pipe-add"><span className="small">从常用的开始：</span>{IDEAS.map(x => <button key={x.name} type="button" className="prompt-chip"
        onClick={() => change({ name: step.name || x.name, prompt: x.prompt })}>{x.name}</button>)}</div>}
      <Name label="交出来的东西叫什么" value={step.name} placeholder="例如：竞品调研" change={name => change({ name })} />
      <Worker label="谁来做" value={step} unset="claude" change={change} />
      <Text label="做什么" value={step.prompt} placeholder="例如：调研竞品是怎么做的" change={prompt => change({ prompt })} />
    </>}
    {step.kind === 'wait' && <>
      <Name label="名称" value={step.name} placeholder="例如：看计划" change={name => change({ name })} />
      <Text label="要我看什么" value={step.prompt} placeholder="例如：方案和要花的时间" change={prompt => change({ prompt })} />
    </>}
    {step.kind === 'split' && <>
      <Name label="名称" value={step.name} placeholder="拆成需求" change={name => change({ name })} />
      <Text label="拆的时候注意什么" value={step.prompt} placeholder="可以不填，例如：改数据库的单独一条" change={prompt => change({ prompt })} />
    </>}
  </>;
}

export function GroupSettings({ group, change }: { group: PlanGroup; change: (patch: Partial<PlanGather>) => void }) {
  return <>
    <h4>同时做的一组</h4>
    <p className="small">这几件事一起做，都交了才汇总。最多 {PLAN_LIMITS.parallel} 件。两边说法不一样的地方会单独列出来。</p>
    <Name label="汇总出来的东西叫什么" value={group.gather.name} placeholder="例如：计划" change={name => change({ name })} />
    <Worker label="谁来汇总" value={group.gather} unset="claude" change={change} />
    <Text label="汇总时注意什么" value={group.gather.prompt} placeholder="可以不填，例如：分歧单独列出" change={prompt => change({ prompt })} />
  </>;
}

export type NewKind = 'ask' | 'wait';
const NEW: Record<NewKind, { body: string; hint: string; name: string }> = {
  ask: { body: '做什么', hint: '例如：把改动翻译成更新说明', name: '例如：写更新说明' },
  wait: { body: '要我看什么', hint: '例如：界面截图', name: '例如：看界面' },
};

export function NewBlockForm({ create }: { create: (kind: NewKind, name: string, body: string) => void }) {
  const [kind, setKind] = useState<NewKind>('ask');
  const [name, setName] = useState('');
  const [body, setBody] = useState('');
  return <form className="pb-form" onSubmit={e => { e.preventDefault(); create(kind, name.trim(), body.trim()); }}>
    <h4>新建积木</h4>
    <div className="segment" role="group" aria-label="哪一种">{(['ask', 'wait'] as const).map(k =>
      <button key={k} type="button" aria-pressed={k === kind} onClick={() => setKind(k)}>{PLAN_INFO[k].label}</button>)}</div>
    <label className="field">名称<input type="text" value={name} maxLength={40} placeholder={NEW[kind].name} onChange={e => setName(e.target.value)} /></label>
    <label className="field">{NEW[kind].body}<textarea rows={3} value={body} maxLength={PIPELINE_LIMITS.prompt} placeholder={NEW[kind].hint} onChange={e => setBody(e.target.value)} /></label>
    <button type="submit" className="btn primary">建好，放进流水线</button>
    <p className="small">也会留在「我的积木」，换个项目也能用。同名的会更新。</p>
  </form>;
}

export const stepTitle = (x: PlanStep | PlanGroup) => (x.kind === 'group' ? `同时做，合成「${x.gather.name?.trim() || '汇总'}」` : cellLabel(x));

/**
 * Floats beside the block it belongs to, and follows it while anything scrolls. In a narrow window the
 * styles make it a sheet at the bottom instead.
 */
export function Popover({ anchor, label, owner, children }: { anchor: () => Element | null; label: string; /** Changes when it opens for something else. */ owner: string; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const focused = useRef('');
  useLayoutEffect(() => {
    const place = () => {
      const pop = ref.current; const at = anchor();
      if (!pop || !at) return;
      const r = at.getBoundingClientRect(); const w = pop.offsetWidth; const h = pop.offsetHeight;
      let x = r.left + r.width / 2 - w / 2; let y = r.bottom + 10;
      if (y + h > window.innerHeight - 8) {
        if (r.top - h - 10 > 8) y = r.top - h - 10;
        else { y = window.innerHeight - h - 10; if (r.right + 12 + w < window.innerWidth) x = r.right + 12; else if (r.left - 12 - w > 0) x = r.left - 12 - w; }
      }
      pop.style.setProperty('--pop-x', `${Math.max(12, Math.min(x, window.innerWidth - w - 12))}px`);
      pop.style.setProperty('--pop-y', `${Math.max(10, y)}px`);
    };
    place();
    if (focused.current !== owner) {
      focused.current = owner;
      ref.current?.focus({ preventScroll: true });
    }
    const frame = window.requestAnimationFrame(place);
    window.addEventListener('scroll', place, true);
    window.addEventListener('resize', place);
    return () => { window.cancelAnimationFrame(frame); window.removeEventListener('scroll', place, true); window.removeEventListener('resize', place); };
  });
  return <div ref={ref} className="pb-pop" role="dialog" aria-label={label} tabIndex={-1}>{children}</div>;
}
