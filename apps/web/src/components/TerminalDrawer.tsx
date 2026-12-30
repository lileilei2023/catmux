import { useEffect, useRef, useState } from 'react';
import type { Session } from '@relay/shared';
import type { Terminal } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';
import { apiClient } from '../api/client';
import { useRelay } from '../store/RelayContext';
import { Icon } from './Icon';

export function TerminalDrawer({ session }: { session: Session }) {
  const { terminalOpen, setTerminalOpen, remoteHosts } = useRelay();
  if (session.runner_mode !== 'native' || session.archived) return null;
  const host = remoteHosts.find(h => h.id === session.remote_host_id);
  const label = session.remote_host_id ? 'SSH · ' + (host?.name ?? '远端') : '本地终端';
  if (!terminalOpen) return (
    <div className="term-drawer collapsed">
      <div className="row term-head">
        <Icon name="Terminal" size={15} />
        <b>{label}</b>
        <span className="mono cut" title={session.cwd}>{session.cwd}</span>
        <button type="button" className="btn tiny push" onClick={() => setTerminalOpen(true)}>展开终端</button>
      </div>
    </div>
  );
  return <TerminalView key={session.id} session={session} label={label} />;
}

function TerminalView({ session, label }: { session: Session; label: string }) {
  const { showToast, subscribeTerminal, resizeTerminal, sendTerminalInput, setTerminalOpen, sseStatus } = useRelay();
  const container = useRef<HTMLDivElement>(null);
  const terminal = useRef<Terminal | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [status, setStatus] = useState('正在连接…');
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
  const id = session.id;
  const ended = ['interrupted', 'error', 'done'].includes(session.status);

  useEffect(() => {
    const el = container.current;
    if (!el) return;
    let disposed = false;
    let observer: ResizeObserver | undefined;
    let lastSeq = 0;
    let ready = false;
    let queue: Promise<void> = Promise.resolve();
    const buffered: { sequence?: number; data: string }[] = [];
    function output(chunk: { sequence?: number; data: string }) {
      if (chunk.sequence !== undefined && chunk.sequence <= lastSeq) return;
      lastSeq = chunk.sequence ?? lastSeq;
      terminal.current?.write(chunk.data);
    }
    const unsubscribe = subscribeTerminal(chunk => {
      if (chunk.sessionId !== id) return;
      if (!ready) buffered.push(chunk);
      else output(chunk);
    });
    setStatus('正在连接…');
    async function connect() {
      const [{ Terminal }, { FitAddon }, snapshot] = await Promise.all([
        import('@xterm/xterm'), import('@xterm/addon-fit'), apiClient.getTerminalScreen(id),
      ]);
      if (disposed || !el) return;
      const active = snapshot.active && !ended && (sseStatus === 'connected' || sseStatus === 'mock');
      const term = new Terminal({
        cols: snapshot.cols, rows: snapshot.rows, scrollback: 3000,
        fontFamily: 'Menlo, Monaco, Consolas, monospace', fontSize: 13, lineHeight: 1.2,
        cursorBlink: active, disableStdin: !active,
        theme: { background: '#1f1e1c', foreground: '#edebe3', cursor: '#c5bcff', selectionBackground: '#444874' },
      });
      terminal.current = term;
      const fit = new FitAddon();
      term.loadAddon(fit);
      term.open(el);
      lastSeq = snapshot.sequence;
      // Restore the VT state before processing live deltas or accepting input.
      term.write(snapshot.data, () => {
        if (disposed) return;
        ready = true;
        buffered.forEach(output);
        buffered.length = 0;
        setStatus(active ? '' : '未连接 · 只读');
        if (active) {
          term.onData(data => {
            // Serialize HTTP writes so arrow keys, IME text and paste stay ordered.
            queue = queue.then(() => sendTerminalInput(id, data));
          });
          term.focus();
        }
        let previous = '';
        const sync = () => {
          if (disposed || !el.clientWidth || !el.clientHeight) return;
          fit.fit();
          const size = term.cols + 'x' + term.rows;
          if (active && size !== previous) {
            previous = size;
            queue = queue.then(() => resizeTerminal(id, term.cols, term.rows));
          }
        };
        observer = new ResizeObserver(sync);
        observer.observe(el);
        sync();
      });
    }
    void connect().catch(() => { if (!disposed) setStatus('连接失败'); });
    return () => {
      disposed = true;
      unsubscribe();
      observer?.disconnect();
      terminal.current?.dispose();
      terminal.current = null;
    };
  }, [id, ended, retry, sseStatus, subscribeTerminal, resizeTerminal, sendTerminalInput]);

  return (
    <section className={'term-drawer' + (expanded ? ' expanded' : '')} aria-label="交互终端">
      <div className="row term-head">
        <Icon name="Terminal" size={15} />
        <b>{label}</b>
        <span className="mono cut" title={session.cwd}>{session.cwd}</span>
        <span className="push" role="status">{status}</span>
        {status === '未连接 · 只读' && sseStatus === 'connected' && (
          <button className="term-key" disabled={connecting} onClick={() => void reconnect()}>
            {connecting ? '连接中…' : '重新连接'}
          </button>
        )}
        {status === '连接失败' && <button className="term-key" onClick={() => setRetry(n => n + 1)}>重试</button>}
        <button type="button" className="icon" aria-label={expanded ? '还原终端' : '最大化终端'}
          onClick={() => { setExpanded(v => !v); terminal.current?.focus(); }}>
          <Icon name="Maximize2" size={14} />
        </button>
        <button type="button" className="icon" aria-label="收起终端" onClick={() => setTerminalOpen(false)}>
          <Icon name="ChevronDown" size={16} />
        </button>
      </div>
      <div className="term-output" ref={container} />
    </section>
  );
}
