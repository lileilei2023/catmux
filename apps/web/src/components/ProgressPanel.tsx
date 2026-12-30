import { useEffect, useMemo, useState } from 'react';
import type { HomeEntry, Session } from '@relay/shared';
import { getItem, listSessionRuns } from '../api/flowApi';
import { errorText } from '../api/request';
import { useRelay } from '../store/RelayContext';
import { formatAgo } from '../utils/format';
import { isLive, isSubtask } from '../utils/timeline';
import { Icon } from './Icon';
import { ItemRow } from './ItemRow';
import { RUN_STATUS, RunHeader, RunLog, RunMeta, runTitle } from './RunView';

const FINISHED_SHOWN = 8;

export const entriesOfChat = (home: HomeEntry[], session: Session) => home
  .filter(e => e.item.session_id === session.id || (session.task_id !== null && e.item.task_id === session.task_id))
  .sort((a, b) => a.item.number - b.item.number);

/** Requirements of the open chat and its subtasks, each with its whole process one click away. */
export function ProgressPanel({ session }: { session: Session }) {
  const { home, homeState, homeError, reloadHome, runs, mergeRuns, panelRunId: runId, showRun } = useRelay();
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [showDone, setShowDone] = useState(false);

  useEffect(() => { setShowDone(false); }, [session.id]);
  useEffect(() => {
    let stale = false;
    setError(null);
    listSessionRuns(session.id).then(list => { if (!stale) mergeRuns(list); }, err => { if (!stale) setError(errorText(err)); });
    return () => { stale = true; };
  }, [session.id, session.active_subagents, attempt, mergeRuns]);

  const entries = entriesOfChat(home, session);
  // Subtasks of a lane come with its requirement, also when they are older than this page.
  const lanes = [...new Map(entries.filter(e => e.group !== 'done' && e.item.task_id).map(e => [e.item.task_id, e.item.id])).values()].slice(0, 4).join();
  useEffect(() => {
    for (const id of lanes ? lanes.split(',') : []) getItem(id).then(d => mergeRuns(d.runs), () => {});
  }, [lanes, mergeRuns]);
  const open = entries.filter(e => e.group !== 'done');
  const subtasks = useMemo(() => Object.values(runs).filter(r => r.session_id === session.id && isSubtask(r))
    .sort((a, b) => Number(isLive(b)) - Number(isLive(a)) || b.started_at - a.started_at), [runs, session.id]);
  const live = subtasks.filter(isLive).length;

  if (runId) {
    const run = runs[runId];
    return <>
      <RunHeader run={run} onBack={() => showRun(null)} back="进展" />
      <RunLog key={runId} runId={runId} live={!run || isLive(run)} />
    </>;
  }
  return <>
    <section className="home-section"><h3>事项{open.length > 0 && <span>{open.length}</span>}</h3>
      {(showDone ? entries : open).map(entry => <ItemRow key={entry.item.id} entry={entry} needsYou={entry.group === 'needs_you'} />)}
      {open.length < entries.length && <button type="button" className="textbtn" aria-expanded={showDone} onClick={() => setShowDone(v => !v)}>
        {showDone ? '收起已完成的' : `已完成 ${entries.length - open.length} 项`}</button>}
      {!entries.length && (homeState === 'loading' ? <p className="small">正在读取…</p>
        : homeState === 'error' ? <div className="notice err row"><span className="grow">读取失败：{homeError}</span><button type="button" className="btn tiny" onClick={() => void reloadHome()}>重试</button></div>
        : <p className="small">这个对话还没有登记需求。直接说要改什么，就会出现在这里。</p>)}
    </section>
    <section className="home-section"><h3>子任务{live > 0 && <span>{live} 个在跑</span>}</h3>
      {subtasks.slice(0, live + FINISHED_SHOWN).map(run => {
        const status = RUN_STATUS[run.status];
        return <button key={run.id} type="button" className="item-row" aria-label={`看过程：${runTitle(run)}，${status.label}`} onClick={() => showRun(run.id)}>
          <Icon name={status.icon} size={16} className={status.tone} />
          <span className="item-main"><span className="item-title">{runTitle(run)}</span>
            <span className="item-step">{run.summary || <RunMeta run={run} /> }</span></span>
          <time>{formatAgo(run.started_at)}</time>
        </button>;
      })}
      {error ? <div className="notice err row"><span className="grow">读取失败：{error}</span><button type="button" className="btn tiny" onClick={() => setAttempt(n => n + 1)}>重试</button></div>
        : !subtasks.length && <p className="small">没有子任务。</p>}
    </section>
  </>;
}

/** One line above the chat; the details are in the side panel. */
export function ChatProgress({ session }: { session: Session }) {
  const { home, inspectorHidden, inspectorTab, setInspectorHidden, setInspectorTab } = useRelay();
  const entries = entriesOfChat(home, session);
  const open = entries.filter(e => e.group !== 'done');
  if (!open.length) return null;
  const front = open.find(e => e.group === 'needs_you') ?? open.find(e => e.item.status === 'doing') ?? open[0];
  const shown = !inspectorHidden && inspectorTab === 'progress';
  return <button type="button" className="chat-progress" aria-label="在右侧查看进展" aria-expanded={shown}
    onClick={() => { setInspectorTab('progress'); setInspectorHidden(false); }}>
    <Icon name="ListChecks" size={15} className="blue" />
    <span>{entries.length} 项需求{entries.length > open.length && `，完成 ${entries.length - open.length} 项`}</span>
    <span className="cut dim">{open.length > 1 ? `#${front.item.number} ` : ''}{front.step}</span>
    {!shown && <Icon name="ChevronRight" size={14} className="dim push" />}
  </button>;
}
