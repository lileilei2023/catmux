import { useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent, type ReactNode } from 'react';
import { parseLocalAddress, previewHost, type ChatTab, type Session } from '@relay/shared';
import { addTab, closeTab, connectTab, resizeTab, setTabUrl, typeInTab } from '../api/tabsApi';
import { errorText } from '../api/request';
import { useRelay } from '../store/RelayContext';
import { useKept } from '../store/useKept';
import { ContextMenu, useContextMenu } from './ContextMenu';
import { Icon } from './Icon';
import type { IconName } from './icons';
import { LiveTerminal, type TerminalSource, type TerminalStatus } from './LiveTerminal';

const ICON: Record<ChatTab['kind'], IconName> = { terminal: 'Terminal', browser: 'Globe' };

/** The page under the tab's own name, on the port this page came from: that also holds through a tunnel. */
function previewUrl(tab: ChatTab): string | null {
  if (!tab.url) return null;
  const { pathname, search, hash } = new URL(tab.url);
  return `http://${previewHost(tab.id)}${window.location.port ? `:${window.location.port}` : ''}${pathname}${search}${hash}`;
}

function BrowserTab({ tab, session, shown }: { tab: ChatTab; session: Session; shown: boolean }) {
  const { remoteHosts } = useRelay();
  const [text, setText] = useState(tab.url ?? '');
  const [error, setError] = useState<string | null>(null);
  const [version, setVersion] = useState(0);
  const [loading, setLoading] = useState(Boolean(tab.url));
  const input = useRef<HTMLInputElement>(null);
  const src = previewUrl(tab);
  useEffect(() => { setText(tab.url ?? ''); setError(null); setLoading(Boolean(tab.url)); }, [tab.url]);
  useEffect(() => { if (shown && !tab.url) input.current?.focus(); }, [shown, tab.url]);
  const again = () => { setLoading(true); setVersion(n => n + 1); };
  async function go(e: FormEvent) {
    e.preventDefault();
    const url = parseLocalAddress(text);
    if (!url) return setError('只能打开这台机器自己的网页：输入端口（3000）或 localhost 地址');
    setError(null);
    input.current?.blur();
    if (url === tab.url) { setText(url); return again(); }
    try { await setTabUrl(tab.id, url); } catch (err) { setError(errorText(err)); }
  }
  const where = session.remote_host_id ? `「${remoteHosts.find(h => h.id === session.remote_host_id)?.name ?? '远端'}」` : '本机';
  return <section className="tab-browser" aria-label={tab.title}>
    <form className="row browser-bar" onSubmit={e => void go(e)}>
      <button type="button" className="icon" aria-label="刷新" title="重新打开这个地址" disabled={!src} onClick={again}>
        <Icon name={loading ? 'LoaderCircle' : 'RotateCcw'} size={15} className={loading ? 'spin' : ''} /></button>
      <input ref={input} value={text} onChange={e => setText(e.target.value)} onFocus={e => e.target.select()} aria-label="地址" aria-invalid={!!error}
        placeholder={`${where}的端口或 localhost 地址，如 3000`} spellCheck={false} autoCapitalize="off" autoComplete="off" />
      {src ? <a className="icon" href={src} target="_blank" rel="noopener noreferrer" aria-label="在系统浏览器打开" title="在系统浏览器打开"><Icon name="ExternalLink" size={15} /></a>
        : <button type="submit" className="btn tiny" disabled={!text.trim()}>打开</button>}
    </form>
    {error && <div className="notice err" role="alert">{error}</div>}
    {src ? <iframe key={version} src={src} title={tab.title} onLoad={() => setLoading(false)} referrerPolicy="no-referrer"
      sandbox="allow-scripts allow-same-origin allow-forms allow-modals allow-popups allow-downloads" />
      : <div className="empty-state"><h3>看{where}上的网页</h3><p>输入端口或 localhost 地址，比如 3000 或 localhost:5173/admin。{session.remote_host_id ? '通过 SSH 连过去，不用在那台机器上开放端口。' : ''}</p></div>}
  </section>;
}

function TerminalTab({ tab, session }: { tab: ChatTab; session: Session }) {
  const { remoteHosts, showToast, sseStatus } = useRelay();
  const [status, setStatus] = useState<TerminalStatus>('connecting');
  const [attempt, setAttempt] = useState(0);
  const anew = useRef(false);
  const { id, state } = tab;
  const source = useMemo((): TerminalSource => ({
    id,
    load: async size => {
      const res = await connectTab(id, { ...size, anew: anew.current });
      anew.current = false;
      return { ...res, active: res.tab.state === 'open' };
    },
    send: async data => { await typeInTab(id, data).catch(err => showToast(errorText(err))); },
    resize: async (cols, rows) => { await resizeTab(id, cols, rows).catch(() => {}); },
  }), [id, showToast]);
  // The machine answered only after the first try had given up waiting.
  useEffect(() => {
    if (state === 'open' && status === 'readonly' && sseStatus === 'connected') setAttempt(n => n + 1);
  }, [state, status, sseStatus]);
  const host = remoteHosts.find(h => h.id === session.remote_host_id);
  const ended = state === 'ended';
  return <section className="tab-terminal" aria-label={tab.title}>
    <div className="row term-head">
      <b>{session.remote_host_id ? `SSH · ${host?.name ?? '远端'}` : '本机'}</b>
      <span className="mono cut" title={session.cwd}>{session.cwd}</span>
      <span className="push" role="status">{ended ? tab.note ?? '已结束' : tab.note ?? (status === 'failed' ? '连接失败' : status === 'live' ? '' : '正在连接…')}</span>
      {(ended || status === 'failed') && <button type="button" className="term-key" onClick={() => { anew.current = ended; setAttempt(n => n + 1); }}>
        {ended ? '重新打开' : '重试'}</button>}
    </div>
    <LiveTerminal source={source} ended={ended && !anew.current} attempt={attempt} onStatus={setStatus} />
  </section>;
}

