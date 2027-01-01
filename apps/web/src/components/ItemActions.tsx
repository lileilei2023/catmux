import { useEffect, useState } from 'react';
import type { ItemAction, ItemDetail as Detail } from '@relay/shared';
import { completeItem, getItem, handOverItem, releaseItem, updateItem } from '../api/flowApi';
import { ApiError, errorText } from '../api/request';
import { useRelay } from '../store/RelayContext';
import { Icon } from './Icon';
import type { IconName } from './icons';
import { Overlay } from './ItemDetail';

export const ACTION: Record<ItemAction, { label: string; icon: IconName; did: string }> = {
  complete: { label: '标记完成', icon: 'CircleCheck', did: '标记为完成' },
  pool: { label: '放回需求池', icon: 'Undo2', did: '放回了需求池' },
  handover: { label: '换对话接手', icon: 'GitFork', did: '换了对话接手' },
};

/** Always there while a requirement is open, whether or not something asks for the user. */
export function ItemActions({ detail, onDone }: { detail: Detail; onDone: () => void }) {
  const [open, setOpen] = useState<ItemAction | null>(null);
  if (!detail.actions.length) return null;
  const refused = detail.actions.filter(x => x.refused);
  const reasons = [...new Set(refused.map(x => x.refused))];
  return <div className="stack item-actions">
    <div className="row wrap">{detail.actions.map(({ action, refused: why }) =>
      <button key={action} type="button" className="btn tiny" disabled={why !== null} title={why ?? undefined} onClick={() => setOpen(action)}>
        <Icon name={ACTION[action].icon} size={13} />{ACTION[action].label}</button>)}</div>
    {reasons.map(why => <p key={why} className="small">{refused.filter(x => x.refused === why).map(x => `「${ACTION[x.action].label}」`).join('')}现在不能用：{why}</p>)}
    {open && <ActionDialog key={open} action={open} details={[detail]} onClose={() => setOpen(null)} onDone={onDone} />}
  </div>;
}

/** The same for everything a card asks about: its lanes, with all that is still open in them. */
export function LaneActions({ itemIds, oneLane, onDone }: { itemIds: string[]; oneLane: boolean; onDone: () => void }) {
  const { showToast, openPromptDialog } = useRelay();
  const [open, setOpen] = useState<{ action: ItemAction; details: Detail[] } | null>(null);
  const [busy, setBusy] = useState(false);
  if (!itemIds.length) return null;
  async function ask(action: ItemAction) {
    setBusy(true);
    try {
      const details = (await Promise.all(itemIds.map(getItem))).filter(d => d.actions.length);
      const why = details.flatMap(d => d.actions).filter(x => x.action === action);
      if (!why.length) showToast(details.length ? '现在没有可以这样处理的需求' : '这些需求已经处理过了');
      else if (why.every(x => x.refused)) showToast(`现在不能${ACTION[action].label}：${why[0].refused}`);
      else setOpen({ action, details: details.filter(d => d.actions.some(x => x.action === action && !x.refused)) });
    } catch (err) { showToast(errorText(err)); } finally { setBusy(false); }
  }
  const cancel = () => openPromptDialog({
    mode: 'confirm', danger: true, title: itemIds.length > 1 ? `取消这 ${itemIds.length} 条需求？` : '取消这条需求？', confirmLabel: '取消需求',
    description: '已经写的代码会留着，但不会再合并和发布。之后可以在详情里恢复。',
    onConfirm: async () => {
      try { for (const id of itemIds) await updateItem(id, { status: 'cancelled' }); showToast('已取消'); } catch (err) { showToast(errorText(err)); }
      onDone();
    },
  });
  return <>
    {(['handover', 'complete', 'pool'] as const).filter(x => x !== 'handover' || oneLane).map(action =>
      <button key={action} type="button" className="btn" disabled={busy} onClick={() => void ask(action)}><Icon name={ACTION[action].icon} size={13} />{ACTION[action].label}</button>)}
    <button type="button" className="textbtn red" disabled={busy} onClick={cancel}>取消需求</button>
    {open && <ActionDialog key={open.action} {...open} onClose={() => setOpen(null)} onDone={onDone} />}
  </>;
}

