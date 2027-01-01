import type { HomeEntry, Item } from '@relay/shared';
import { useRelay } from '../store/RelayContext';
import { formatAgo, formatWhen } from '../utils/format';
import { Icon } from './Icon';
import { Way } from './Stages';

export const ITEM_STATUS: Record<Item['status'], string> = {
  todo: '还没开始', doing: '进行中', blocked: '需要你', ready: '等发车', done: '已完成', cancelled: '已取消',
};

export function ItemStatusIcon({ status, needsYou = false }: { status: Item['status']; needsYou?: boolean }) {
  if (!needsYou && status === 'done') return <Icon name="CircleCheck" size={16} className="green" />;
  if (!needsYou && status === 'cancelled') return <Icon name="Ban" size={16} className="dim" />;
  if (!needsYou && status === 'todo') return <Icon name="CircleDashed" size={16} className="dim" />;
  return <i className={`st st-${needsYou ? 'blocked' : status}`} aria-hidden="true" />;
}

/** One requirement on one line; on a narrow screen the step goes under the title. */
export function ItemRow({ entry, needsYou = false, project, tag }: { entry: HomeEntry; needsYou?: boolean; project?: string; tag?: string }) {
  const { openItem } = useRelay();
  const { item } = entry;
  const step = entry.step || ITEM_STATUS[item.status];
  return <button type="button" className={`item-row ${item.status === 'done' || item.status === 'cancelled' ? 'is-closed' : ''}`}
    aria-label={`#${item.number} ${item.title}，${step}${entry.unseen ? '，有新进展' : ''}`} onClick={() => openItem(item.id)}>
    <ItemStatusIcon status={item.status} needsYou={needsYou} />
    <span className="item-no">#{item.number}</span>
    <span className="item-main">
      <span className="item-title" title={item.title}>{item.title}</span>
      <span className="item-step">{project && <span className="item-project">{project}</span>}{tag && <span className="item-project">{tag}</span>}{entry.builder?.agent === 'codex' && !/Codex/.test(step) && <span className="item-project">Codex</span>}<Way stages={entry.stages} />{step}</span>
    </span>
    {entry.unseen && <span className="dot blue" title="有新进展" />}
    <time title={formatWhen(item.updated_at)}>{formatAgo(item.updated_at)}</time>
  </button>;
}
