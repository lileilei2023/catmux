import { useCallback, useEffect, useState } from 'react';
import type { Departure } from '@relay/shared';
import { depart, getDeparture, skipTrainStep } from '../api/flowApi';
import { errorText } from '../api/request';
import { useRelay } from '../store/RelayContext';
import { Icon } from './Icon';
import { ManualDialog } from './TrainDetail';

export const CHECK = {
  pass: { icon: 'CircleCheck', tone: 'green', label: '通过' },
  fail: { icon: 'CircleX', tone: 'red', label: '没通过' },
  skipped: { icon: 'CircleDashed', tone: 'orange', label: '未检查' },
} as const;

/** What leaves with one click: pull requests, checks, and the command that will run. */
export function DepartureCard({ trainId, titled = true, stopped, skip, onClose }: {
  trainId: string;
  titled?: boolean;
  /** Why it stopped on the way; the same button sends it on. */
  stopped?: string | null;
  /** The step it stopped at, when it can go on without it. */
  skip?: string | null;
  onClose?: () => void;
}) {
  const { flowVersion, reloadHome, showToast, openItem, openTrain, openTrainId } = useRelay();
  const [data, setData] = useState<Departure | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [cancelling, setCancelling] = useState(false);

  const load = useCallback(async () => {
    try { setData(await getDeparture(trainId)); setError(null); } catch (err) { setError(errorText(err)); }
  }, [trainId]);
  useEffect(() => {
    const timer = window.setTimeout(() => void load(), data ? 300 : 0);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [load, flowVersion]);

  async function go() {
    setBusy(true);
    try {
      await depart(trainId);
      showToast(stopped ? '正在重试' : '已发车');
      onClose?.();
      await reloadHome();
    } catch (err) { showToast(`没有发出去：${errorText(err)}`); void load(); } finally { setBusy(false); }
  }

  async function pass() {
    setBusy(true);
    try { await skipTrainStep(trainId); showToast('已跳过，继续往下走'); await reloadHome(); } catch (err) { showToast(errorText(err)); void load(); } finally { setBusy(false); }
  }

  if (!data) return <div className="departure">
    {error
      ? <div className="row wrap"><span className="red grow">读取班车失败：{error}</span><button type="button" className="btn tiny" onClick={() => void load()}>重试</button></div>
      : <span className="small row"><Icon name="LoaderCircle" size={14} className="spin" />正在核对这趟车…</span>}
  </div>;

  const blocked = data.problems.length > 0;
  const later = data.later;
  const merged = Boolean(data.train.merged_sha);
  return <section className="departure" aria-label={`班车 ${data.train.name}`}>
    {titled && <div className="row">
      <Icon name="GitMerge" size={17} className="blue" />
      <b className="cut">{data.train.name}</b>
      {onClose && <button type="button" className="icon push" aria-label="收起" onClick={onClose}><Icon name="X" size={15} /></button>}
    </div>}
    {stopped && <div className="notice err">{stopped}</div>}
    {!stopped && data.asks_because && data.asks_because.length > 0 && <div className="notice warn"><b>P00 没有自动上线，要你看一下</b>{data.asks_because.map(x => <span key={x}>{x}</span>)}</div>}
    <ul className="plainlist">
      {data.pull_requests.filter(pr => pr.kind === 'lane').map(pr => {
        const own = data.items.filter(item => item.task_id === pr.task_id);
        return <li key={pr.id} className="row">
          <Icon name="GitPullRequest" size={14} className="dim" />
          {own[0]
            ? <button type="button" className="linkrow cut" onClick={() => openItem(own[0].id)}>{pr.title}</button>
            : <span className="cut">{pr.title}</span>}
          {pr.remote_url
            ? <a className="small push" href={pr.remote_url} target="_blank" rel="noreferrer">PR #{pr.remote_number}</a>
            : <span className="small push">PR #{pr.number}</span>}
        </li>;
      })}
      {!data.pull_requests.length && data.items.map(item => <li key={item.id} className="row">
        <Icon name="CircleDashed" size={14} className="dim" />
        <button type="button" className="linkrow cut" onClick={() => openItem(item.id)}>#{item.number} {item.title}</button>
      </li>)}
      {!data.pull_requests.length && !data.items.length && <li className="small">车上还没有东西</li>}
    </ul>
    {later.length > 0 && <div className="small">还没做完，会坐下一班：{later.map(x => x.title).join('、')}</div>}
    {data.others.length > 0 && <div className="notice warn">
      <b>还会带上 {data.others.length} 个不是 Saidone 开的 PR</b>
      {data.others.map(pr => <a key={pr.number} className="cut" href={pr.url} target="_blank" rel="noreferrer">#{pr.number} {pr.title}</a>)}
    </div>}
    <div className="row wrap checks">
      {data.checks.map(check => <span key={check.label} className="row">
        <Icon name={CHECK[check.status].icon} size={14} className={CHECK[check.status].tone} />{check.label}：{CHECK[check.status].label}
      </span>)}
      {!data.checks.length && <span className="row orange"><Icon name="CircleDashed" size={14} />没有检查命令，未检查</span>}
    </div>
    <div className="small">
      {merged ? <>已经合进 <code>{data.target_branch}</code></> : <>发车后{data.github ? '' : '在本地'}合进 <code>{data.target_branch}</code></>}
      {data.release_command ? <>，{merged ? '发车后' : '再'}运行 <code>{data.release_command}</code></> : '，不运行发布命令'}
    </div>
    {blocked && <div className="notice err"><b>现在还不能发车</b>{data.problems.map(p => <span key={p}>{p}</span>)}</div>}
    <div className="row wrap">
      <button type="button" className="btn primary" disabled={busy || blocked} onClick={() => void go()}>
        <Icon name={busy ? 'LoaderCircle' : 'Play'} size={14} className={busy ? 'spin' : ''} />{busy ? '请稍等…' : stopped ? '重试' : '发车'}
      </button>
      {stopped && skip && <button type="button" className="btn" disabled={busy} onClick={() => void pass()}>跳过「{skip}」，继续</button>}
      {blocked && <button type="button" className="btn" onClick={() => void load()}>重新核对</button>}
      {openTrainId !== trainId && <button type="button" className="btn" onClick={() => openTrain(trainId)}>看这趟车的经过</button>}
      {!merged && openTrainId !== trainId && <button type="button" className="textbtn red" disabled={busy} onClick={() => setCancelling(true)}>取消整趟班车</button>}
    </div>
    {cancelling && <ManualDialog trainId={trainId} branch={data.target_branch} on={{ kind: 'cancel' }} onClose={() => setCancelling(false)} onDone={() => { setCancelling(false); void reloadHome(); }} />}
  </section>;
}