function ActionDialog({ action, details, onClose, onDone }: { action: ItemAction; details: Detail[]; onClose: () => void; onDone: () => void }) {
  const { sessions, projects, showToast, selectSession } = useRelay();
  const { item, task, lane_items } = details[0];
  const [chosen, setChosen] = useState(() => new Set(details.map(d => d.item.id)));
  const [done, setDone] = useState(() => new Set<string>());
  const [note, setNote] = useState('');
  const [commit, setCommit] = useState('');
  const [chat, setChat] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ text: string; ask: boolean } | null>(null);
  useEffect(() => { setError(null); }, [commit]);
  const project = projects.find(p => p.id === item.project_id);
  const chats = sessions.filter(s => s.project_id === item.project_id && !s.archived && s.id !== task?.session_id
    && s.cwd === project?.cwd && (s.remote_host_id ?? null) === (project?.remote_host_id ?? null));
  const together = lane_items.filter(x => x.status !== 'done' && x.status !== 'cancelled');
  const branch = task?.branch_name;
  // A lane changes hands as a whole.
  const several = details.length > 1 && action !== 'handover';
  const left = details.filter(d => chosen.has(d.item.id) && !done.has(d.item.id));

  async function run() {
    setBusy(true);
    let at = item.number;
    try {
      if (action === 'handover') {
        const res = await handOverItem(item.id, chat || null, note);
        showToast('已交给另一个对话');
        selectSession(res.session_id, true);
      } else {
        for (const { item: x } of left) {
          at = x.number;
          if (action === 'complete') await completeItem(x.id, { note, commit: commit.trim() || undefined, anyway: error?.ask });
          else await releaseItem(x.id, note);
          setDone(prev => new Set(prev).add(x.id));
        }
        showToast(action === 'complete' ? '已标记完成' : '已放回需求池');
      }
      onClose();
      onDone();
    } catch (err) {
      setError({ text: `${several ? `#${at}：` : ''}${errorText(err)}`, ask: err instanceof ApiError && err.code === 'COMMIT_NOT_ON_MAIN' });
      onDone();
    } finally { setBusy(false); }
  }
  return <Overlay title={`${ACTION[action].label}：${several ? `${details.length} 条需求` : `#${item.number}`}`} onClose={() => { if (!busy) onClose(); }}>
    <form onSubmit={e => { e.preventDefault(); void run(); }}>
      <p className="small">{action === 'complete' ? '不再等 lane 和班车，直接算完成。代码不会因此被合并。'
        : action === 'pool' ? `会离开现在的 lane 和班车，之后可以重新开始。${branch ? `分支 ${branch} 和工作树都会留着。` : ''}`
        : `${branch ? `沿用分支 ${branch}、原来的工作树和已有的提交。` : ''}${together.length ? `同一条 lane 的 ${together.map(x => `#${x.number}`).join('、')} 会一起交过去。` : ''}`}</p>
      {several && <ul className="plainlist">{details.map(({ item: x }) => <li key={x.id}><label className="row">
        <input type="checkbox" checked={chosen.has(x.id)} disabled={busy || done.has(x.id)} onChange={e => setChosen(prev => { const next = new Set(prev); if (e.target.checked) next.add(x.id); else next.delete(x.id); return next; })} />
        <span>#{x.number} {x.title}{done.has(x.id) ? '（已处理）' : ''}</span></label></li>)}</ul>}
      {action === 'handover' && <label className="field">交给<select value={chat} onChange={e => setChat(e.target.value)}>
        <option value="">新开一个对话</option>
        {chats.map(s => <option key={s.id} value={s.id}>{s.title}</option>)}
      </select></label>}
      <label className="field">{action === 'complete' ? '说明' : '说明（可以不填）'}
        <textarea rows={3} value={note} maxLength={1000} required={action === 'complete'} placeholder={action === 'complete' ? '为什么算完成' : action === 'handover' ? '想让接手的对话知道的事' : ''}
          onChange={e => setNote(e.target.value)} /></label>
      {action === 'complete' && <label className="field">提交号（可以不填，填了会核对在不在主干）
        <input type="text" className="mono" value={commit} onChange={e => setCommit(e.target.value)} /></label>}
      {error && <div className="notice err" role="alert">{error.text}{error.ask && '。确定要照样标记完成吗？'}</div>}
      <div className="actions"><button type="button" className="btn" disabled={busy} onClick={onClose}>取消</button>
        <button type="submit" className="btn primary" disabled={busy || (action !== 'handover' && !left.length) || (action === 'complete' && !note.trim())}>{busy ? '处理中…' : error?.ask ? '仍然标记完成' : ACTION[action].label}</button></div>
    </form>
  </Overlay>;
}