/** The chat itself, and what was opened next to it. Tabs that were looked at stay as they are while another one is in front. */
export function ChatTabs({ session, children }: { session: Session; children: ReactNode }) {
  const { tabsBySession, showToast, composerDraftSeed, chatAnchor, terminalOpen } = useRelay();
  const tabs = tabsBySession[session.id];
  const [chosen, choose] = useKept(`relay_tab:${session.id}`, 'chat');
  const [visited, setVisited] = useState<string[]>([]);
  const [adding, setAdding] = useState(false);
  const { menu, openMenuAt, closeMenu } = useContextMenu();
  const bar = useRef<HTMLDivElement>(null);
  // Until the list is there, a chosen tab may still exist.
  const front = chosen === 'chat' || (tabs && !tabs.some(t => t.id === chosen)) ? 'chat' : chosen;
  useEffect(() => { setVisited(prev => (prev.includes(front) ? prev : [...prev, front])); }, [front]);
  useEffect(() => { bar.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' }); }, [front, tabs?.length]);

  // Something elsewhere on the page leads into the chat: a text to send, a place in it, or Claude's own terminal.
  const called = useRef({ composerDraftSeed, chatAnchor, terminalOpen });
  useEffect(() => {
    const before = called.current;
    called.current = { composerDraftSeed, chatAnchor, terminalOpen };
    if (composerDraftSeed !== before.composerDraftSeed || (chatAnchor && chatAnchor !== before.chatAnchor) || (terminalOpen && !before.terminalOpen)) choose('chat');
  }, [composerDraftSeed, chatAnchor, terminalOpen, choose]);

  async function add(kind: ChatTab['kind']) {
    if (adding) return;
    setAdding(true);
    try { choose((await addTab(session.id, { kind })).id); } catch (err) { showToast(errorText(err)); } finally { setAdding(false); }
  }
  async function close(tab: ChatTab) {
    if (front === tab.id) {
      const at = tabs!.indexOf(tab);
      choose(tabs![at + 1]?.id ?? tabs![at - 1]?.id ?? 'chat');
    }
    try { await closeTab(tab.id); } catch (err) { showToast(errorText(err)); }
  }
  const onKey = (e: KeyboardEvent) => {
    const step = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
    if (!step) return;
    e.preventDefault();
    const all = ['chat', ...(tabs ?? []).map(t => t.id)];
    const next = all[(all.indexOf(front) + step + all.length) % all.length];
    choose(next);
    document.getElementById(`chat-tab-${next}`)?.focus();
  };
  const button = (id: string, icon: IconName, label: string) => <button id={`chat-tab-${id}`} type="button" role="tab" className="chat-tab-main"
    aria-selected={front === id} aria-controls={`chat-pane-${id}`} tabIndex={front === id ? 0 : -1} onClick={() => choose(id)}>
    <Icon name={icon} size={13} /><span className="cut">{label}</span></button>;

  return <>
    <div className="chat-tabs">
      <div className="chat-tablist" role="tablist" aria-label="对话的标签" ref={bar} onKeyDown={onKey}>
        <span className={`chat-tab ${front === 'chat' ? 'sel' : ''}`}>{button('chat', 'MessageSquare', '对话')}</span>
        {tabs?.map(tab => <span key={tab.id} className={`chat-tab ${front === tab.id ? 'sel' : ''} ${tab.state === 'ended' ? 'is-ended' : ''}`}>
          {button(tab.id, ICON[tab.kind], tab.title)}
          <button type="button" className="icon" aria-label={`关闭${tab.title}`} title={tab.kind === 'browser' ? '关闭' : '关闭，并结束里面运行的程序'} onClick={() => void close(tab)}><Icon name="X" size={12} /></button>
        </span>)}
      </div>
      {!session.archived && <button type="button" className="icon" aria-label="新开标签" title="新开标签" aria-haspopup="menu" disabled={adding} onClick={e => {
        const at = e.currentTarget.getBoundingClientRect();
        openMenuAt(at.left, at.bottom + 4, [
          { id: 'terminal', label: '终端', icon: 'Terminal', onSelect: () => add('terminal') },
          { id: 'browser', label: '浏览器', icon: 'Globe', onSelect: () => add('browser') },
        ]);
      }}>
        <Icon name={adding ? 'LoaderCircle' : 'Plus'} size={15} className={adding ? 'spin' : ''} /></button>}
    </div>
    <ContextMenu menu={menu} onClose={closeMenu} />
    <div id="chat-pane-chat" className="chat-pane" role="tabpanel" aria-labelledby="chat-tab-chat" hidden={front !== 'chat'}>{children}</div>
    {tabs?.filter(tab => tab.id === front || visited.includes(tab.id)).map(tab => <div key={tab.id} id={`chat-pane-${tab.id}`} className="chat-pane" role="tabpanel"
      aria-labelledby={`chat-tab-${tab.id}`} hidden={front !== tab.id}>
      {tab.kind === 'browser' ? <BrowserTab tab={tab} session={session} shown={front === tab.id} /> : <TerminalTab tab={tab} session={session} />}</div>)}
  </>;
}
