import { useCallback, useEffect, useState } from 'react';
import type { TrainDetail as Detail, TrainLane, TrainManual } from '@relay/shared';
import { apiClient } from '../api/client';
import { depart, getTrain } from '../api/flowApi';
import { errorText } from '../api/request';
import { useRelay } from '../store/RelayContext';
import { formatDuration, formatTokens, formatWhen } from '../utils/format';
import { buildTrainTimeline } from '../utils/timeline';
import { CHECK } from './DepartureCard';
import { Icon } from './Icon';
import type { IconName } from './icons';
import { Overlay, PullRequestRow, Row } from './ItemDetail';
import { ItemStatusIcon } from './ItemRow';
import { agentText } from './RunView';
import { NeedCard } from './NeedCard';
import { Cautions, Stages } from './Stages';

export const PHASE: Record<Detail['phase'], { icon: IconName; tone: string }> = {
  boarding: { icon: 'CircleDashed', tone: 'blue' },
  asking: { icon: 'CircleAlert', tone: 'orange' },
  stuck: { icon: 'CirclePause', tone: 'orange' },
  moving: { icon: 'LoaderCircle', tone: 'blue spin' },
  done: { icon: 'CircleCheck', tone: 'green' },
  cancelled: { icon: 'Ban', tone: 'dim' },
};

const LANE_STATE: Record<TrainLane['state'], { label: string; cls: string }> = {
  aboard: { label: '已上车', cls: 'green' }, building: { label: '还在做', cls: 'blue' },
  stopped: { label: '停下了', cls: 'orange' }, left: { label: '没赶上这趟', cls: '' },
};

export const costText = (x: { cost_usd: number | null; tokens: number }) =>
  !x.tokens ? null : x.cost_usd === null ? `${formatTokens(x.tokens)} token` : `约 $${x.cost_usd.toFixed(2)}`;

export const shortSha = (sha: string) => sha.slice(0, 7);

type Manual = { kind: 'eject' | 'cancel'; taskId?: string };

const MANUAL: Record<Manual['kind'], { title: string; confirm: string; done: string; text: (branch: string) => string }> = {
  eject: { title: '移出这条 lane？', confirm: '移出', done: '已移出，班车会重新检查',
    text: () => '班车分支上会去掉它的改动，其他 lane 不受影响。移出后班车要重新检查，并重新等你确认发车。它的代码会留着，之后可以再上车。' },
  cancel: { title: '取消整趟班车？', confirm: '取消班车', done: '班车已取消',
    text: branch => `不会合进 ${branch}，没合并的班车 PR 会关闭，分支留着。车上的需求可以之后再上别的班车。` },
};

