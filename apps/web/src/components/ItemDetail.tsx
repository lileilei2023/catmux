import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { BLOCK_INFO, mediaKind, splitAttachments, type Artifact, type GateReport, type ItemAction, type ItemDetail as Detail, type ItemUsage, type PullRequest } from '@relay/shared';
import { completeItem, fixPullRequest, getItem, getPullRequest, handOverItem, markItemSeen, releaseItem, syncPullRequest, updateItem } from '../api/flowApi';
import { ApiError, errorText } from '../api/request';
import { useRelay } from '../store/RelayContext';
import { basename, copyToClipboard, formatAgo, formatDuration, formatTokens, formatWhen } from '../utils/format';
import { parseDiff } from '../utils/diff';
import { buildTimeline, isLive, isSubtask, type TimelineRow } from '../utils/timeline';
import { ContextMenu, useContextMenu } from './ContextMenu';
import { DiffBlock } from './DiffBlock';
import { GateCheckCard } from './GateReport';
import { Icon } from './Icon';
import type { IconName } from './icons';
import { ITEM_STATUS, ItemStatusIcon } from './ItemRow';
import { IssueText } from './Pool';
import { NeedCard, StuckLane } from './NeedCard';
import { MarkdownLine } from './MarkdownBlock';
import { MediaCard } from './MediaCard';
import { RUN_STATUS, RunMeta, agentText, runTitle } from './RunView';
import { needScope } from '../utils/home';

/** "约 $1.20 · 缓存命中 96% · 平均上下文 210k"; tokens alone when the model has no known price. */
export function usageLine(usage: ItemUsage): string | null {
  if (!usage.tokens) return null;
  return [
    usage.cost_usd === null ? `用了 ${formatTokens(usage.tokens)} token` : `折算约 $${usage.cost_usd.toFixed(2)}`,
    usage.cache_hit_rate !== null && `缓存命中 ${Math.round(usage.cache_hit_rate * 100)}%`,
    usage.avg_context_tokens !== null && `平均上下文 ${formatTokens(usage.avg_context_tokens)}`,
  ].filter(Boolean).join(' · ');
}

