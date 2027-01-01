import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type FormEvent, type KeyboardEvent, type MouseEvent, type PointerEvent, type ReactNode } from 'react';
import { parseLocalAddress, previewHost, type ChatTab, type Session } from '@relay/shared';
import { closeTab, connectTab, renameTab, resizeTab, setTabUrl, typeInTab } from '../api/tabsApi';
import { errorText } from '../api/request';
import { useRelay } from '../store/RelayContext';
import { closeLauncher, openLauncher, useLauncher } from '../store/launcher';
import { setTabView, showTab, split, useTabView } from '../store/tabView';
import { useShortcuts } from '../store/useShortcuts';
import { copyToClipboard } from '../utils/format';
import { shortcutText } from '../utils/shortcuts';
import { ContextMenu, useContextMenu, type ContextMenuEntry } from './ContextMenu';
import { FileTab } from './FileTab';
import { Icon } from './Icon';
import type { IconName } from './icons';
import { LiveTerminal, type TerminalSource, type TerminalStatus } from './LiveTerminal';

export const TAB_ICON: Record<ChatTab['kind'], IconName> = { terminal: 'Terminal', browser: 'Globe', file: 'FileText' };

/** Two parts of a chat need this much room, and each of them that much. */
const ROOM = 900;
const LEAST = 340;
/** Chats seen since the page was loaded. */
const opened = new Set<string>();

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

/** The line between the chat and the tab beside it: drag it, use the arrow keys, or double-click for two halves. */
function Divider({ share, onShare }: { share: number; onShare: (share: number, done: boolean) => void }) {
  const [dragging, setDragging] = useState(false);
  const move = (el: HTMLElement, x: number, done: boolean) => {
    const { left, width } = el.parentElement!.getBoundingClientRect();
    onShare(Math.min(width - LEAST, Math.max(LEAST, x - left)) / width, done);
  };
  return <div className={`tab-divider ${dragging ? 'is-dragging' : ''}`} role="separator" aria-orientation="vertical" aria-label="调整左右宽度" aria-valuenow={Math.round(share * 100)}
    tabIndex={0} title="拖动调整宽度，双击恢复各一半"
    onPointerDown={(e: PointerEvent<HTMLDivElement>) => { if (e.button === 0) { e.preventDefault(); e.currentTarget.setPointerCapture(e.pointerId); setDragging(true); } }}
    onPointerMove={e => { if (dragging) move(e.currentTarget, e.clientX, false); }}
    onPointerUp={e => { if (dragging) { setDragging(false); move(e.currentTarget, e.clientX, true); } }}
    onPointerCancel={() => setDragging(false)} onDoubleClick={() => onShare(0.5, true)}
    onKeyDown={e => {
      const step = e.key === 'ArrowRight' ? 24 : e.key === 'ArrowLeft' ? -24 : 0;
      if (!step) return;
      e.preventDefault();
      const { left, width } = e.currentTarget.getBoundingClientRect();
      move(e.currentTarget, left + width / 2 + step, true);
    }} />;
}

