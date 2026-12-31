import { useEffect, useState } from 'react';
import type { HistoryEntry, HistoryResponse } from '@relay/shared';
import { listHistory } from '../api/flowApi';
import { errorText } from '../api/request';
import { useRelay } from '../store/RelayContext';
import { formatClockTime, formatDay } from '../utils/format';
import { Icon } from './Icon';
import type { IconName } from './icons';
import { Cautions } from './Stages';
import { costText, shortSha } from './TrainDetail';

const PAGE = 30;
const OUTCOME: Record<HistoryEntry['outcome'], { icon: IconName; tone: string; label: string }> = {
  released: { icon: 'CircleCheck', tone: 'green', label: '已发布' },
  merged: { icon: 'GitMerge', tone: 'green', label: '已合并' },
  cancelled: { icon: 'Ban', tone: 'dim', label: '已取消' },
};

function Entry({ entry, project }: { entry: HistoryEntry; project?: string }) {
  const { openItem, openTrain } = useRelay();
  const outcome = OUTCOME[entry.outcome];
  const pr = entry.pull_request;
  const several = entry.kind === 'train' || entry.items.length > 1;
  return <li className="past">
    <button type="button" className="train-head" onClick={() => (entry.kind === 'train' ? openTrain(entry.id) : openItem(entry.items[0].id))}>
      <Icon name={outcome.icon} size={16} className={outcome.tone} />
      <b className="cut">{several ? entry.title : `#${entry.items[0].number} ${entry.title}`}</b>
      {project && <span className="item-project">{project}</span>}
      <span className="small push">{outcome.label}</span>
      <time>{formatClockTime(entry.ended_at)}</time>
    </button>
    {several && <ul className="plainlist">{entry.items.map(item => <li key={item.id}>
      <button type="button" className="linkrow cut" onClick={() => openItem(item.id)}>#{item.number} {item.title}{item.status === 'cancelled' && '（已取消）'}</button></li>)}</ul>}
    <p className="small row wrap">
      {entry.note && entry.kind !== 'train' && <span>{entry.note}</span>}
      {entry.sha && <span>{entry.branch ?? '提交'} <code title={entry.sha}>{shortSha(entry.sha)}</code></span>}
      {pr && (pr.remote_url ? <a href={pr.remote_url} target="_blank" rel="noreferrer">GitHub #{pr.remote_number}</a> : <span>PR #{pr.number}</span>)}
      {costText(entry) && <span>{costText(entry)}</span>}
    </p>
    <Cautions list={entry.cautions} />
  </li>;
}

/** What was released, merged or dropped, by day. `query` finds the train a requirement or a commit went out with. */
export function HistoryList({ projectId, query, onQuery, projectName }: {
  projectId: string | null; query: string; onQuery: (text: string) => void; projectName: (id: string) => string | undefined;
}) {
  const { flowVersion } = useRelay();
  const [data, setData] = useState<HistoryResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [limit, setLimit] = useState(PAGE);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => { setLimit(PAGE); }, [projectId, query]);
  useEffect(() => { setData(null); }, [projectId]);
  useEffect(() => {
    let stale = false;
    const timer = window.setTimeout(() => {
      listHistory(projectId, query.trim(), limit).then(
        res => { if (!stale) { setData(res); setError(null); } },
        err => { if (!stale) setError(errorText(err)); });
    }, data ? 250 : 0);
    return () => { stale = true; window.clearTimeout(timer); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, query, limit, flowVersion, attempt]);

  const days = new Map<string, HistoryEntry[]>();
  for (const entry of data?.entries ?? []) {
    const day = formatDay(entry.ended_at);
    days.set(day, [...days.get(day) ?? [], entry]);
  }
  return <>
    <div className="past-search"><Icon name="Search" size={14} className="dim" />
      <input type="search" value={query} onChange={e => onQuery(e.target.value)} aria-label="搜索历史" placeholder="搜标题、#编号、PR 号或提交号" /></div>
    {error && <div className="notice err row wrap"><span className="grow">读取历史失败：{error}</span>
      <button type="button" className="btn tiny" onClick={() => setAttempt(n => n + 1)}>重试</button></div>}
    {!data && !error && <p className="small row home-wait"><Icon name="LoaderCircle" size={15} className="spin" />正在读取…</p>}
    {data && !data.entries.length && <div className="empty-state">
      <h3>{query.trim() ? '没有找到' : '还没有历史'}</h3>
      <p>{query.trim() ? '换个词，或者切到「全部项目」再搜。' : '发布、合并或取消的需求会按天记在这里。'}</p></div>}
    {[...days].map(([day, entries]) => <section key={day} className="home-section"><h3>{day}<span>{entries.length}</span></h3>
      <ul className="plainlist">{entries.map(entry => <Entry key={entry.id} entry={entry} project={projectName(entry.project_id)} />)}</ul></section>)}
    {data && data.total > data.entries.length && <button type="button" className="textbtn" onClick={() => setLimit(n => n + PAGE)}>
      再显示 {Math.min(PAGE, data.total - data.entries.length)} 条（共 {data.total} 条）</button>}
  </>;
}