export function Overlay({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  return <div className="overlay" onClick={e => { if (e.target === e.currentTarget) onClose(); }}>
    <section className="modal wide" role="dialog" aria-modal="true" aria-label={title}>
      <div className="row spread modalhead"><h2 className="cut">{title}</h2>
        <button type="button" className="icon" aria-label="关闭" autoFocus onClick={onClose}><Icon name="X" size={17} /></button></div>
      {children}
    </section>
  </div>;
}

function PullRequestDiff({ pr, onClose }: { pr: PullRequest; onClose: () => void }) {
  const { showToast } = useRelay();
  const [diff, setDiff] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(() => {
    setError(null);
    getPullRequest(pr.id).then(res => setDiff(res.diff), err => setError(errorText(err)));
  }, [pr.id]);
  useEffect(load, [load, pr.head_sha]);
  const files = useMemo(() => (diff === null ? [] : parseDiff(diff)), [diff]);
  return <Overlay title={`PR #${pr.number} ${pr.title}`} onClose={onClose}>
    {error ? <div className="notice err row"><span className="grow">读取改动失败：{error}</span><button type="button" className="btn tiny" onClick={load}>重试</button></div>
      : diff === null ? <p className="small row"><Icon name="LoaderCircle" size={14} className="spin" />正在读取改动…</p>
      : !files.length ? <p className="small">没有改动。</p>
      : <div className="diff-files">{files.map((file, i) => <details key={file.path} open={i === 0 && files.length <= 8}>
        <summary className="row"><Icon name="ChevronRight" size={13} className="chev dim" /><span className="mono cut">{file.path}</span>
          <span className="stat push"><span className="green">+{file.additions}</span><span className="red">−{file.deletions}</span></span></summary>
        <DiffBlock file={file} expanded onCopy={showToast} />
      </details>)}</div>}
  </Overlay>;
}

const PR_STATE = { open: { label: '等合并', cls: 'blue' }, merged: { label: '已合并', cls: 'green' }, closed: { label: '已关闭', cls: '' } };

export function PullRequestRow({ pr, onChanged }: { pr: PullRequest; onChanged: () => void }) {
  const { showToast } = useRelay();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const owed = pr.sync_error || (pr.state === 'open' && pr.pushed_sha && pr.pushed_sha !== pr.head_sha);
  async function sync() {
    setBusy(true);
    try {
      const next = await syncPullRequest(pr.id);
      showToast(next.sync_error ? `还是没同步上：${next.sync_error}` : '已同步到 GitHub');
    } catch (err) { showToast(errorText(err)); } finally { setBusy(false); onChanged(); }
  }
  return <li className="product">
    <button type="button" className="product-main" onClick={() => setOpen(true)} aria-label={`看 PR #${pr.number} 的改动`}>
      <Icon name="GitPullRequest" size={16} className="blue" />
      <span className="cut">PR #{pr.number} {pr.title}</span>
      <span className={`tag ${PR_STATE[pr.state].cls}`}>{PR_STATE[pr.state].label}</span>
    </button>
    {owed && <button type="button" className="textbtn orange" disabled={busy} title={pr.sync_error ?? '有新提交还没推到 GitHub'} onClick={() => void sync()}>
      {busy ? '同步中…' : '未同步，重试'}</button>}
    {pr.remote_url && <a className="small" href={pr.remote_url} target="_blank" rel="noreferrer" aria-label={`在 GitHub 打开 PR #${pr.remote_number}`}>
      GitHub #{pr.remote_number}</a>}
    {open && <PullRequestDiff pr={pr} onClose={() => setOpen(false)} />}
  </li>;
}

const IMAGE = /\.(png|jpe?g|gif|webp)$/i;

/** Plans, documents and pictures; edited files are in the pull request already. */
function ArtifactRow({ art }: { art: Artifact }) {
  const { openFilePreview } = useRelay();
  const [large, setLarge] = useState(false);
  const name = basename(art.path_or_ref);
  const artifact = art.meta.preview_ref === art.path_or_ref ? art.id : undefined;
  const preview = () => void openFilePreview(art.session_id, art.path_or_ref, 'sessions', undefined, artifact);
  if (mediaKind(name) && !splitAttachments(art.path_or_ref).files[0]?.url) return <li className="product">
    <MediaCard session={art.session_id} file={art.path_or_ref} artifact={artifact} />
    {art.summary && <small>{art.summary}</small>}
  </li>;
  if (IMAGE.test(name)) {
    const url = splitAttachments(art.path_or_ref).files[0]?.url;
    return <li className="product">
      <button type="button" className="product-main" onClick={() => {
        if (url) setLarge(true);
        else preview();
      }}>
        {url ? <img src={url} alt="" loading="lazy" /> : <Icon name="Image" size={16} className="blue" />}
        <span className="cut">{art.summary || name}</span>
      </button>
      {large && url && <Overlay title={name} onClose={() => setLarge(false)}><img className="msg-large" src={url} alt={art.summary || name} /></Overlay>}
    </li>;
  }
  return <li className="product"><button type="button" className="product-main" onClick={preview}>
    <Icon name="FileText" size={16} className="blue" /><span className="cut">{name}</span>
    {art.summary && <span className="small cut">{art.summary}</span>}
  </button></li>;
}

function CheckRow({ report, session }: { report: GateReport; session: string | null }) {
  const { openFilePreview, showToast } = useRelay();
  const [open, setOpen] = useState(false);
  const count = (status: string) => report.checks.filter(c => c.status === status).length;
  const skipped = report.checks.filter(c => c.status === 'skipped').map(c => c.label);
  return <li className="product">
    <button type="button" className="product-main" onClick={() => setOpen(true)}>
      <Icon name="ClipboardCheck" size={16} className="blue" />
      <span className="cut">检查报告{skipped.length > 0 && <span className="small">　未检查：{skipped.join('、')}</span>}</span>
      <span className={`tag ${report.passed ? 'green' : 'red'}`}>{report.passed ? `${count('pass')} 项通过` : `${count('fail')} 项没通过`}</span>
    </button>
    {open && <Overlay title="检查报告" onClose={() => setOpen(false)}><div className="stack">
      {report.checks.map(check => <GateCheckCard key={check.checkId} check={check}
        onOpenFile={path => { if (session) void openFilePreview(session, path); }}
        onCopyError={async text => showToast(await copyToClipboard(text) ? '已复制' : '复制失败')} />)}
    </div></Overlay>}
  </li>;
}

const FIX_REASON: Record<string, string> = {
  no_actionable_signals: 'CI 和评审里没有要修的内容', pr_fix_attempts_exceeded: '已经自动修过几次了，需要你看一下', no_chat: '来源对话不在了',
};

const STATE_TEXT = { created: '登记了这条需求', opened: '开了这趟班车', released: '已发布', done: '已完成', cancelled: '已取消' };

const ACTION: Record<ItemAction, { label: string; icon: IconName; did: string }> = {
  complete: { label: '标记完成', icon: 'CircleCheck', did: '标记为完成' },
  pool: { label: '放回需求池', icon: 'Undo2', did: '放回了需求池' },
  handover: { label: '换对话接手', icon: 'GitFork', did: '换了对话接手' },
};

/** Always there while a requirement is open, whether or not something asks for the user. */
function ItemActions({ detail, onDone }: { detail: Detail; onDone: () => void }) {
  const [open, setOpen] = useState<ItemAction | null>(null);
  if (!detail.actions.length) return null;
  const refused = detail.actions.filter(x => x.refused);
  const reasons = [...new Set(refused.map(x => x.refused))];
  return <div className="stack item-actions">
    <div className="row wrap">{detail.actions.map(({ action, refused: why }) =>
      <button key={action} type="button" className="btn tiny" disabled={why !== null} title={why ?? undefined} onClick={() => setOpen(action)}>
        <Icon name={ACTION[action].icon} size={13} />{ACTION[action].label}</button>)}</div>
    {reasons.map(why => <p key={why} className="small">{refused.filter(x => x.refused === why).map(x => `「${ACTION[x.action].label}」`).join('')}现在不能用：{why}</p>)}
    {open && <ActionDialog key={open} action={open} detail={detail} onClose={() => setOpen(null)} onDone={onDone} />}
  </div>;
}

function ActionDialog({ action, detail, onClose, onDone }: { action: ItemAction; detail: Detail; onClose: () => void; onDone: () => void }) {
  const { sessions, projects, showToast, selectSession } = useRelay();
  const { item, task } = detail;
  const [note, setNote] = useState('');
  const [commit, setCommit] = useState('');
  const [chat, setChat] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ text: string; ask: boolean } | null>(null);
  const project = projects.find(p => p.id === item.project_id);
  const chats = sessions.filter(s => s.project_id === item.project_id && !s.archived && s.id !== task?.session_id
    && s.cwd === project?.cwd && (s.remote_host_id ?? null) === (project?.remote_host_id ?? null));
  const together = detail.lane_items.filter(x => x.status !== 'done' && x.status !== 'cancelled');
  const branch = task?.branch_name;

  async function run() {
    setBusy(true);
    try {
      if (action === 'complete') {
        await completeItem(item.id, { note, commit: commit.trim() || undefined, anyway: error?.ask });
        showToast('已标记完成');
      } else if (action === 'pool') {
        await releaseItem(item.id, note);
        showToast('已放回需求池');
      } else {
        const res = await handOverItem(item.id, chat || null, note);
        showToast('已交给另一个对话');
        selectSession(res.session_id, true);
      }
      onClose();
      onDone();
    } catch (err) {
      setError({ text: errorText(err), ask: err instanceof ApiError && err.code === 'COMMIT_NOT_ON_MAIN' });
      onDone();
    } finally { setBusy(false); }
  }
  return <Overlay title={`${ACTION[action].label}：#${item.number}`} onClose={() => { if (!busy) onClose(); }}>
    <form onSubmit={e => { e.preventDefault(); void run(); }}>
      <p className="small">{action === 'complete' ? '不再等 lane 和班车，直接算完成。代码不会因此被合并。'
        : action === 'pool' ? `会离开现在的 lane 和班车，之后可以重新开始。${branch ? `分支 ${branch} 和工作树都会留着。` : ''}`
        : `${branch ? `沿用分支 ${branch}、原来的工作树和已有的提交。` : ''}${together.length ? `同一条 lane 的 ${together.map(x => `#${x.number}`).join('、')} 会一起交过去。` : ''}`}</p>
      {action === 'handover' && <label className="field">交给<select value={chat} onChange={e => setChat(e.target.value)}>
        <option value="">新开一个对话</option>
        {chats.map(s => <option key={s.id} value={s.id}>{s.title}</option>)}
      </select></label>}
      <label className="field">{action === 'complete' ? '说明' : '说明（可以不填）'}
        <textarea rows={3} value={note} maxLength={1000} required={action === 'complete'} placeholder={action === 'complete' ? '为什么算完成' : action === 'handover' ? '想让接手的对话知道的事' : ''}
          onChange={e => setNote(e.target.value)} /></label>
      {action === 'complete' && <label className="field">提交号（可以不填，填了会核对在不在主干）
        <input type="text" className="mono" value={commit} onChange={e => { setCommit(e.target.value); setError(null); }} /></label>}
      {error && <div className="notice err" role="alert">{error.text}{error.ask && '。确定要照样标记完成吗？'}</div>}
      <div className="actions"><button type="button" className="btn" disabled={busy} onClick={onClose}>取消</button>
        <button type="submit" className="btn primary" disabled={busy || (action === 'complete' && !note.trim())}>{busy ? '处理中…' : error?.ask ? '仍然标记完成' : ACTION[action].label}</button></div>
    </form>
  </Overlay>;
}

const text = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null);

