import { useEffect, useMemo, useState } from 'react';
import type { HomeEntry, Session } from '@relay/shared';
import { getItem } from '../api/flowApi';
import { errorText } from '../api/request';
import { BesideChat, useRelay } from '../store/RelayContext';
import { formatAgo } from '../utils/format';
import { groupHome, needsAbout, needTrain, statusGroups } from '../utils/home';
import { isLive, isSubtask } from '../utils/timeline';
import { Icon } from './Icon';
import { ItemDetail } from './ItemDetail';
import { ItemRow } from './ItemRow';
import { Way } from './Stages';
import { statusForRun, RunHeader, RunLog, RunMeta, runTitle } from './RunView';
import { TrainDetail } from './TrainDetail';

const FINISHED_SHOWN = 8;

export const entriesOfChat = (home: HomeEntry[], session: Session) => home
  .filter(e => e.item.session_id === session.id || (session.task_id !== null && e.item.task_id === session.task_id))
  .sort((a, b) => a.item.number - b.item.number);

const SCOPE_KEY = 'relay_progress_scope';
const CLOSED_SHOWN = 3;

/** Requirements by what they wait for, and the chat's subtasks; each opens here, beside the chat. */
export function ProgressPanel({ session }: { session: Session }) {
  const { runs, panelRunId: runId, showRun, panelTrail } = useRelay();
  const detail = panelTrail.at(-1);
  const behind = (kind?: 'item' | 'train') => (kind ? `返回${kind === 'item' ? '事项' : '班车'}` : '进展');
  if (runId) {
    const run = runs[runId];
    return <>
      <RunHeader run={run} onBack={() => showRun(null)} back={behind(detail?.kind)} />
      <RunLog key={runId} runId={runId} live={!run || isLive(run)} />
    </>;
  }
  const back = behind(panelTrail.at(-2)?.kind);
  return <BesideChat>
    {detail?.kind === 'item' ? <ItemDetail key={detail.id} itemId={detail.id} back={back} />
      : detail ? <TrainDetail key={detail.id} trainId={detail.id} back={back} />
      : <Overview session={session} />}
  </BesideChat>;
}

function Overview({ session }: { session: Session }) {
  const { home, homeState, homeError, needsYou, openTrain, reloadHome, runs, mergeRuns, loadSessionRuns, showRun } = useRelay();
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [showClosed, setShowClosed] = useState(false);
  const [whole, setWhole] = useState(() => { try { return localStorage.getItem(SCOPE_KEY) === 'project'; } catch { return false; } });
  const pick = (project: boolean) => { setWhole(project); try { localStorage.setItem(SCOPE_KEY, project ? 'project' : 'chat'); } catch { /* not kept */ } };

  useEffect(() => { setShowClosed(false); }, [session.id, whole]);
  useEffect(() => {
    let stale = false;
    setError(null);
    loadSessionRuns(session.id).catch(err => { if (!stale) setError(errorText(err)); });
    return () => { stale = true; };
  }, [session.id, session.active_subagents, attempt, loadSessionRuns]);

  const mine = entriesOfChat(home, session);
  // Subtasks of a lane come with its requirement, also when they are older than this page.
  const lanes = [...new Map(mine.filter(e => e.group !== 'done' && e.item.task_id).map(e => [e.item.task_id, e.item.id])).values()].slice(0, 4).join();
  useEffect(() => {
    for (const id of lanes ? lanes.split(',') : []) getItem(id).then(d => mergeRuns(d.runs), () => {});
  }, [lanes, mergeRuns]);
  const entries = whole ? home.filter(e => e.item.project_id === session.project_id) : mine;
  const groups = statusGroups(groupHome(entries, needsAbout(entries, needsYou)));
  const subtasks = useMemo(() => Object.values(runs).filter(r => r.session_id === session.id && isSubtask(r))
    .sort((a, b) => Number(isLive(b)) - Number(isLive(a)) || b.started_at - a.started_at), [runs, session.id]);
  const live = subtasks.filter(isLive).length;

  return <>
    <div className="segment panel-scope" role="group" aria-label="显示范围">
      <button type="button" aria-pressed={!whole} onClick={() => pick(false)}>本对话</button>
      <button type="button" aria-pressed={whole} onClick={() => pick(true)}>整个项目</button>
    </div>
    {groups.map(({ key, title, entries: list, trains }) => {
      const folded = key === 'done' && !showClosed ? list.slice(CLOSED_SHOWN) : [];
      return <section key={key} className="home-section" aria-label={title}><h3>{title}<span>{list.length + trains.length}</span></h3>
        {trains.map(need => <button key={need.id} type="button" className="item-row" onClick={() => openTrain(needTrain(need)!)}>
          <i className="st st-blocked" aria-hidden="true" />
          <span className="item-main"><span className="item-title">{need.title}</span></span>
          <time>{formatAgo(need.created_at)}</time>
        </button>)}
        {list.slice(0, list.length - folded.length).map(entry => <ItemRow key={entry.item.id} entry={entry} needsYou={key === 'needs'} />)}
        {key === 'done' && list.length > CLOSED_SHOWN && <button type="button" className="textbtn" aria-expanded={showClosed} onClick={() => setShowClosed(v => !v)}>
          {showClosed ? '收起' : `再显示 ${folded.length} 项`}</button>}
      </section>;
    })}
    {!groups.length && (homeState === 'loading' ? <p className="small">正在读取…</p>
      : homeState === 'error' ? <div className="notice err row"><span className="grow">读取失败：{homeError}</span><button type="button" className="btn tiny" onClick={() => void reloadHome()}>重试</button></div>
      : <p className="small">{whole ? '这个项目还没有登记需求。' : '这个对话还没有登记需求。直接说要改什么，就会出现在这里。'}</p>)}
    {!whole && <section className="home-section"><h3>子任务{live > 0 && <span>{live} 个在跑</span>}</h3>
      {subtasks.slice(0, live + FINISHED_SHOWN).map(run => {
        const status = statusForRun(run);
        return <button key={run.id} type="button" className="item-row" aria-label={`看过程：${runTitle(run)}，${status.label}`} onClick={() => showRun(run.id)}>
          <Icon name={status.icon} size={16} className={status.tone} />
          <span className="item-main"><span className="item-title">{runTitle(run)}</span>
            <span className="item-step">{run.summary || <RunMeta run={run} /> }</span></span>
          <time>{formatAgo(run.started_at)}</time>
        </button>;
      })}
      {error ? <div className="notice err row"><span className="grow">读取失败：{error}</span><button type="button" className="btn tiny" onClick={() => setAttempt(n => n + 1)}>重试</button></div>
        : !subtasks.length && <p className="small">没有子任务。</p>}
    </section>}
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
    <Way stages={front.stages} />
    {!shown && <Icon name="ChevronRight" size={14} className="dim push" />}
  </button>;
}
