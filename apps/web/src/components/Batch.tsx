import { useEffect, useState } from 'react';
import type { BatchPlan, Item, NeedsYouItem, Priority, TidyPlan } from '@relay/shared';
import { applyTidy, planBatch, startBatch, tidyPool } from '../api/flowApi';
import { errorText } from '../api/request';
import { useRelay } from '../store/RelayContext';
import { moveTo, type Target } from '../utils/batch';
import { Icon } from './Icon';

/** The requirements behind a list of ids, and how they would be spread. Asked again when the list changes. */
function usePlan(ids: string[]) {
  const [plan, setPlan] = useState<BatchPlan | null>(null);
  const [error, setError] = useState<string | null>(null);
  const key = ids.join();
  useEffect(() => {
    let stale = false;
    setError(null);
    planBatch(key.split(',')).then(x => { if (!stale) setPlan(x); }, err => { if (!stale) setError(errorText(err)); });
    return () => { stale = true; };
  }, [key]);
  return { plan, error };
}

async function start(groups: string[][], showToast: (text: string) => void) {
  const res = await startBatch(groups);
  const count = groups.flat().length;
  showToast(res.problems?.length ? `有一部分没开始：${res.problems[0]}` : `已开始 ${count} 项${groups.length > 1 ? `，分给 ${groups.length} 个对话` : ''}`);
}

