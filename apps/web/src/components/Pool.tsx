import { useEffect, useRef, useState, type FormEvent } from 'react';
import { PRIORITIES, PRIORITY_HINT, SOURCE_LABEL, isTrustedItem, type Item, type ItemSource, type Priority, type PoolState, type Task } from '@relay/shared';
import { createItem, getPool, startItems, syncIssues, updateItem } from '../api/flowApi';
import { errorText } from '../api/request';
import { useRelay } from '../store/RelayContext';
import { formatAgo } from '../utils/format';
import { splitIntake, type HomeGroups } from '../utils/home';
import { filterPool, type PoolFilter } from '../utils/pool';
import { Icon } from './Icon';
import { BatchDialog, useTidy } from './Batch';
import { ItemRow } from './ItemRow';

/** Kept over a visit to a requirement. */
let kept: PoolFilter = { priority: null, source: null };

const sourceText = (item: Item) => (item.issue_number ? `Issue #${item.issue_number}` : item.source === 'chat' ? '来自对话' : undefined);

function PrioritySelect({ item, onDone }: { item: Item; onDone: () => void }) {
  const { showToast } = useRelay();
  const [value, setValue] = useState(item.priority);
  useEffect(() => setValue(item.priority), [item.priority]);
  return <select className={`prio is-${value}`} value={value} aria-label={`#${item.number} 的优先级`} title={PRIORITY_HINT[value]} onChange={async e => {
    const next = e.target.value as Priority;
    setValue(next);
    try { await updateItem(item.id, { priority: next }); } catch (err) { setValue(item.priority); showToast(errorText(err)); } finally { onDone(); }
  }}>{PRIORITIES.map(p => <option key={p} value={p} title={PRIORITY_HINT[p]}>{p}</option>)}</select>;
}

