// The steps before requirements are split, while they run: who is doing what,
// for how long, what it waits for, and the originals of what was handed in.

import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import type { AgentCli, BatchChoice, BatchStepView, BatchView, RunStatus } from '@relay/shared';
import { cancelBatch, chooseBatchStep, getBatch, listBatches, retryBatchStep } from '../../api/flowApi';
import { errorText } from '../../api/request';
import { useRelay } from '../../store/RelayContext';
import { formatDuration } from '../../utils/format';
import { useNow } from '../../utils/useNow';
import { Icon } from '../Icon';
import { MarkdownBlock } from '../MarkdownBlock';
import { RUN_STATUS } from '../RunView';

/** What changes when a batch may have: the home list is read again after every change, and a chat frees up without one. */
function useBatchKey(): unknown[] {
  const { home, sessions } = useRelay();
  return [home, sessions.map(s => `${s.status}${s.archived ? 'a' : ''}`).join()];
}

/** Reads again after each change; what is known stays when a read fails. */
function useRead<T>(read: () => Promise<T>, id: string, empty: T): T {
  const [got, setGot] = useState<{ id: string; value: T }>({ id, value: empty });
  const key = useBatchKey();
  useEffect(() => {
    let stale = false;
    const timer = window.setTimeout(() => { read().then(value => { if (!stale) setGot({ id, value }); }, () => {}); }, 150);
    return () => { stale = true; window.clearTimeout(timer); };
  }, [id, ...key]);
  return got.id === id ? got.value : empty;
}

const NONE: BatchView[] = [];
export const useBatches = (match: { sessionId?: string; open?: boolean }): BatchView[] =>
  useRead(() => listBatches(match), `${match.sessionId ?? ''} ${match.open ?? ''}`, NONE);
export const useBatch = (batchId: string): BatchView | null => useRead<BatchView | null>(() => getBatch(batchId), batchId, null);

export const batchOpen = (batch: Pick<BatchView, 'status'>) => batch.status === 'running' || batch.status === 'waiting';

/** What a chat shows: the batches under way, or else how the last one ended. */
export function batchesOfChat(list: BatchView[]): BatchView[] {
  const open = list.filter(batchOpen);
  return open.length ? open : list.slice(-1);
}

export const agentName = (agent: AgentCli | null | undefined) => (agent === 'codex' ? 'Codex' : agent === 'claude' ? 'Claude' : agent === 'agy' ? 'Antigravity' : null);

export const choiceLabel = (choice: BatchChoice, agent: AgentCli | null | undefined) =>
  choice === 'retry' ? '重试' : choice === 'switch' ? `换 ${agent === 'codex' ? 'Claude' : 'Codex'} 做` : '只用现有的继续';
export const CHOICE_DONE: Record<BatchChoice, string> = { retry: '正在重试', switch: '已换一方做', skip: '只用现有的继续' };

const BATCH_STATUS: Record<BatchView['status'], string> = { running: '进行中', waiting: '在等', done: '已完成', cancelled: '已取消' };

function stateText(step: BatchStepView, batch: BatchView): string {
  const live = step.state === 'running' || step.state === 'waiting';
  if (batch.status === 'cancelled' && (live || step.state === 'todo')) return '已取消';
  if (step.state === 'todo') return step.kind === 'gather' ? '等各份到齐' : '还没开始';
  if (live && step.waiting) return step.waiting;
  if (step.state === 'running') return step.kind === 'split' ? '正在拆需求' : '正在做';
  if (step.state === 'waiting') return '马上开始';
  if (step.state === 'passed') return step.kind === 'wait' ? '你点过头了' : '做完了';
  if (step.state === 'skipped') return '没等它，继续了';
  return step.state === 'interrupted' ? '中断了' : '没做成';
}

