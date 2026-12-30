import { buildContinuePrompt, parseFlowBody, unfinishedItems, type FlowItem, type Session, type Task } from '@relay/shared';
import { useState } from 'react';
import { updateTask } from '../api/wave23Api';
import { useRelay } from '../store/RelayContext';
import { Icon } from './Icon';

const STATUS: Partial<Record<Task['status'], string>> = {
  backlog: '在需求池等待', running: '实现中', verifying: '正在跑门禁', repairing: '门禁未过，正在修复',
  frozen: '已冻结，等你处理', boarded: '已上车', interrupted: '已暂停', pr_ready: '等待验收', done: '已完成',
};

function ItemRow({ item }: { item: Pick<FlowItem, 'id' | 'title' | 'lane' | 'verify' | 'accept'> & { status?: FlowItem['status'] } }) {
  const icon = item.status === 'done' ? 'CircleCheck' : item.status === 'blocked' ? 'CircleAlert' : 'CircleDashed';
  return <li>
    <Icon name={icon} size={15} className={item.status === 'done' ? 'green' : item.status === 'blocked' ? 'orange' : 'dim'} />
    <div>
      <span>{item.id}. {item.title}</span>{item.lane && <span className="lane">lane {item.lane}</span>}
      {(item.verify || item.accept.length > 0) && <small>{item.verify || '验收：' + item.accept.join('；')}</small>}
    </div>
  </li>;
}

/** Requirements of this chat's current train task and how far each one is. */
export function FlowPanel({ task, session }: { task: Task; session: Session }) {
  const { sendMessage, setActivePage, showToast, useMock } = useRelay();
  const [busy, setBusy] = useState(false);
  const items = task.context?.items ?? [];
  const open = unfinishedItems(items);
  const idle = session.status !== 'running' && session.status !== 'needs_you';
  const active = ['running', 'repairing', 'frozen', 'interrupted'].includes(task.status);
  async function run(work: () => Promise<unknown>) {
    setBusy(true);
    try { await work(); } catch (err) { showToast(err instanceof Error ? err.message : String(err)); } finally { setBusy(false); }
  }
  return <details className="flow-items" open={task.status !== 'boarded'}>
    <summary>
      <Icon name="ListChecks" size={16} className="blue" />
      <b>{items.length - open.length}/{items.length} 项需求</b>
      <span className="cut">{STATUS[task.status] ?? task.status}</span>
      <Icon name="ChevronRight" size={14} className="chev dim push" />
    </summary>
    <ul>{items.map(x => <ItemRow key={x.id} item={x} />)}</ul>
    <div className="row wrap">
      {active && idle && open.length > 0 && <button type="button" className="btn tiny primary" disabled={busy}
        onClick={() => void run(() => sendMessage(session.id, buildContinuePrompt(items)))}>继续未完成的 {open.length} 项</button>}
      {active && idle && task.status !== 'interrupted' && <button type="button" className="btn tiny" disabled={busy}
        title="工作树保留，其他对话可以开始新的需求"
        onClick={() => void run(() => updateTask(task.id, { status: 'interrupted' }, useMock))}>暂停，让出项目</button>}
      <button type="button" className="btn tiny" onClick={() => setActivePage('pool')}>
        {task.status === 'boarded' ? '去发布班车 PR' : '在需求池查看'}
      </button>
    </div>
  </details>;
}

/** relay-plan / relay-report blocks inside a reply, shown as a list instead of JSON. */
export function FlowBlockCard({ kind, body }: { kind: string; body: string }) {
  const block = parseFlowBody(kind, body);
  if (!block) return null;
  return <div className="flow-items">
    <b>{block.kind === 'plan' ? `拆解出 ${block.items.length} 项需求` : '完成情况'}</b>
    <ul>
      {block.kind === 'plan'
        ? block.items.map((x, i) => <ItemRow key={i} item={{ ...x, id: i + 1 }} />)
        : block.items.map(x => <ItemRow key={x.id} item={{ id: x.id, title: x.verify || '没有写验证结果', accept: [], status: x.status === 'done' && !x.verify ? 'todo' : x.status }} />)}
    </ul>
  </div>;
}