/** Says what will be affected before anything is done, and why not when it cannot be. */
function ManualDialog({ trainId, branch, on, onClose, onDone }: { trainId: string; branch: string; on: Manual; onClose: () => void; onDone: () => void }) {
  const { showToast } = useRelay();
  const [plan, setPlan] = useState<TrainManual | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const info = MANUAL[on.kind];
  useEffect(() => { apiClient.getTrainManual(trainId).then(setPlan, err => setError(errorText(err))); }, [trainId]);

  const lanes = plan?.lanes.filter(x => !on.taskId || x.task_id === on.taskId) ?? [];
  const problem = plan && (plan.fixed ?? (on.taskId && !lanes.length ? '这条 lane 已经不在车上了' : null));
  async function go() {
    setBusy(true); setError(null);
    try {
      await (on.kind === 'eject' ? apiClient.ejectLane(trainId, on.taskId!) : apiClient.cancelTrain(trainId));
      showToast(info.done);
      onDone();
    } catch (err) { setError(errorText(err)); setBusy(false); }
  }
  return <Overlay title={info.title} onClose={() => { if (!busy) onClose(); }}><div className="stack">
    {!plan && !error && <p className="small">正在读取…</p>}
    {problem && <p className="notice">{problem}</p>}
    {plan && !problem && <>
      <p>{info.text(branch)}</p>
      <div><b>受影响的需求</b>
        <ul className="plainlist">{lanes.flatMap(lane => lane.items).map(item => <li key={item.id}>#{item.number} {item.title}</li>)}</ul>
        {!lanes.some(x => x.items.length) && <p className="small">还没有需求上车</p>}</div>
    </>}
    {error && <p className="notice err" role="alert">{error}</p>}
    <div className="actions">
      <button type="button" className="btn" disabled={busy} onClick={onClose}>返回</button>
      {plan && !problem && <button type="button" className="btn danger-solid" disabled={busy} onClick={() => void go()}>{busy ? '处理中…' : info.confirm}</button>}
    </div>
  </div></Overlay>;
}

function Lane({ lane, only, cancelled, onChanged, onEject }: { lane: TrainLane; only: boolean; cancelled: boolean; onChanged: () => void; onEject?: () => void }) {
  const { openItem, openRun, selectSession, sessions } = useRelay();
  const { builder } = lane;
  const state = cancelled ? { label: '随班车取消', cls: '' } : LANE_STATE[lane.state];
  return <li className="train-lane">
    <div className="row wrap">
      <b>{only ? '改动' : `lane ${lane.key}`}</b>
      <span className={`tag ${state.cls}`}>{state.label}</span>
      <Stages stages={lane.stages} small />
      {lane.session_id && sessions.some(s => s.id === lane.session_id) &&
        <button type="button" className="textbtn push" onClick={() => selectSession(lane.session_id!, true)}>打开对话</button>}
      {lane.state === 'aboard' && onEject && <button type="button" className="textbtn red" onClick={onEject}>移出</button>}
    </div>
    {builder && <p className="small row wrap">{[agentText(builder.agent, builder.model), costText(builder)].filter(Boolean).join(' · ')}
      {builder.run_id && <button type="button" className="textbtn" onClick={() => openRun(builder.run_id!)}>看过程</button>}</p>}
    {lane.items.map(item => <button key={item.id} type="button" className="item-row" onClick={() => openItem(item.id)}>
      <ItemStatusIcon status={item.status} />
      <span className="item-no">#{item.number}</span>
      <span className="item-main"><span className="item-title" title={item.title}>{item.title}</span></span>
    </button>)}
    {lane.pull_request && <ul className="products"><PullRequestRow pr={lane.pull_request} onChanged={onChanged} /></ul>}
  </li>;
}

/** One train from its first lane to its release: where it is, what is on it, and everything that happened. */
export function TrainDetail({ trainId, back }: { trainId: string; back: string }) {
  const { closeDetail, flowVersion, mergeRuns, openPromptDialog, projects, needsYou, reloadHome, showToast } = useRelay();
  const [detail, setDetail] = useState<Detail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [manual, setManual] = useState<Manual | null>(null);

  const load = useCallback(async () => {
    try {
      const next = await getTrain(trainId);
      setDetail(next);
      setError(null);
      mergeRuns(next.runs);
    } catch (err) { setError(errorText(err)); }
  }, [trainId, mergeRuns]);
  useEffect(() => {
    const timer = window.setTimeout(() => void load(), flowVersion ? 250 : 0);
    return () => window.clearTimeout(timer);
  }, [load, flowVersion]);

  const backlink = <button type="button" className="backlink" onClick={closeDetail}><Icon name="ArrowLeft" size={15} />{back}</button>;
  if (!detail || detail.train.id !== trainId) return <section className="page"><div className="pageinner narrow">
    {backlink}
    {error ? <div className="empty-state"><h3>打不开这趟班车</h3><p>{error}</p>
      <button type="button" className="btn primary" onClick={() => void load()}>重试</button></div>
      : <p className="small row home-wait"><Icon name="LoaderCircle" size={15} className="spin" />正在读取…</p>}
  </div></section>;

  const { train, lanes, usage } = detail;
  const phase = PHASE[detail.phase];
  const project = projects.find(p => p.id === train.project_id);
  const needs = detail.needs.map(n => needsYou.find(x => x.id === n.id) ?? n).filter(n => n.status === 'pending');
  const count = lanes.reduce((n, lane) => n + lane.items.length, 0);
  const over = detail.phase === 'done' || detail.phase === 'cancelled';
  const open = !over && !train.merged_sha;
  const facts = [
    project?.name, `流水线「${detail.pipeline}」`, `${formatWhen(train.created_at)} 开始`,
    detail.ended_at && `历时 ${formatDuration(detail.ended_at - train.created_at)}`, costText(usage),
  ].filter(Boolean).join(' · ');

  return <section className="page"><div className="pageinner narrow">
    <header className="detail-head">
      {backlink}
      <h2>{train.name}</h2>
      <div className="row wrap"><span className="row state"><Icon name={phase.icon} size={16} className={phase.tone} />{detail.step}</span>
        {detail.timed && <button type="button" className="btn tiny" onClick={() => openPromptDialog({ mode: 'confirm', title: '现在就发这趟车？', confirmLabel: '发车',
          description: '不等发车时间，按流水线检查、合并和发布。', onConfirm: async () => { try { await depart(trainId); showToast('已发车'); await load(); } catch (err) { showToast(errorText(err)); } } })}>现在就发</button>}</div>
      <p className="small">{facts}</p>
    </header>

    {error && <div className="notice err row"><span className="grow">没能刷新：{error}</span><button type="button" className="btn tiny" onClick={() => void load()}>重试</button></div>}
    <div className="train-way"><Stages stages={detail.stages} /><Cautions list={detail.cautions} /></div>
    {needs.map(need => <div key={need.id} className="need-block is-own"><b className="need-title">{need.title}</b><NeedCard need={need} /></div>)}

    <section className="home-section"><h3>车上的需求<span>{count}</span></h3>
      {lanes.length ? <ul className="plainlist">{lanes.map(lane => <Lane key={lane.task_id} lane={lane} only={lanes.length === 1} cancelled={detail.phase === 'cancelled'} onChanged={() => void load()}
        {...(open ? { onEject: () => setManual({ kind: 'eject', taskId: lane.task_id }) } : {})} />)}</ul>
        : <p className="small">还没有东西上车。</p>}
      {open && <button type="button" className="textbtn red" onClick={() => setManual({ kind: 'cancel' })}>取消整趟班车</button>}
      {train.merged_sha && !over && <p className="small">已经合进 {train.base_branch}，不能再移出或取消。</p>}
    </section>
    {manual && <ManualDialog trainId={trainId} branch={train.base_branch} on={manual} onClose={() => setManual(null)} onDone={() => { setManual(null); void load(); void reloadHome(); }} />}

    <section className="home-section"><h3>结果</h3>
      <dl className="facts">
        <dt>检查</dt><dd className="row wrap">{detail.checks.map(check => <span key={check.label} className="row">
          <Icon name={CHECK[check.status].icon} size={14} className={CHECK[check.status].tone} />{check.label}：{CHECK[check.status].label}</span>)}
          {!detail.checks.length && '还没有检查过'}</dd>
        <dt>合并</dt><dd>{train.merged_sha ? <>已合进 <code>{train.base_branch}</code>，提交 <code title={train.merged_sha}>{shortSha(train.merged_sha)}</code></>
          : detail.phase === 'done' || detail.phase === 'cancelled' ? '没有经 Relay 合并' : <>会合进 <code>{train.base_branch}</code></>}</dd>
        <dt>发布</dt><dd>{train.released_at ? <>{formatWhen(train.released_at)} 发布{detail.release_command && <>，运行了 <code>{detail.release_command}</code></>}</>
          : detail.phase === 'done' ? '没有运行发布命令' : detail.release_command ? <>会运行 <code>{detail.release_command}</code></> : '不运行发布命令'}</dd>
      </dl>
      {detail.pull_request && <ul className="products"><PullRequestRow pr={detail.pull_request} onChanged={() => void load()} /></ul>}
    </section>

    <section className="home-section"><h3>经过</h3>
      <ol className="timeline">{buildTrainTimeline(detail).map(row => <Row key={row.key} row={row} />)}</ol>
    </section>
  </div></section>;
}