export function Row({ row }: { row: TimelineRow }) {
  const { openRun } = useRelay();
  if (row.kind === 'run') {
    const { run } = row;
    const status = RUN_STATUS[run.status];
    const readable = Boolean(run.log_ref) || isSubtask(run);
    const body = <>
      <Icon name={status.icon} size={16} className={status.tone} />
      <span className="tl-main">
        <span className="tl-title"><b>{isSubtask(run) ? run.title || '子任务' : runTitle(run)}</b>
          <span className="small">{[isSubtask(run) && '子任务', status.label, !isSubtask(run) && run.ended_at && run.ended_at - run.started_at >= 1000 && `${run.block === 'confirm' ? '等了 ' : ''}${formatDuration(run.ended_at - run.started_at)}`].filter(Boolean).join(' · ')}</span></span>
        {run.summary && <span className="tl-note"><MarkdownLine text={run.summary} /></span>}
        {isSubtask(run) && <RunMeta run={run} />}
      </span>
      <time>{formatWhen(row.at)}</time>
      {readable && <Icon name="ChevronRight" size={14} className="dim" />}
    </>;
    return <li className="tl-row">{readable
      ? <button type="button" aria-label={`看过程：${isSubtask(run) ? run.title : runTitle(run)}`} onClick={() => openRun(run.id)}>{body}</button>
      : <div title={run.block ? BLOCK_INFO[run.block].hint : undefined}>{body}</div>}</li>;
  }
  const [icon, tone, title, note] = row.kind === 'pr'
    ? row.merged
      ? ['GitMerge', 'green', `PR #${row.pr.number} 已合并`, row.pr.base_branch && `进了 ${row.pr.base_branch}`] as const
      : ['GitPullRequest', 'blue', `开了${row.pr.kind === 'train' ? '班车 ' : ' '}PR #${row.pr.number}`, row.pr.title] as const
    : row.kind === 'need'
      ? ['CircleAlert', 'orange', `等你：${row.need.title}`, null] as const
      : row.kind === 'stop'
      ? ['CirclePause', 'orange', row.need.resolved_at ? `停下来等你，${formatDuration(row.need.resolved_at - row.need.created_at)}后继续` : '停下来等过你',
        text(row.need.payload.detail) ?? row.need.title] as const
      : row.kind === 'action'
      ? ['Hand', 'blue', `你${ACTION[row.log.action].did}`, row.log.note ? `${row.log.note}（${row.log.detail}）` : row.log.detail] as const
      : row.kind === 'lane'
      ? ['ListPlus', 'green', `lane ${row.lane.key} 上车了`, row.lane.title] as const
      : [row.state === 'created' || row.state === 'opened' ? 'Pencil' : row.state === 'cancelled' ? 'Ban' : 'CircleCheck',
        row.state === 'done' || row.state === 'released' ? 'green' : 'dim', STATE_TEXT[row.state], row.note] as const;
  return <li className="tl-row"><div>
    <Icon name={icon} size={16} className={tone} />
    <span className="tl-main"><span className="tl-title"><b>{title}</b></span>{note && <span className="tl-note">{note}</span>}</span>
    <time>{formatWhen(row.at)}</time>
  </div></li>;
}