/** The chat itself, and what was opened next to it. Tabs that were looked at stay as they are while another one is in front. */
export function ChatTabs({ session, children }: { session: Session; children: ReactNode }) {
  const { tabsBySession, showToast, composerDraftSeed, chatAnchor, terminalOpen, openTab, openPromptDialog, inspectorHidden, setInspectorHidden } = useRelay();
  const chat = session.id;
  const tabs = tabsBySession[chat];
  const view = useTabView(chat);
  const [visited, setVisited] = useState<string[]>([]);
  const launcher = useLauncher();
  const { menu, openMenu, closeMenu } = useContextMenu();
  const bar = useRef<HTMLDivElement>(null);
  const panes = useRef<HTMLDivElement>(null);
  const [room, setRoom] = useState(0);
  /** While the line is dragged, before it is kept. */
  const [share, setShare] = useState<number | null>(null);
  // Until the list is there, a chosen tab may still exist.
  const there = (id: string) => !tabs || tabs.some(t => t.id === id);
  const front = view.front === 'chat' || !there(view.front) ? 'chat' : view.front;
  // Next to the chat there is one place, and the tab chosen last has it.
  const second = front === 'chat' ? view.beside : front;
  const beside = view.beside !== null && room >= ROOM && second && there(second) ? second : null;
  const seen = (id: string) => id === front || id === beside || (id === 'chat' && beside !== null);
  const choose = (id: string) => showTab(chat, id);

  useLayoutEffect(() => {
    const el = panes.current!;
    const measure = () => setRoom(el.clientWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    split.shown = beside ? chat : null;
    return () => { split.shown = null; };
  }, [beside, chat]);
  useEffect(() => { setVisited(prev => [...prev, ...[front, beside].filter((id): id is string => id !== null && !prev.includes(id))]); }, [front, beside]);
  useEffect(() => { bar.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' }); }, [front, tabs?.length]);

  // Something elsewhere on the page leads into the chat: a text to send, a place in it, or Claude's own terminal.
  const called = useRef({ composerDraftSeed, chatAnchor, terminalOpen });
  useEffect(() => {
    const before = called.current;
    called.current = { composerDraftSeed, chatAnchor, terminalOpen };
    if (composerDraftSeed !== before.composerDraftSeed || (chatAnchor && chatAnchor !== before.chatAnchor) || (terminalOpen && !before.terminalOpen)) showTab(chat, 'chat');
  }, [composerDraftSeed, chatAnchor, terminalOpen, chat]);

  async function closeNow(gone: ChatTab[]) {
    const ids = gone.map(t => t.id);
    /** What takes the place of a closed tab: the one after it, or else the one before. */
    const after = (id: string) => {
      const at = tabs!.findIndex(t => t.id === id);
      const left = (t: ChatTab) => !ids.includes(t.id);
      return (tabs!.slice(at + 1).find(left) ?? tabs!.slice(0, at).reverse().find(left))?.id ?? null;
    };
    if (view.beside !== null && ids.includes(view.beside)) setTabView(chat, { beside: after(view.beside) });
    if (ids.includes(front)) setTabView(chat, { front: after(front) ?? 'chat' });
    try { await Promise.all(ids.map(closeTab)); } catch (err) { showToast(errorText(err)); }
  }
  function close(gone: ChatTab[]) {
    const running = gone.filter(t => t.kind === 'terminal' && t.state !== 'ended').length;
    if (gone.length < 2 || !running) return void closeNow(gone);
    openPromptDialog({
      mode: 'confirm', danger: true, title: `关闭 ${gone.length} 个标签？`, description: `其中 ${running} 个是终端，里面运行的程序会一起结束。`, confirmLabel: '关闭',
      onConfirm: () => closeNow(gone),
    });
  }
  function rename(tab: ChatTab) {
    openPromptDialog({
      title: '重命名标签', description: '留空就恢复原来的名称。', defaultValue: tab.title, placeholder: '标签名称', confirmLabel: '保存',
      onConfirm: async value => {
        if (value.trim() !== tab.title) await renameTab(tab.id, value).catch(err => showToast(errorText(err)));
      },
    });
  }
  /** The right panel gives way when that is enough. */
  function makeRoom(): boolean {
    if (room >= ROOM) return true;
    const panel = inspectorHidden || window.innerWidth <= 1060 ? 0 : document.querySelector('.inspect')?.getBoundingClientRect().width ?? 0;
    if (room + panel < ROOM) return false;
    setInspectorHidden(true);
    return true;
  }
  function putBeside(id: string) {
    if (!makeRoom()) return showToast('窗口太窄，放不下两栏');
    setTabView(chat, { front: id, beside: id });
  }
  // A chat that was left split opens that way; a panel opened again afterwards stays.
  const known = tabs !== undefined && room > 0;
  useEffect(() => {
    if (!known || opened.has(chat)) return;
    opened.add(chat);
    if (view.beside !== null && there(view.beside)) makeRoom();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chat, known]);
  const unsplit = () => setTabView(chat, { beside: null });
  const all = ['chat', ...(tabs ?? []).map(t => t.id)];
  const step = (by: number) => { const next = all[(all.indexOf(front) + by + all.length) % all.length]; choose(next); return next; };
  const frontTab = tabs?.find(t => t.id === front);
  useShortcuts({
    ...(session.archived ? {} : { terminal: () => void openTab(chat, 'terminal') }),
    ...(frontTab ? { close: () => close([frontTab]) } : {}),
    prev: () => step(-1), next: () => step(1),
  });

  function menuOf(tab: ChatTab): ContextMenuEntry[] {
    const at = tabs!.indexOf(tab);
    const address = tab.path ?? tab.url;
    const [others, right] = [tabs!.filter(t => t !== tab), tabs!.slice(at + 1)];
    return [
      ...(tab.kind === 'file' ? [] : [{ id: 'rename', label: '重命名', icon: 'Pencil' as const, onSelect: () => rename(tab) }]),
      ...(address ? [{ id: 'copy', label: tab.path ? '复制路径' : '复制地址', icon: 'Copy' as const, onSelect: async () => showToast(await copyToClipboard(address) ? '已复制' : '复制失败') }] : []),
      beside === tab.id ? { id: 'beside', label: '结束并排', icon: 'Columns2', onSelect: unsplit }
        : { id: 'beside', label: '并排显示', icon: 'Columns2', onSelect: () => putBeside(tab.id) },
      { type: 'separator' },
      { id: 'close', label: '关闭', icon: 'X', shortcut: tab.id === front ? shortcutText('close') : undefined, onSelect: () => close([tab]) },
      { id: 'others', label: '关闭其他', disabled: !others.length, onSelect: () => close(others) },
      { id: 'right', label: '关闭右侧', disabled: !right.length, onSelect: () => close(right) },
    ];
  }
  const onKey = (e: KeyboardEvent) => {
    const by = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
    if (!by || e.metaKey || e.ctrlKey || e.altKey) return;
    e.preventDefault();
    document.getElementById(`chat-tab-${step(by)}`)?.focus();
  };
  const button = (id: string, icon: IconName, label: string, title?: string) => <button id={`chat-tab-${id}`} type="button" role="tab" className="chat-tab-main" title={title}
    aria-selected={front === id} aria-controls={`chat-pane-${id}`} tabIndex={front === id ? 0 : -1} onClick={() => choose(id)}>
    <Icon name={icon} size={14} /><span className="cut">{label}</span></button>;
  const classes = (id: string) => `chat-tab ${front === id ? 'sel' : seen(id) ? 'is-beside' : ''}`;
  const splittable = beside ?? (front === 'chat' ? null : front);

  return <>
    <div className="chat-tabs">
      <div className="chat-tablist" role="tablist" aria-label="对话的标签" ref={bar} onKeyDown={onKey}>
        <span className={classes('chat')}>{button('chat', 'MessageSquare', '对话')}</span>
        {tabs?.map(tab => <span key={tab.id} className={`${classes(tab.id)} ${tab.state === 'ended' ? 'is-ended' : ''}`} onContextMenu={e => openMenu(e, menuOf(tab))}
          onMouseDown={(e: MouseEvent) => { if (e.button === 1) e.preventDefault(); }} onAuxClick={e => { if (e.button === 1) close([tab]); }}>
          {button(tab.id, TAB_ICON[tab.kind], tab.title, tab.path ?? tab.url ?? undefined)}
          <button type="button" className="icon" aria-label={`关闭${tab.title}`} title={tab.kind === 'terminal' ? '关闭，并结束里面运行的程序' : '关闭'} onClick={() => close([tab])}><Icon name="X" size={13} /></button>
        </span>)}
      </div>
      {!session.archived && <button type="button" className="icon" aria-label="新开标签" title="新开标签" aria-haspopup="dialog" aria-expanded={launcher !== null && launcher !== 'help' && !!launcher.at}
        data-launcher
        onClick={e => {
          if (launcher) return closeLauncher();
          const at = e.currentTarget.getBoundingClientRect();
          openLauncher('tab', { left: at.left, top: at.bottom + 4 });
        }}>
        <Icon name="Plus" size={15} /></button>}
      {splittable && <button type="button" className="icon push" aria-pressed={beside !== null} aria-label={beside ? '结束并排' : '并排显示'} title={beside ? '结束并排' : '和对话并排显示'}
        onClick={() => { if (beside) unsplit(); else putBeside(splittable); }}><Icon name="Columns2" size={15} /></button>}
    </div>
    <ContextMenu menu={menu} onClose={closeMenu} className="tab-menu" />
    <div ref={panes} className={`chat-panes ${beside ? 'is-split' : ''}`} style={{ '--share': share ?? view.share } as CSSProperties}>
      <div id="chat-pane-chat" className="chat-pane" role="tabpanel" aria-labelledby="chat-tab-chat" hidden={!seen('chat')}>{children}</div>
      {beside && <Divider share={share ?? view.share} onShare={(next, done) => { setShare(done ? null : next); if (done) setTabView(chat, { share: next }); }} />}
      {tabs?.filter(tab => seen(tab.id) || visited.includes(tab.id)).map(tab => {
        const shown = seen(tab.id);
        return <div key={tab.id} id={`chat-pane-${tab.id}`} className="chat-pane" role="tabpanel" aria-labelledby={`chat-tab-${tab.id}`} hidden={!shown}>
          {tab.kind === 'browser' ? <BrowserTab tab={tab} session={session} shown={shown} /> : tab.kind === 'file' ? <FileTab tab={tab} session={session} shown={shown} />
            : <TerminalTab tab={tab} session={session} />}</div>;
      })}
    </div>
  </>;
}
