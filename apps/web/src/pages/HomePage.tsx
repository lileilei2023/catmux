import { useEffect, useMemo, useState, type ReactNode } from 'react';
import type { NeedsYouItem, TrainView } from '@relay/shared';
import { listOpenTrains, listTrains } from '../api/flowApi';
import { HistoryList } from '../components/HistoryList';
import { Icon } from '../components/Icon';
import { ItemRow } from '../components/ItemRow';
import { NewerPipelines } from '../components/NewerPipeline';
import { NeedCard, StuckLane } from '../components/NeedCard';
import { Pool } from '../components/Pool';
import { BatchProgress, useBatches } from '../components/pipeline/BatchProgress';
import { TrainCard } from '../components/TrainCard';
import { useRelay } from '../store/RelayContext';
import { formatAgo } from '../utils/format';
import { groupHome, needScope, needTrain, type NeedBlock } from '../utils/home';

const DONE_SHOWN = 3;

/** Kept over a visit to a requirement or a train. */
let kept: { all: boolean; view: 'now' | 'history'; query: string } = { all: false, view: 'now', query: '' };

function Section({ title, count, children }: { title: string; count: number; children: ReactNode }) {
  return <section className="home-section">
    <h3>{title}<span>{count}</span></h3>
    {children}
  </section>;
}

function NeedSection({ blocks, projectName, trainProject, chatName }: {
  blocks: NeedBlock[]; trainProject: (trainId: string) => string | undefined; projectName: (id: string | null) => string | undefined; chatName: (id: string) => string | undefined;
}) {
  const { openTrain } = useRelay();
  return <>{blocks.map(({ key, need, entries }) => {
    const trainId = need && needScope(need) === 'train' ? needTrain(need) : null;
    const lane = trainId ? null : entries;   // the card lists what is on board
    const first = entries[0]?.item;
    return <div key={key} className="need-block">
      {lane && lane.length > 0
        ? lane.map(entry => <ItemRow key={entry.item.id} entry={entry} needsYou project={projectName(entry.item.project_id)} />)
        : need && <div className="item-row is-static">
          <i className="st st-blocked" aria-hidden="true" />
          <span className="item-main">
            {trainId ? <button type="button" className="linkrow item-title" title={need.title} onClick={() => openTrain(trainId)}>{need.title}</button>
              : <span className="item-title" title={need.title}>{need.title}</span>}
            {trainId && trainProject(trainId) && <span className="item-step"><span className="item-project">{trainProject(trainId)}</span></span>}
            {needScope(need) === 'chat' && <span className="item-step">{chatName(need.session_id)}</span>}
          </span>
          <time>{formatAgo(need.created_at)}</time>
        </div>}
      {need ? <NeedCard need={need} /> : <StuckLane taskId={first?.task_id ?? null} sessionId={first?.session_id ?? null} note={first?.note ?? null} />}
    </div>;
  })}</>;
}