/** One requirement from being written down to being released. */
export function ItemDetail({ itemId, back }: { itemId: string; back: string }) {
  const { closeDetail, openItem, openTrain, flowVersion, mergeRuns, reloadHome, sessions, needsYou, openChatAt, selectSession,
    openPromptDialog, showToast } = useRelay();
  const { menu, openMenuAt, closeMenu } = useContextMenu();
  const [detail, setDetail] = useState<Detail | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const next = await getItem(itemId);
      setDetail(next);
      setError(null);
      mergeRuns(next.runs);
      if (next.entry.unseen && !document.hidden) { await markItemSeen(itemId).catch(() => {}); void reloadHome(); }
    } catch (err) { setError(errorText(err)); }
  }, [itemId, mergeRuns, reloadHome]);
  useEffect(() => { setDetail(null); setError(null); }, [itemId]);
  useEffect(() => {
    const timer = window.setTimeout(() => void load(), flowVersion ? 250 : 0);
    return () => window.clearTimeout(timer);
  }, [load, flowVersion]);

  const backlink = <button type="button" className="backlink" onClick={closeDetail}><Icon name="ArrowLeft" size={15} />{back}</button>;
  if (!detail || detail.item.id !== itemId) return <section className="page"><div className="pageinner narrow">
    {backlink}
    {error ? <div className="empty-state"><h3>打不开这个事项</h3><p>{error}</p>
      <button type="button" className="btn primary" onClick={() => void load()}>重试</button></div>
      : <p className="small row home-wait"><Icon name="LoaderCircle" size={15} className="spin" />正在读取…</p>}
  </div></section>;

  const { item, entry, usage } = detail;
  const rows = buildTimeline(detail);
  const needs = entry.needs_you.map(n => needsYou.find(x => x.id === n.id) ?? n).filter(n => n.status === 'pending');
  const stuck = item.status === 'blocked' && !needs.length;
  const session = sessions.find(s => s.id === item.session_id);
  const docs = detail.artifacts.filter((a, i, list) => (a.kind === 'plan' || a.kind === 'doc' || IMAGE.test(a.path_or_ref))
    && list.findIndex(b => b.path_or_ref === a.path_or_ref) === i);
  const siblings = detail.lane_items.filter(x => x.id !== item.id);
  const subtasks = detail.runs.filter(isSubtask);
  const line = usageLine(usage);
  const failing = detail.pull_requests.find(pr => pr.state === 'open'
    && (pr.kind === 'train' ? detail.train?.ci_status === 'fail' : item.note?.startsWith('CI 没通过')));
  const closed = item.status === 'done' || item.status === 'cancelled';
  const hasProducts = detail.pull_requests.length > 0 || docs.length > 0 || detail.task?.gate_report;

  async function patch(change: Parameters<typeof updateItem>[1], done: string) {
    try { await updateItem(item.id, change); showToast(done); await load(); void reloadHome(); } catch (err) { showToast(errorText(err)); }
  }

  return <section className="page"><div className="pageinner narrow">
    <header className="detail-head">
      {backlink}
      <div className="row detail-title">
        <h2><span className="item-no">#{item.number}</span> {item.title}</h2>
        <button type="button" className="icon" aria-label="更多操作" onClick={e => {
          const at = e.currentTarget.getBoundingClientRect();
          openMenuAt(at.right - 4, at.bottom + 4, [
            { id: 'edit', label: '改标题', icon: 'Pencil', onSelect: () => openPromptDialog({
              title: '改标题', defaultValue: item.title, confirmLabel: '保存',
              onConfirm: async value => { if (value.trim() && value.trim() !== item.title) await patch({ title: value.trim() }, '已保存'); } }) },
            { id: 'accept', label: '改验收标准', icon: 'ListChecks', onSelect: () => openPromptDialog({
              title: '改验收标准', description: '用分号隔开多条。', defaultValue: item.accept.join('；'), confirmLabel: '保存',
              onConfirm: async value => { await patch({ accept: value.split(/[；;]/).map(x => x.trim()).filter(Boolean) }, '已保存'); } }) },
            item.status === 'cancelled'
              ? { id: 'restore', label: '恢复', icon: 'RotateCcw', onSelect: () => patch({ status: 'todo' }, '已恢复') }
              : { id: 'cancel', label: '取消这条需求', icon: 'Ban', danger: true, disabled: closed, onSelect: () => openPromptDialog({
                mode: 'confirm', danger: true, title: '取消这条需求？', description: '已经写的代码会留着，但不会再合并和发布。', confirmLabel: '取消需求',
                onConfirm: () => patch({ status: 'cancelled' }, '已取消') }) },
          ]);
        }}><Icon name="MoreHorizontal" size={17} /></button>
      </div>
      <div className="row wrap">
        <span className="row state"><ItemStatusIcon status={item.status} needsYou={needs.length > 0 || item.status === 'blocked'} />{item.status === 'done' ? ITEM_STATUS[item.status] : entry.step || ITEM_STATUS[item.status]}</span>
        <span className="small">{formatAgo(item.updated_at)}{Date.now() - item.updated_at < 60_000 ? '' : '前'}</span>
        {session && <button type="button" className="textbtn" onClick={() => openChatAt({ sessionId: session.id, at: item.created_at })}>
          <Icon name="ArrowUpRight" size={13} />来源对话</button>}
        {detail.task?.session_id && detail.task.session_id !== item.session_id && sessions.some(s => s.id === detail.task!.session_id) &&
          <button type="button" className="textbtn" onClick={() => selectSession(detail.task!.session_id!, true)}>开发对话</button>}
        {detail.train && <button type="button" className="textbtn" onClick={() => openTrain(detail.train!.id)}>
          <Icon name="GitMerge" size={13} />{detail.train.name}</button>}
        {(detail.pipeline || entry.builder) && <span className="small">{[entry.builder && `由 ${agentText(entry.builder.agent, entry.builder.model)} 开发`, detail.pipeline && `流水线「${detail.pipeline}」`].filter(Boolean).join(' · ')}</span>}
      </div>
      {line && <p className="small" title={usage.before_first_edit !== null ? `第一次改文件之前花了 ${Math.round(usage.before_first_edit * 100)}%` : undefined}>
        {line}</p>}
      {siblings.length > 0 && <p className="small row wrap">{line ? '花费是合计，一起做的还有' : '一起做的还有'}{siblings.map(x =>
        <button key={x.id} type="button" className="textbtn" onClick={() => openItem(x.id)}>#{x.number} {x.title.slice(0, 20)}</button>)}</p>}
    </header>

    {error && <div className="notice err row"><span className="grow">没能刷新：{error}</span><button type="button" className="btn tiny" onClick={() => void load()}>重试</button></div>}
    {needs.map(need => <div key={need.id} className="need-block is-own">
      {needScope(need) === 'chat' && <b className="need-title">{need.title}</b>}
      <NeedCard need={need} /></div>)}
    {stuck && <div className="need-block is-own"><StuckLane taskId={item.task_id} sessionId={item.session_id} note={item.note} /></div>}

    <ItemActions detail={detail} onDone={() => { void load(); void reloadHome(); }} />

    {item.issue_number !== null && <IssueText item={item} task={detail.task} onChanged={() => { void load(); void reloadHome(); }} />}
    {(item.accept.length > 0 || item.verify) && <section className="home-section"><h3>验收</h3>
      <ul className="accept">{item.accept.map((a, i) => <li key={i}>{a}</li>)}</ul>
      {item.verify && <p className="verify"><Icon name="CheckCheck" size={14} className="green" /><span>{item.verify}</span></p>}
    </section>}

    {hasProducts && <section className="home-section"><h3>产物</h3><ul className="products">
      {detail.pull_requests.map(pr => <PullRequestRow key={pr.id} pr={pr} onChanged={() => void load()} />)}
      {detail.task?.gate_report && <CheckRow report={detail.task.gate_report} session={detail.task.session_id ?? item.session_id} />}
      {docs.map(art => <ArtifactRow key={art.id} art={art} />)}
    </ul>
    {failing && <div className="notice err row wrap">
      <span className="grow">{failing.kind === 'train' ? '班车 PR 的 CI 没通过' : item.note}</span>
      <button type="button" className="btn tiny" onClick={async () => {
        try {
          const res = await fixPullRequest(failing.id);
          showToast(res.triggered ? '已发给对话去修' : res.message || FIX_REASON[res.reason ?? ''] || '没有可以修的内容');
          void load();
        } catch (err) { showToast(errorText(err)); }
      }}>让对话去修</button></div>}
    </section>}

    <section className="home-section"><h3>经过{subtasks.some(isLive) && <span>{subtasks.filter(isLive).length} 个子任务在跑</span>}</h3>
      <ol className="timeline">{rows.map(row => <Row key={row.key} row={row} />)}</ol>
    </section>
    <ContextMenu menu={menu} onClose={closeMenu} />
  </div></section>;
}
