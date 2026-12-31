import { parseFlowBody, type FlowItem } from '@relay/shared';
import { Icon } from './Icon';

function ItemRow({ item }: { item: Pick<FlowItem, 'id' | 'title' | 'lane' | 'verify' | 'accept'> & { agent?: string; status?: FlowItem['status'] } }) {
  const icon = item.status === 'done' ? 'CircleCheck' : item.status === 'blocked' ? 'CircleAlert' : 'CircleDashed';
  return <li>
    <Icon name={icon} size={15} className={item.status === 'done' ? 'green' : item.status === 'blocked' ? 'orange' : 'dim'} />
    <div>
      <span>{item.id}. {item.title}</span>{item.lane && <span className="lane">lane {item.lane}{item.agent === 'codex' && ' · Codex'}</span>}
      {(item.verify || item.accept.length > 0) && <small>{item.verify || '验收：' + item.accept.join('；')}</small>}
    </div>
  </li>;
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