/** Everything written down and not started: typed in here, kept from a chat, or opened on GitHub. */
export function Pool({ todo, projectName }: { todo: HomeGroups['todo']; projectName: (id: string | null) => string | undefined }) {
  const { activeProject, activeSession, projects, flowVersion, reloadHome, openItem, openSettings, showToast } = useRelay();
  const [text, setText] = useState('');
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [here, setHere] = useState(false);
  const [busy, setBusy] = useState<'add' | 'start' | 'sync' | null>(null);
  const [filter, setFilter] = useState(kept);
  const [pool, setPool] = useState<PoolState | null>(null);
  const [planning, setPlanning] = useState<string[] | null>(null);
  const box = useRef<HTMLTextAreaElement>(null);
  const project = activeProject!;
  const lines = splitIntake(text);
  const shown = filterPool(todo, filter);
  const ids = shown.filter(e => e.item.project_id === project.id && picked.has(e.item.id)).map(e => e.item.id);
  // Requirements from one chat go on in it.
  const home = new Set(todo.filter(e => ids.includes(e.item.id)).map(e => e.item.session_id));
  const canUseChat = !(home.size === 1 && !home.has(null)) && activeSession && activeSession.project_id === project.id && !activeSession.archived && (activeSession.agent_cli ?? 'claude') === 'claude';
  const pick = (change: Partial<PoolFilter>) => setFilter(prev => (kept = { ...prev, ...change }));

  useEffect(() => {
    if (!box.current) return;
    box.current.style.height = 'auto';
    box.current.style.height = `${Math.min(box.current.scrollHeight + 2, 180)}px`;
  }, [text]);
  useEffect(() => {
    let stale = false;
    const timer = window.setTimeout(() => { getPool(project.id).then(x => { if (!stale) setPool(x); }, () => {}); }, flowVersion ? 300 : 0);
    return () => { stale = true; window.clearTimeout(timer); };
  }, [project.id, flowVersion, busy]);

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
  const count = (change: Partial<PoolFilter>) => filterPool(todo, { ...filter, ...change }).length;
  const chip = <K extends keyof PoolFilter>(key: K, value: PoolFilter[K], label: string, title?: string) =>
    <button key={label} type="button" className={`prompt-chip ${filter[key] === value ? 'active' : ''}`} aria-pressed={filter[key] === value} title={title}
      onClick={() => pick({ [key]: value })}>{label}<small>{count({ [key]: value })}</small></button>;
  const { sync } = pool ?? { sync: null };
  const tidy = useTidy(project.id);
  const sortable = todo.filter(e => e.item.project_id === project.id && e.item.priority !== 'P00' && isTrustedItem(e.item, project.config)).length;

  return <section className="home-section pool"><h3>需求池<span>{todo.length}</span></h3>
    <div className="intake">
      <form className="intake-box" onSubmit={add}>
        <textarea ref={box} rows={1} value={text} onChange={e => setText(e.target.value)} aria-label="登记需求"
          placeholder="记一条需求，回车登记"
          onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) add(e); }} />
        <button type="submit" className="btn primary" disabled={!lines.length || busy !== null}>
          {busy === 'add' ? '登记中…' : lines.length > 1 ? `登记 ${lines.length} 条` : '登记'}
        </button>
      </form>
      {todo.length > 0 && <div className="row wrap pool-filter">
        <span className="row wrap" role="group" aria-label="按优先级筛选">{chip('priority', null, '全部')}{PRIORITIES.map(p => chip('priority', p, p, PRIORITY_HINT[p]))}</span>
        <span className="row wrap" role="group" aria-label="按来源筛选">{chip('source', null, '所有来源')}{(Object.keys(SOURCE_LABEL) as ItemSource[]).map(s => chip('source', s, SOURCE_LABEL[s]))}</span>
      </div>}
      {shown.length > 0 && <ul className="intake-list" aria-label="还没开始的需求">
        {shown.map(entry => {
          const { item } = entry;
          const owner = projects.find(p => p.id === item.project_id);
          return <li key={item.id}>
            {item.project_id === project.id && <input type="checkbox" aria-label={`选中 #${item.number} ${item.title}`}
              checked={picked.has(item.id)} onChange={e => setPicked(prev => {
                const next = new Set(prev);
                if (e.target.checked) next.add(item.id); else next.delete(item.id);
                return next;
              })} />}
            <ItemRow entry={entry} project={projectName(item.project_id)} tag={sourceText(item)} />
            {owner && !isTrustedItem(item, owner.config) && <button type="button" className="btn tiny" title="先看内容，再决定能不能按规则处理" onClick={() => openItem(item.id)}>去确认</button>}
            <PrioritySelect item={item} onDone={() => void reloadHome()} />
          </li>;
        })}
      </ul>}
      {todo.length > 0 && !shown.length && <p className="small">没有符合条件的需求。</p>}
      <div className="row wrap intake-foot">
        {todo.length > 0 && <>
          {!ids.length ? <span className="small intake-hint">勾选后可以一起开始</span> : <button type="button" className="btn primary" disabled={busy !== null}
            onClick={() => ids.length > 1 && !(here && canUseChat) ? setPlanning(ids) : void run('start', async () => {
              await startItems(ids, here && canUseChat ? activeSession.id : undefined);
              setPicked(new Set());
              showToast(`已开始 ${ids.length} 项`);
            })}>
            <Icon name={busy === 'start' ? 'LoaderCircle' : 'Play'} size={13} className={busy === 'start' ? 'spin' : ''} />
            {ids.length > 1 && !(here && canUseChat) ? `分组并开始这 ${ids.length} 项` : `开始这 ${ids.length} 项`}
          </button>}
          {ids.length > 0 && canUseChat && <select aria-label="在哪里做" value={here ? 'here' : 'new'} onChange={e => setHere(e.target.value === 'here')}>
            <option value="new">在新对话里做</option>
            <option value="here">接着「{activeSession.title.slice(0, 18)}」做</option>
          </select>}
        </>}
        <span className="row wrap push">
          <span className={`small ${sync?.error ? 'orange' : ''}`} title={sync?.error ?? undefined}>
            {sync?.error ? `Issue 没同步上：${sync.error.slice(0, 60)}` : sync ? `Issue ${Date.now() - sync.at < 60_000 ? '刚刚' : `${formatAgo(sync.at)}前`}同步过` : ''}</span>
          {sortable > 2 && (pool?.tidying ? <span className="small">正在整理…</span> : <button type="button" className="textbtn" onClick={tidy}>整理</button>)}
          <button type="button" className="textbtn" disabled={busy !== null} onClick={() => void run('sync', async () => {
            const res = await syncIssues(project.id);
            showToast(res.added || res.closed ? `新增 ${res.added} 个 Issue，关闭 ${res.closed} 个` : '没有新的 Issue');
          })}>{busy === 'sync' ? '正在同步…' : '同步 GitHub Issue'}</button>
          {!project.config.issueSync && <button type="button" className="textbtn" onClick={() => openSettings('project')}>打开自动同步</button>}
        </span>
      </div>
    </div>
    {planning && <BatchDialog ids={planning} onClose={() => setPlanning(null)} onStarted={() => { setPlanning(null); setPicked(new Set()); void reloadHome(); }} />}
  </section>;
}

/** What an issue says, and for an outsider's the question whether it may be worked on. */
export function IssueText({ item, task, onChanged }: { item: Item; task: Task | null; onChanged: () => void }) {
  const { projects, showToast } = useRelay();
  const [busy, setBusy] = useState(false);
  const config = projects.find(p => p.id === item.project_id)?.config ?? {};
  const waiting = item.status === 'todo' && !isTrustedItem(item, config);
  return <section className="home-section"><h3>Issue #{item.issue_number}</h3>
    <p className="small row wrap">{[item.issue_author && `@${item.issue_author} 提的`, item.external ? '不是仓库成员' : '仓库成员', item.labels.length > 0 && `标签 ${item.labels.join('、')}`].filter(Boolean).join(' · ')}
      {item.issue_url && <a href={item.issue_url} target="_blank" rel="noreferrer">在 GitHub 打开</a>}</p>
    {task && task.github_issue_num === item.issue_number && <pre className="issue-text">{task.description}</pre>}
    {waiting && <div className="notice row wrap"><span className="grow">这是外部的人提的。确认之前，它不会触发自动开始和上线。内容改了要重新确认。</span>
      <button type="button" className="btn tiny" disabled={busy} onClick={async () => {
        setBusy(true);
        try { await updateItem(item.id, { confirmed: true }); showToast('已确认，按优先级处理'); } catch (err) { showToast(errorText(err)); } finally { setBusy(false); onChanged(); }
      }}>看过了，可以做</button></div>}
  </section>;
}
