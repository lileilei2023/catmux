import { useState } from 'react';
import type { NeedsYouItem } from '@relay/shared';
import { Icon } from './Icon';

const RISKY = /rm\s+-rf|push\s+--force|reset\s+--hard|\.env|\.ssh|\.github\/workflows|sudo|curl\s+.*\|/i;

type Fields = Record<string, unknown>;
const first = (keys: string[], ...sources: Fields[]): string | null => {
  for (const source of sources) for (const key of keys) {
    const value = source[key];
    if (typeof value === 'string' && value.trim()) return value;
  }
  return null;
};

/** What the agent wants to do, in full, with a yes and a no. */
export function PermissionCard({ item, titled = true, onResolve, onOpenSession, onOpenTerminal }: {
  item: NeedsYouItem;
  titled?: boolean;
  onResolve: (id: string, decision: 'approve' | 'deny' | 'dismiss') => Promise<void> | void;
  onOpenSession?: (sessionId: string) => void;
  onOpenTerminal?: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const payload = (item.payload ?? {}) as Fields;
  const raw = payload.toolInput ?? payload.tool_input ?? payload.input;
  const input = (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as Fields;
  const tool = first(['tool_name', 'toolName', 'tool'], payload);
  const command = first(['command', 'cmd'], payload, input);
  const target = first(['filePath', 'file_path', 'path', 'target', 'pattern', 'url'], payload, input);
  const cwd = first(['cwd', 'worktree_path', 'worktreePath'], payload, input);
  const reason = first(['reason', 'message', 'detail'], payload) ?? first(['description'], input);
  const risk = payload.risk ?? payload.riskLevel ?? payload.risk_level;
  const risky = risk === 'high' || risk === 'critical' || RISKY.test(`${command ?? ''} ${target ?? ''}`);

  if (item.status !== 'pending') {
    const approved = item.resolution?.decision === 'approve';
    return <div className="need row"><Icon name={approved ? 'CircleCheck' : 'ShieldX'} size={16} className={approved ? 'green' : 'red'} />
      {approved ? '已允许' : '已拒绝'}{tool ? `：${tool}` : ''}</div>;
  }
  const decide = async (decision: 'approve' | 'deny' | 'dismiss') => {
    setBusy(true);
    try { await onResolve(item.id, decision); } finally { setBusy(false); }
  };

  return <div className="need" role="group" aria-label={item.title || '请求权限'}>
    {titled && <b className="row"><Icon name="ShieldAlert" size={16} className="orange" />{item.title || '请求权限'}</b>}
    {reason && reason !== item.title && <p>{reason}</p>}
    {(command || target) && <pre className="need-tail">{command ? `$ ${command}` : target}{command && target && target !== command ? `\n${target}` : ''}{cwd ? `\n${cwd}` : ''}</pre>}
    {risky && <p className="row red"><Icon name="CircleAlert" size={14} />这一步风险较高，看清楚再允许。</p>}
    {!command && !target && Object.keys(input).length > 0 && <pre className="need-tail">{JSON.stringify(input, null, 2)}</pre>}
    <div className="row wrap">
      <button type="button" className="btn primary" disabled={busy} onClick={() => void decide('approve')}>允许一次</button>
      <button type="button" className="btn" disabled={busy} onClick={() => void decide('deny')}>拒绝</button>
      {onOpenTerminal && <button type="button" className="btn" onClick={onOpenTerminal}>打开终端</button>}
      {onOpenSession && <button type="button" className="btn" onClick={() => onOpenSession(item.session_id)}>打开对话</button>}
      <button type="button" className="textbtn" disabled={busy} onClick={() => void decide('dismiss')}>忽略</button>
    </div>
  </div>;
}