/** Who goes with whom, to look at and change before anything starts. */
export function BatchDialog({ ids, onClose, onStarted }: { ids: string[]; onClose: () => void; onStarted: () => void }) {
  const { home, showToast } = useRelay();
  const { plan, error } = usePlan(ids);
  const [groups, setGroups] = useState<string[][] | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => { if (plan) setGroups(plan.groups.filter(g => !g.express).map(g => g.ids)); }, [plan]);
  const byId = new Map(home.map(e => [e.item.id, e.item]));
  const express = plan?.groups.filter(g => g.express) ?? [];
  const stay = ids.filter(id => plan && !groups?.some(g => g.includes(id)) && !express.some(g => g.ids.includes(id)));
  const reason = (group: string[]) => plan?.groups.find(g => g.ids.join() === group.join())?.reason;
  const row = (id: string, at: number | 'later') => {
    const item = byId.get(id);
    return <li key={id} className="row"><span className="item-no">#{item?.number}</span><span className="cut grow">{item?.title ?? id}</span>
      <select value={String(at)} aria-label={`#${item?.number} 放在哪里`} onChange={e => {
        const to: Target = e.target.value === 'new' || e.target.value === 'later' ? e.target.value : Number(e.target.value);
        setGroups(prev => moveTo(prev ?? [], id, to));
      }}>
        {groups?.map((_, i) => <option key={i} value={i}>对话 {i + 1}</option>)}
        <option value="new">新对话</option><option value="later">这次先不做</option>
      </select></li>;
  };
  const chosen = [...express.map(g => g.ids), ...groups ?? []];

  return <div className="overlay" onClick={e => { if (e.target === e.currentTarget && !busy) onClose(); }} onKeyDown={e => { if (e.key === 'Escape' && !busy) onClose(); }}>
    <section className="modal wide" role="dialog" aria-modal="true" aria-label="分组后开始">
      <div className="row spread modalhead"><h2>分组后开始</h2>
        <button type="button" className="icon" aria-label="关闭" autoFocus onClick={onClose}><Icon name="X" size={17} /></button></div>
      <p className="small">按标签、涉及的文件和标题分的，没有花 token。每组开一个对话，一次做完。</p>
      {error && <div className="notice err">{error}</div>}
      {!plan && !error && <p className="small row"><Icon name="LoaderCircle" size={14} className="spin" />正在分组…</p>}
      {express.map(g => <section key={g.ids[0]} className="batch-group"><h3>单独一趟班车<span>P00，检查通过就直接上线</span></h3>
        <ul className="plainlist">{g.ids.map(id => <li key={id} className="row"><span className="item-no">#{byId.get(id)?.number}</span><span className="cut">{byId.get(id)?.title}</span></li>)}</ul></section>)}
      {groups?.map((group, i) => <section key={i} className="batch-group"><h3>对话 {i + 1}<span>{group.length} 条{reason(group) ? ` · ${reason(group)}` : ''}</span></h3>
        <ul className="plainlist">{group.map(id => row(id, i))}</ul></section>)}
      {stay.length > 0 && <section className="batch-group"><h3>留在需求池<span>{plan?.left.length ? '一批放不下，或你选了先不做' : '这次先不做'}</span></h3>
        <ul className="plainlist">{stay.map(id => row(id, 'later'))}</ul></section>}
      <div className="actions"><button type="button" className="btn" disabled={busy} onClick={onClose}>取消</button>
        <button type="button" className="btn primary" disabled={busy || !chosen.length} onClick={async () => {
          setBusy(true);
          try { await start(chosen, showToast); onStarted(); } catch (err) { showToast(errorText(err)); } finally { setBusy(false); }
        }}>{busy ? '正在开始…' : `开始 ${chosen.flat().length} 项，开 ${chosen.length} 个对话`}</button></div>
    </section>
  </div>;
}

type CardProps = { need: NeedsYouItem; onIgnore: () => Promise<unknown> };

function useBusy() {
  const { reloadHome, showToast } = useRelay();
  const [busy, setBusy] = useState(false);
  return { busy, run: async (work: () => Promise<unknown>) => {
    setBusy(true);
    try { await work(); await reloadHome(); } catch (err) { showToast(errorText(err)); } finally { setBusy(false); }
  } };
}

/** Requirements whose moment has come. One click starts them as shown; nothing starts before. */
export function BatchCard({ need, onIgnore }: CardProps) {
  const { home, openItem, showToast } = useRelay();
  const { busy, run } = useBusy();
  const [arranging, setArranging] = useState(false);
  const ids = Array.isArray(need.payload.itemIds) ? need.payload.itemIds as string[] : [];
  const { plan, error } = usePlan(ids);
  const byId = new Map<string, Item>(home.map(e => [e.item.id, e.item]));
  const title = (id: string) => { const item = byId.get(id); return item && <li key={id}><button type="button" className="linkrow cut" onClick={() => openItem(id)}>#{item.number} {item.title}</button></li>; };
  const several = ids.length > 1 && need.payload.priority !== 'P00';
  return <div className="need">
    {plan && several ? plan.groups.map((g, i) => <div key={g.ids[0]} className="batch-group"><h3>对话 {i + 1}<span>{g.reason}</span></h3><ul className="plainlist">{g.ids.map(title)}</ul></div>)
      : <ul className="plainlist">{ids.map(title)}</ul>}
    {plan && plan.left.length > 0 && <p>一批放不下，{plan.left.map(id => `#${byId.get(id)?.number}`).join('、')} 留到下一批。</p>}
    {need.payload.priority === 'P00' && <p>每条单独一趟班车，检查通过就直接合并和发布，不会再问你。</p>}
    {error && <p className="red">{error}</p>}
    <div className="row wrap">
      <button type="button" className="btn primary" disabled={busy || !plan} onClick={() => void run(() => start(plan!.groups.map(g => g.ids), showToast))}>
        <Icon name={busy ? 'LoaderCircle' : 'Play'} size={13} className={busy ? 'spin' : ''} />{ids.length > 1 ? '开始这一批' : '开始'}</button>
      {several && <button type="button" className="btn" disabled={busy} onClick={() => setArranging(true)}>调整分组</button>}
      <button type="button" className="btn" disabled={busy} onClick={() => void run(onIgnore)}>先不做</button>
    </div>
    {arranging && <BatchDialog ids={ids} onClose={() => setArranging(false)} onStarted={() => { setArranging(false); void run(async () => {}); }} />}
  </div>;
}

const TIDY_TEXT = '会新开一个对话，让 Claude 重新排优先级、找出可以合并的需求，要花 token。结果先给你看，你确认后才生效。';

/** Asks before a model is used. */
export function useTidy(projectId: string) {
  const { openPromptDialog, reloadHome, showToast } = useRelay();
  return () => openPromptDialog({ mode: 'confirm', title: '整理需求池？', description: TIDY_TEXT, confirmLabel: '开始整理',
    onConfirm: async () => { try { await tidyPool(projectId); showToast('正在整理，好了会提醒你'); void reloadHome(); } catch (err) { showToast(errorText(err)); } } });
}

export function TidyCard({ need, onIgnore }: CardProps) {
  const { showToast } = useRelay();
  const { busy, run } = useBusy();
  return <div className="need"><p>{TIDY_TEXT}</p><div className="row wrap">
    <button type="button" className="btn primary" disabled={busy} onClick={() => void run(async () => { await tidyPool(String(need.payload.projectId)); showToast('正在整理，好了会提醒你'); })}>整理（会花 token）</button>
    <button type="button" className="btn" disabled={busy} onClick={() => void run(onIgnore)}>先不用</button></div></div>;
}

/** What the model suggests, one line each to keep or strike out. */
export function TidyResult({ need, onIgnore }: CardProps) {
  const { showToast } = useRelay();
  const { busy, run } = useBusy();
  const [skip, setSkip] = useState<string[]>([]);
  const plan = need.payload.plan as TidyPlan;
  const titles = need.payload.titles as Record<string, { title: string; priority: Priority }>;
  const name = (n: number) => `#${n} ${titles[n]?.title ?? ''}`;
  const line = (key: string, main: string, why: string) => <li key={key}><label className="option"><input type="checkbox" checked={!skip.includes(key)}
    onChange={e => setSkip(prev => (e.target.checked ? prev.filter(x => x !== key) : [...prev, key]))} /><span>{main}{why && <small>{why}</small>}</span></label></li>;
  const kept = plan.priorities.length + plan.merges.length - skip.length;
  return <div className="need"><ul className="plainlist tidy">
    {plan.merges.map(x => line(`m${x.into}`, `${x.from.map(name).join('、')} 并入 ${name(x.into)}${x.title && x.title !== titles[x.into]?.title ? `，改名「${x.title}」` : ''}`, x.why))}
    {plan.priorities.map(x => line(`p${x.id}`, `${name(x.id)}：${titles[x.id]?.priority} 改成 ${x.to}`, x.why))}
  </ul><div className="row wrap">
    <button type="button" className="btn primary" disabled={busy || !kept} onClick={() => void run(async () => {
      const res = await applyTidy(String(need.payload.projectId), need.id, skip);
      showToast(`改了 ${res.priorities} 条优先级，合并了 ${res.merges} 组`);
    })}>采用勾选的 {kept} 处</button>
    <button type="button" className="btn" disabled={busy} onClick={() => void run(onIgnore)}>都不要</button></div></div>;
}
