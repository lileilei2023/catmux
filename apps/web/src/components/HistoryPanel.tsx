import { useMemo, useState } from 'react';
import { useRelay } from '../store/RelayContext';
import { AgentIcon } from './ModelEffortPicker';
import { Icon } from './Icon';

function ago(ts: number): string {
  const min = Math.max(0, Math.round((Date.now() - ts) / 60000));
  if (min < 1) return '刚刚';
  if (min < 60) return `${min} 分钟前`;
  if (min < 1440) return `${Math.floor(min / 60)} 小时前`;
  return `${Math.floor(min / 1440)} 天前`;
}

/** Relay's own chats, archived ones included. */
export function HistoryPanel() {
  const { sessions, projects, activeProjectId, activeSessionId, selectSession } = useRelay();
  const [all, setAll] = useState(false);
  const [query, setQuery] = useState('');
  const list = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return sessions
      .filter(s => (all || s.project_id === activeProjectId) && (!needle || s.title.toLowerCase().includes(needle)))
      .sort((a, b) => (b.last_active_at ?? b.updated_at) - (a.last_active_at ?? a.updated_at));
  }, [sessions, all, query, activeProjectId]);
  return <>
    <div className="row ins-toolbar">
      <b>对话历史</b><span className="small">{list.length}</span>
      <span className="push" />
      <button type="button" className={`btn tiny ${all ? '' : 'tint'}`} onClick={() => setAll(false)}>本项目</button>
      <button type="button" className={`btn tiny ${all ? 'tint' : ''}`} onClick={() => setAll(true)}>全部</button>
    </div>
    <div className="ins-search">
      <Icon name="Search" size={13} className="dim" />
      <input type="text" value={query} onChange={e => setQuery(e.target.value)} placeholder="搜索标题…" aria-label="搜索对话" />
    </div>
    <div className="tree">
      {list.map(s => <button key={s.id} type="button" className={`history-row ${s.id === activeSessionId ? 'sel' : ''}`}
        onClick={() => selectSession(s.id, true)}>
        <span className="cut">{s.title}</span>
        <small className="row">
          <AgentIcon agent={s.agent_cli ?? 'claude'} size={13} />
          {all && <span className="cut">{projects.find(p => p.id === s.project_id)?.name}</span>}
          <span>{ago(s.last_active_at ?? s.updated_at)}</span>
          {s.model && <span className="cut">{s.model}</span>}
          {s.archived && <span>已归档</span>}
        </small>
      </button>)}
      {!list.length && <div className="tree-note">没有匹配的对话</div>}
    </div>
  </>;
}
