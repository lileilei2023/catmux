import { useMemo, useRef, useState } from 'react';
import type { Session } from '@relay/shared';
import type { Terminal } from '@xterm/xterm';
import { apiClient } from '../api/client';
import { useHereName } from '../store/place';
import { useRelay } from '../store/RelayContext';
import { Icon } from './Icon';
import { LiveTerminal, type TerminalSource, type TerminalStatus } from './LiveTerminal';

export function TerminalDrawer({ session }: { session: Session }) {
  const { terminalOpen, setTerminalOpen, remoteHosts } = useRelay();
  const hereName = useHereName();
  if (session.runner_mode !== 'native' || session.archived) return null;
  const host = remoteHosts.find(h => h.id === session.remote_host_id);
  const label = session.remote_host_id ? 'SSH · ' + (host?.name ?? '远端') : hereName === '本机' ? '本地终端' : hereName;
  // Closed, it is a button in the status bar; only a question brings it up.
  if (!terminalOpen && session.status !== 'needs_you') return null;
  if (!terminalOpen) return (
    <div className="term-drawer collapsed">
      <div className="row term-head">
        <Icon name="Terminal" size={15} />
        <b>{label}</b>
        <span className="mono cut" title={session.cwd}>{session.cwd}</span>
        {session.status === 'needs_you' && <span className="small" role="status">等待你的操作</span>}
        <button type="button" className={`btn tiny push${session.status === 'needs_you' ? ' tint' : ''}`}
          aria-expanded={false} onClick={() => setTerminalOpen(true)}>展开终端</button>
      </div>
    </div>
  );
  return <TerminalView key={session.id} session={session} label={label} />;
}

const STATUS: Record<TerminalStatus, string> = { connecting: '正在连接…', live: '', readonly: '未连接 · 只读', failed: '连接失败' };

function TerminalView({ session, label }: { session: Session; label: string }) {
  const { showToast, resizeTerminal, sendTerminalInput, setTerminalOpen, sseStatus } = useRelay();
  const terminal = useRef<Terminal | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [status, setStatus] = useState<TerminalStatus>('connecting');
  const [retry, setRetry] = useState(0);
  const [connecting, setConnecting] = useState(false);
  async function reconnect() {
    setConnecting(true);
    try {
      await apiClient.connectTerminal(session.id);
      setRetry(n => n + 1);
    } catch (err) {
      showToast(err instanceof Error ? err.message : '终端连接失败');
    } finally {
      setConnecting(false);
    }
  }
  const { id } = session;
  const source = useMemo((): TerminalSource => ({
    id, load: () => apiClient.getTerminalScreen(id), send: data => sendTerminalInput(id, data), resize: (cols, rows) => resizeTerminal(id, cols, rows),
  }), [id, sendTerminalInput, resizeTerminal]);

  return (
    <section className={'term-drawer' + (expanded ? ' expanded' : '')} aria-label="交互终端">
      <div className="row term-head">
        <Icon name="Terminal" size={15} />
        <b>{label}</b>
        <span className="mono cut" title={session.cwd}>{session.cwd}</span>
        <span className="push" role="status">{STATUS[status]}</span>
        {status === 'readonly' && sseStatus === 'connected' && (
          <button className="term-key" disabled={connecting} onClick={() => void reconnect()}>
            {connecting ? '连接中…' : '重新连接'}
          </button>
        )}
        {status === 'failed' && <button className="term-key" onClick={() => setRetry(n => n + 1)}>重试</button>}
        <button type="button" className="icon" aria-label={expanded ? '还原终端' : '最大化终端'}
          onClick={() => { setExpanded(v => !v); terminal.current?.focus(); }}>
          <Icon name="Maximize2" size={14} />
        </button>
        <button type="button" className="icon" aria-label="收起终端" onClick={() => setTerminalOpen(false)}>
          <Icon name="ChevronDown" size={16} />
        </button>
      </div>
      <LiveTerminal source={source} ended={['interrupted', 'error', 'done'].includes(session.status)} attempt={retry} onStatus={setStatus} terminalRef={terminal} />
    </section>
  );
}