/** The whole of something, over the page. */
export function Reader({ title, text, onClose }: { title: string; text: string; onClose: () => void }) {
  const { showToast } = useRelay();
  useEffect(() => {
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [onClose]);
  return createPortal(<div className="overlay batch-over" onMouseDown={e => { if (e.target === e.currentTarget) onClose(); }}>
    <section className="modal wide batch-reader" role="dialog" aria-modal="true" aria-label={title}>
      <div className="row"><h2 className="grow cut">{title}</h2><button type="button" className="icon" aria-label="关闭" autoFocus onClick={onClose}><Icon name="X" size={15} /></button></div>
      <div className="batch-text"><MarkdownBlock text={text} onCopy={showToast} /></div>
    </section>
  </div>, document.body);
}

/** A button that does something that cannot be taken back: it asks once more, in place. */
export function Sure({ label, sure, className = 'textbtn', disabled, onSure }: { label: string; sure: string; className?: string; disabled?: boolean; onSure: () => void }) {
  const [asked, setAsked] = useState(false);
  if (!asked) return <button type="button" className={className} disabled={disabled} onClick={() => setAsked(true)}>{label}</button>;
  return <span className="row wrap">
    <button type="button" className="btn tiny batch-danger" autoFocus disabled={disabled} onClick={() => { setAsked(false); onSure(); }}>{sure}</button>
    <button type="button" className="textbtn" onClick={() => setAsked(false)}>不取消</button>
  </span>;
}

/** Something done to a batch, with what came of it said. */
export function useAct() {
  const { reloadHome, showToast } = useRelay();
  const [busy, setBusy] = useState(false);
  return {
    busy,
    async act(work: () => Promise<unknown>, done: string) {
      setBusy(true);
      try { await work(); showToast(done); } catch (err) { showToast(errorText(err)); }
      // Also after a refusal: what is on the screen is then out of date.
      try { await reloadHome(); } finally { setBusy(false); }
    },
  };
}

function Step({ step, batch, onRead }: { step: BatchStepView; batch: BatchView; onRead: (title: string, text: string) => void }) {
  const { busy, act } = useAct();
  // Only until the chat has been asked to split: what came after was made from the old result.
  const redo = step.kind === 'gather' && step.state === 'passed' && batchOpen(batch) && !batch.steps.some(s => s.kind === 'split' && s.attempts.length);
  const last = step.attempts.at(-1);
  const over = !batchOpen(batch);
  const counting = Boolean(last && !last.ended_at && !over && step.state !== 'todo');
  const now = useNow(1000, counting);
  const took = last && (last.ended_at ?? (counting ? now : null));
  const who = step.kind === 'wait' ? '你' : step.kind === 'split' ? '对话' : agentName(last?.agent);
  const dropped = batch.status === 'cancelled' && (step.state === 'running' || step.state === 'waiting');
  const status = step.state === 'todo' || dropped ? { icon: 'Circle', tone: 'todo' } as const : RUN_STATUS[step.state as RunStatus];
  const results = step.attempts.filter(a => a.result);
  const error = (step.state === 'failed' || step.state === 'interrupted' || step.state === 'skipped') ? last?.error : null;
  const differs = step.differences && !/^(无|没有)[。.]?$/.test(step.differences) ? step.differences : null;
  return <li className={`batch-step is-${step.state} ${step.group ? 'in-group' : ''}`}>
    <Icon name={status.icon} size={14} className={status.tone} />
    <b>{step.label}</b>
    {who && who !== step.label && <span className="batch-who">{who}</span>}
    <span className="batch-state">{stateText(step, batch)}</span>
    {took && last ? <span className="small">{formatDuration(Math.max(0, took - last.started_at))}</span> : null}
    {results.map(a => <button key={a.id} type="button" className="textbtn" onClick={() => onRead(`${step.label} · ${agentName(a.agent) ?? ''}的原文`, a.result!)}>
      {results.length > 1 ? `第 ${a.attempt} 次原文` : '看原文'}</button>)}
    {differs && <button type="button" className="textbtn" onClick={() => onRead('分歧', differs)}>看分歧</button>}
    {redo && <button type="button" className="textbtn" disabled={busy} title="重新汇总一次，原来的计划卡片随之作废" onClick={() => void act(() => retryBatchStep(batch.id, step.id), '正在重新汇总')}>重做汇总</button>}
    {batchOpen(batch) && last && step.choices.map(choice => <button key={choice} type="button" className="btn tiny" disabled={busy}
      onClick={() => void act(() => chooseBatchStep(batch.id, step.id, last.attempt, choice), CHOICE_DONE[choice])}>{choiceLabel(choice, last.agent)}</button>)}
    {error && <p className="batch-error">{error}</p>}
  </li>;
}

/** One batch. A finished one starts closed; `folded` closes it whatever it is. */
export function BatchProgress({ batch, folded = false, extra }: { batch: BatchView; folded?: boolean; extra?: React.ReactNode }) {
  const [open, setOpen] = useState<boolean | null>(null);
  const [reading, setReading] = useState<{ title: string; text: string } | null>(null);
  const { busy, act } = useAct();
  const shown = open ?? (!folded && batchOpen(batch));
  const at = batch.steps.find(s => s.state === 'running') ?? batch.steps.find(s => s.state === 'waiting' || s.state === 'failed' || s.state === 'interrupted') ?? batch.steps.find(s => s.state === 'todo');
  return <div className={`batch is-${batch.status}`}>
    <div className="row wrap batch-head">
      <button type="button" className="textbtn batch-name" aria-expanded={shown} title={batch.request} onClick={() => setOpen(!shown)}>
        <Icon name={shown ? 'ChevronDown' : 'ChevronRight'} size={13} /><span className="cut">调研：{batch.request}</span></button>
      <span className="batch-state">{BATCH_STATUS[batch.status]}{!shown && at && batchOpen(batch) && ` · ${at.label}：${stateText(at, batch)}`}</span>
      {extra}
      <span className="push" />
      {batchOpen(batch) && <Sure label="取消这一批" sure="确定取消这一批" disabled={busy} onSure={() => void act(() => cancelBatch(batch.id), '这一批已取消')} />}
    </div>
    {shown && <ol className="batch-steps" aria-label="调研进度">
      {batch.steps.map(step => <Step key={step.id} step={step} batch={batch} onRead={(title, text) => setReading({ title, text })} />)}
    </ol>}
    {reading && <Reader {...reading} onClose={() => setReading(null)} />}
  </div>;
}