/** Everything under way, by what it waits for. */
export function HomePage() {
  const { home, homeState, homeError, reloadHome, needsYou, sessions, projects, activeProject, flowVersion,
    setProjectModalOpen, openSettings, selectSession, notifPermission, requestDesktopNotification } = useRelay();
  const [{ all, view, query }, setShown] = useState(kept);
  const show = (patch: Partial<typeof kept>) => setShown(prev => (kept = { ...prev, ...patch }));
  const [open, setOpen] = useState<TrainView[]>([]);
  const [trains, setTrains] = useState<Record<string, { name: string; project_id: string }>>({});

  const trainKey = needsYou.filter(n => n.status === 'pending').map(needTrain).join() + home.map(e => e.item.train_id).join();
  useEffect(() => {
    let stale = false;
    listTrains().then(list => { if (!stale) setTrains(Object.fromEntries(list.map(t => [t.id, t]))); }, () => {});
    return () => { stale = true; };
  }, [trainKey, flowVersion]);

  useEffect(() => {
    let stale = false;
    const timer = window.setTimeout(() => { listOpenTrains().then(list => { if (!stale) setOpen(list); }, () => {}); }, flowVersion ? 300 : 0);
    return () => { stale = true; window.clearTimeout(timer); };
  }, [flowVersion]);

  const projectId = activeProject?.id ?? null;
  const sessionById = useMemo(() => new Map(sessions.map(s => [s.id, s])), [sessions]);
  const groups = useMemo(() => {
    const projectOf = (need: NeedsYouItem): string | null => {
      const trainId = needTrain(need);
      return sessionById.get(need.session_id)?.project_id ?? (trainId ? trains[trainId]?.project_id : undefined)
        ?? (typeof need.payload?.projectId === 'string' ? need.payload.projectId : null);
    };
    const mine = (id: string | null) => all || id === null || id === projectId;
    return groupHome(home.filter(e => mine(e.item.project_id)), needsYou.filter(n => mine(projectOf(n))));
  }, [home, needsYou, sessionById, trains, all, projectId]);

  const batches = useBatches({ open: true }).filter(b => all || b.project_id === projectId);
  const projectName = (id: string | null) => (all && projects.length > 1 ? projects.find(p => p.id === id)?.name : undefined);
  const empty = !groups.needs.length && !groups.active.length && !groups.ready.length && !groups.done.length && !groups.todo.length && !batches.length;
  // A train that asks something stands under "needs you" already, with all it carries.
  const asking = new Set(groups.needs.map(b => b.need && needScope(b.need) === 'train' ? needTrain(b.need) : null));
  const underWay = open.filter(v => (all || v.train.project_id === projectId) && !asking.has(v.train.id));
  // What is being built for a train is listed on its card.
  const active = groups.active.filter(e => !underWay.some(v => v.train.id === e.item.train_id));
  const byItem = new Map(home.map(e => [e.item.id, e]));
  const loose = groups.ready.filter(e => !e.item.train_id || (!asking.has(e.item.train_id) && !underWay.some(v => v.train.id === e.item.train_id)));
  const carried = loose.filter(e => e.carried); const own = loose.filter(e => !e.carried);

  if (!activeProject) return <section className="page"><div className="pageinner narrow"><div className="empty-state">
    <h3>先添加一个项目</h3>
    <p>选好代码仓库，就可以在这里记需求、看进展。</p>
    <button type="button" className="btn primary" onClick={() => setProjectModalOpen(true)}>添加项目</button>
  </div></div></section>;

  return <section className="page"><div className="pageinner narrow">
    <div className="row home-head">
      <div className="segment" role="group" aria-label="显示范围">
        <button type="button" aria-pressed={!all} onClick={() => show({ all: false })}><span className="cut">{activeProject.name}</span></button>
        <button type="button" aria-pressed={all} onClick={() => show({ all: true })}>全部项目</button>
      </div>
      <div className="segment" role="group" aria-label="看什么">
        <button type="button" aria-pressed={view === 'now'} onClick={() => show({ view: 'now' })}>进展</button>
        <button type="button" aria-pressed={view === 'history'} onClick={() => show({ view: 'history' })}>历史</button>
      </div>
      {notifPermission === 'default' && <button type="button" className="textbtn push" onClick={() => void requestDesktopNotification()}>
        <Icon name="Bell" size={14} />需要我时提醒</button>}
    </div>

    {view === 'history' ? <HistoryList projectId={all ? null : activeProject.id} query={query} onQuery={text => show({ query: text })} projectName={projectName} /> : <>
    {groups.needs.length > 0 && <Section title="需要你" count={groups.needs.length}>
      <NeedSection blocks={groups.needs} projectName={projectName} trainProject={id => projectName(trains[id]?.project_id ?? null)} chatName={id => sessionById.get(id)?.title} />
    </Section>}
    {batches.length > 0 && <Section title="拆需求前" count={batches.length}>
      <div className="batch-home">{batches.map(b => <BatchProgress key={b.id} batch={b} extra={<>
        {projectName(b.project_id) && <span className="item-project">{projectName(b.project_id)}</span>}
        {b.session_id && sessionById.has(b.session_id) && <button type="button" className="textbtn" onClick={() => selectSession(b.session_id!, true)}>打开对话</button>}
      </>} />)}</div>
    </Section>}
    <Pool todo={groups.todo} projectName={projectName} />

    {!activeProject.config.commandsReviewed && homeState === 'ready' && <div className="notice row wrap">
      <span className="grow">「{activeProject.name}」还没确认检查和发布命令，确认前改动不会被检查。</span>
      <button type="button" className="btn tiny" onClick={() => openSettings('project')}>去确认</button>
    </div>}
    {homeState === 'ready' && homeError && <div className="notice err row wrap">
      <span className="grow">没能刷新，下面可能不是最新的：{homeError}</span>
      <button type="button" className="btn tiny" onClick={() => void reloadHome()}>刷新</button>
    </div>}

    {homeState === 'loading' && !groups.needs.length && <p className="small row home-wait"><Icon name="LoaderCircle" size={15} className="spin" />正在读取…</p>}
    {homeState === 'error' && <div className="empty-state">
      <h3>读不到进展</h3><p>{homeError}</p>
      <button type="button" className="btn primary" onClick={() => void reloadHome()}>重试</button>
    </div>}

    <NewerPipelines entries={[...groups.active, ...loose]} projectName={projectName} />
    {active.length > 0 && <Section title="进行中" count={active.length}>
      {active.map(e => <ItemRow key={e.item.id} entry={e} project={projectName(e.item.project_id)} />)}
    </Section>}
    {underWay.length > 0 && <Section title="班车" count={underWay.length}>
      {underWay.map(v => <TrainCard key={v.train.id} view={v} entries={byItem} project={projectName(v.train.project_id)} />)}
    </Section>}
    {carried.length > 0 && <Section title="已并进别的 PR，等它合并" count={carried.length}>
      {carried.map(e => <ItemRow key={e.item.id} entry={e} project={projectName(e.item.project_id)} />)}
    </Section>}
    {own.length > 0 && <Section title="改好了，等你合并" count={own.length}>
      {own.map(e => <ItemRow key={e.item.id} entry={e} project={projectName(e.item.project_id)} />)}
    </Section>}
    {groups.done.length > 0 && <Section title="已完成" count={groups.done.length}>
      {groups.done.slice(0, DONE_SHOWN).map(e => <ItemRow key={e.item.id} entry={e} project={projectName(e.item.project_id)} />)}
      {groups.done.length > DONE_SHOWN && <button type="button" className="textbtn more" onClick={() => show({ view: 'history' })}>看全部历史</button>}
    </Section>}

    {homeState === 'ready' && empty && <div className="empty-state">
      <h3>还没有事项</h3>
      <p>在上面记一条，或者直接在对话里说需求，Saidone 会自动登记到这里。</p>
    </div>}
    </>}
  </div></section>;
}
