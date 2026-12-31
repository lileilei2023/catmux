import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import type { ChatTab, Session } from '@relay/shared';
import { addTab, closeTab, connectTab, resizeTab, typeInTab } from '../api/tabsApi';
import { errorText } from '../api/request';
import { useRelay } from '../store/RelayContext';
import { useKept } from '../store/useKept';
import { Icon } from './Icon';
import type { IconName } from './icons';
import { LiveTerminal, type TerminalSource, type TerminalStatus } from './LiveTerminal';

const ICON: Record<ChatTab['kind'], IconName> = { terminal: 'Terminal' };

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
          <button type="button" className="icon" aria-label={`关闭${tab.title}`} title="关闭，并结束里面运行的程序" onClick={() => void close(tab)}><Icon name="X" size={12} /></button>
        </span>)}
      </div>
      {!session.archived && <button type="button" className="icon" aria-label="新开标签" title="新开终端" disabled={adding} onClick={() => void add('terminal')}>
        <Icon name={adding ? 'LoaderCircle' : 'Plus'} size={15} className={adding ? 'spin' : ''} /></button>}
    </div>
    <div id="chat-pane-chat" className="chat-pane" role="tabpanel" aria-labelledby="chat-tab-chat" hidden={front !== 'chat'}>{children}</div>
    {tabs?.filter(tab => tab.id === front || visited.includes(tab.id)).map(tab => <div key={tab.id} id={`chat-pane-${tab.id}`} className="chat-pane" role="tabpanel"
      aria-labelledby={`chat-tab-${tab.id}`} hidden={front !== tab.id}><TerminalTab tab={tab} session={session} /></div>)}
  </>;
}
