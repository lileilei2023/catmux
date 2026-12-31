import { useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import type { NeedsYouItem, TrainView } from '@relay/shared';
import { createItem, importIssues, listOpenTrains, listTrains, startItems } from '../api/flowApi';
import { errorText } from '../api/request';
import { HistoryList } from '../components/HistoryList';
import { Icon } from '../components/Icon';
import { ItemRow } from '../components/ItemRow';
import { NeedCard, StuckLane } from '../components/NeedCard';
import { TrainCard } from '../components/TrainCard';
import { useRelay } from '../store/RelayContext';
import { formatAgo } from '../utils/format';
import { groupHome, needScope, needTrain, splitIntake, type NeedBlock } from '../utils/home';

const DONE_SHOWN = 3;

/** Kept over a visit to a requirement or a train. */
let kept: { all: boolean; view: 'now' | 'history'; query: string } = { all: false, view: 'now', query: '' };

function Section({ title, count, children }: { title: string; count: number; children: ReactNode }) {
  return <section className="home-section">
    <h3>{title}<span>{count}</span></h3>
    {children}
  </section>;
}

/** Write requirements down, pick some, start them together. */
function Intake({ todo }: { todo: ReturnType<typeof groupHome>['todo'] }) {
  const { activeProject, activeSession, reloadHome, openPromptDialog, showToast } = useRelay();
  const [text, setText] = useState('');
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [here, setHere] = useState(false);
  const [busy, setBusy] = useState<'add' | 'start' | 'import' | null>(null);
  const box = useRef<HTMLTextAreaElement>(null);
  const project = activeProject!;
  const lines = splitIntake(text);
  const ids = todo.filter(e => e.item.project_id === project.id && picked.has(e.item.id)).map(e => e.item.id);
  // Requirements from one chat go on in it.
  const home = new Set(todo.filter(e => ids.includes(e.item.id)).map(e => e.item.session_id));
  const canUseChat = !(home.size === 1 && !home.has(null)) && activeSession && activeSession.project_id === project.id && !activeSession.archived && (activeSession.agent_cli ?? 'claude') === 'claude';

  useEffect(() => {
    if (!box.current) return;
    box.current.style.height = 'auto';
    box.current.style.height = `${Math.min(box.current.scrollHeight + 2, 180)}px`;
  }, [text]);

  async function run(kind: NonNullable<typeof busy>, work: () => Promise<void>) {
    if (busy) return;
    setBusy(kind);
    try { await work(); } catch (err) { showToast(errorText(err)); } finally { setBusy(null); void reloadHome(); }
  }
  const add = (e?: FormEvent) => {
    e?.preventDefault();
    if (!lines.length) return;
    void run('add', async () => {
      const left = [...lines];
      try {
        while (left.length) { await createItem(project.id, left[0]); left.shift(); }
      } finally { setText(left.join('\n')); }   // what failed stays in the box
      box.current?.focus();
    });
  };

  return <div className="intake">
    <form className="intake-box" onSubmit={add}>
      <textarea ref={box} rows={1} value={text} onChange={e => setText(e.target.value)} aria-label="登记需求"
        placeholder="记一条需求，回车登记"
        onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) add(e); }} />
      <button type="submit" className="btn primary" disabled={!lines.length || busy !== null}>
        {busy === 'add' ? '登记中…' : lines.length > 1 ? `登记 ${lines.length} 条` : '登记'}
      </button>
    </form>
    {todo.length > 0 && <ul className="intake-list" aria-label="还没开始的需求">
      {todo.map(entry => <li key={entry.item.id}>
        {entry.item.project_id === project.id && <input type="checkbox" aria-label={`选中 #${entry.item.number} ${entry.item.title}`}
          checked={picked.has(entry.item.id)} onChange={e => setPicked(prev => {
            const next = new Set(prev);
            if (e.target.checked) next.add(entry.item.id); else next.delete(entry.item.id);
            return next;
          })} />}
        <ItemRow entry={entry} />
      </li>)}
    </ul>}
    <div className="row wrap intake-foot">
      {todo.length > 0 && <>
        {!ids.length ? <span className="small intake-hint">勾选后可以一起开始</span> : <button type="button" className="btn primary" disabled={busy !== null}
          onClick={() => void run('start', async () => {
            await startItems(ids, here && canUseChat ? activeSession.id : undefined);
            setPicked(new Set());
            showToast(`已开始 ${ids.length} 项`);
          })}>
          <Icon name={busy === 'start' ? 'LoaderCircle' : 'Play'} size={13} className={busy === 'start' ? 'spin' : ''} />
          {`开始这 ${ids.length} 项`}
        </button>}
        {ids.length > 0 && canUseChat && <select aria-label="在哪里做" value={here ? 'here' : 'new'} onChange={e => setHere(e.target.value === 'here')}>
          <option value="new">在新对话里做</option>
          <option value="here">接着「{activeSession.title.slice(0, 18)}」做</option>
        </select>}
      </>}
      <button type="button" className="textbtn push" disabled={busy !== null} onClick={() => openPromptDialog({
        title: '从 GitHub Issue 导入', description: '导入还开着的 Issue，已经导入过的会跳过。', placeholder: '只要某个标签的，填标签名；留空导入全部',
        confirmLabel: '导入',
        onConfirm: label => run('import', async () => {
          const res = await importIssues({ project_id: project.id, label: label.trim() || undefined, limit: 50 });
          showToast(res.imported ? `导入了 ${res.imported} 个 Issue${res.skipped ? `，跳过 ${res.skipped} 个` : ''}` : res.skipped ? '都已经导入过了' : '没有符合条件的 Issue');
        }),
      })}>{busy === 'import' ? '正在导入…' : '从 GitHub Issue 导入'}</button>
    </div>
  </div>;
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
    setProjectModalOpen, openSettings, notifPermission, requestDesktopNotification } = useRelay();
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

  const projectName = (id: string | null) => (all && projects.length > 1 ? projects.find(p => p.id === id)?.name : undefined);
  const empty = !groups.needs.length && !groups.active.length && !groups.ready.length && !groups.done.length && !groups.todo.length;
  // A train that asks something stands under "needs you" already, with all it carries.
  const asking = new Set(groups.needs.map(b => b.need && needScope(b.need) === 'train' ? needTrain(b.need) : null));
  const underWay = open.filter(v => (all || v.train.project_id === projectId) && !asking.has(v.train.id));
  // What is being built for a train is listed on its card.
  const active = groups.active.filter(e => !underWay.some(v => v.train.id === e.item.train_id));
  const byItem = new Map(home.map(e => [e.item.id, e]));
  const loose = groups.ready.filter(e => !e.item.train_id || (!asking.has(e.item.train_id) && !underWay.some(v => v.train.id === e.item.train_id)));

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
    <Intake todo={groups.todo} />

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

    {groups.needs.length > 0 && <Section title="需要你" count={groups.needs.length}>
      <NeedSection blocks={groups.needs} projectName={projectName} trainProject={id => projectName(trains[id]?.project_id ?? null)} chatName={id => sessionById.get(id)?.title} />
    </Section>}
    {active.length > 0 && <Section title="进行中" count={active.length}>
      {active.map(e => <ItemRow key={e.item.id} entry={e} project={projectName(e.item.project_id)} />)}
    </Section>}
    {underWay.length > 0 && <Section title="班车" count={underWay.length}>
      {underWay.map(v => <TrainCard key={v.train.id} view={v} entries={byItem} project={projectName(v.train.project_id)} />)}
    </Section>}
    {loose.length > 0 && <Section title="改好了，等你合并" count={loose.length}>
      {loose.map(e => <ItemRow key={e.item.id} entry={e} project={projectName(e.item.project_id)} />)}
    </Section>}
    {groups.done.length > 0 && <Section title="已完成" count={groups.done.length}>
      {groups.done.slice(0, DONE_SHOWN).map(e => <ItemRow key={e.item.id} entry={e} project={projectName(e.item.project_id)} />)}
      {groups.done.length > DONE_SHOWN && <button type="button" className="textbtn more" onClick={() => show({ view: 'history' })}>看全部历史</button>}
    </Section>}

    {homeState === 'ready' && empty && <div className="empty-state">
      <h3>还没有事项</h3>
      <p>在上面记一条，或者直接在对话里说需求，Relay 会自动登记到这里。</p>
    </div>}
    </>}
  </div></section>;
}
