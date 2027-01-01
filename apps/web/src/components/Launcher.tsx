import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { FLOW_AGENTS, parseLocalAddress, rootOf, type AgentCli, type Session } from '@relay/shared';
import { findFiles } from '../api/tabsApi';
import { closeLauncher, openLauncher, openShortcutHelp, useLauncher, type LauncherMode, type LauncherState } from '../store/launcher';
import { useRelay, type PageKey } from '../store/RelayContext';
import { showTab } from '../store/tabView';
import { useChatDefaults } from '../store/useChatDefaults';
import { useDeviceModels } from '../store/useDeviceModels';
import { useShortcuts } from '../store/useShortcuts';
import { basename } from '../utils/format';
import { rank, rankFiles } from '../utils/search';
import { SHORTCUTS, shortcutKeys, shortcutOf, shortcutText, type ShortcutId } from '../utils/shortcuts';
import { TAB_ICON } from './ChatTabs';
import { FileTypeBadge, Icon } from './Icon';
import type { IconName } from './icons';
import { AGENT_META, AgentIcon, modelUnavailable, onDevice } from './ModelEffortPicker';

interface Row { id: string; icon: ReactNode; label: string; hint?: string; shortcut?: ShortcutId; run: () => void }
interface Group { id: string; name?: string; rows: Row[] }

const PAGES: [PageKey, string, IconName][] = [['work', '工作台', 'PanelsTopLeft'], ['home', '主页', 'House'], ['schedule', '自动化', 'CalendarClock'], ['settings', '设置', 'Settings2']];
const HINT: Record<LauncherMode, string> = { tab: '搜索文件、对话，或输入 3000 打开网页', all: '搜索对话、文件和页面', files: '输入文件名' };
const WIDTH = 340;
const usedAt = (s: Session) => s.last_active_at ?? s.created_at;

/** The files that fit, and whether the answer is still on its way. */
function useFiles(chat: string | undefined, query: string): { files: string[]; waiting: boolean } {
  const [found, setFound] = useState<{ query: string; files: string[] }>({ query: '', files: [] });
  const wanted = chat && query ? query : '';
  useEffect(() => {
    if (!wanted) return;
    let stale = false;
    const timer = window.setTimeout(() => void findFiles(chat!, wanted).then(files => { if (!stale) setFound({ query: wanted, files: rankFiles(files, wanted) }); }), 150);
    return () => { stale = true; window.clearTimeout(timer); };
  }, [chat, wanted]);
  return { files: wanted ? found.files : [], waiting: wanted !== '' && found.query !== wanted };
}

function Palette({ mode, at }: LauncherState) {
  const {
    activeSession: chat, activeProject, sessions, projects, tabsBySession, setActivePage, selectSession, createSession,
    openTab, openFileTab, openNewSessionModal, showToast,
  } = useRelay();
  const [text, setText] = useState('');
  const query = text.trim();
  const [active, setActive] = useState(0);
  const list = useRef<HTMLDivElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const before = useRef(document.activeElement);
  const id = useId();
  const open = chat && !chat.archived ? chat : null;
  const root = open && rootOf(sessions, open);
  const hostId = chat ? chat.remote_host_id : activeProject?.remote_host_id;
  const { device } = useDeviceModels(hostId);
  const { modelFor, permissionFor } = useChatDefaults('claude');
  const { files, waiting } = useFiles(chat?.id, query);

  function newChat(agent: AgentCli) {
    const projectId = chat?.project_id ?? activeProject?.id;
    if (!projectId) return;
    const picked = onDevice(modelFor(agent), device);
    if (modelUnavailable(picked, device)) return showToast(`这台设备上的 ${AGENT_META[agent].label} 没有模型 ${picked.model}，请在「更多设置」里重新选择。`);
    void createSession({
      project_id: projectId, remote_host_id: hostId ?? null, cwd: chat?.cwd, runner_mode: 'native', agent_cli: agent, model: picked.model || null,
      effort: picked.effort, fast_mode: picked.fastMode, require_selected_model: true, permission_mode: permissionFor(agent),
      // Next to the chat on screen, as one more of its tabs; 更多设置 makes one of its own.
      ...(root ? { side: true, origin_session_id: root.id, group_name: root.group_name ?? null } : {}),
    });
    if (root) showTab(root.id, 'chat');
  }

  const groups = useMemo((): Group[] => {
    const icon = (name: IconName) => <Icon name={name} size={16} />;
    /** A tab belongs to the chat, which may be behind another page. */
    const inChat = (run: () => void) => () => { setActivePage('work'); run(); };
    const fileRows = (most: number): Row[] => files.slice(0, most).map(path => ({
      id: `file:${path}`, icon: <FileTypeBadge filename={path} />, label: basename(path), hint: path.slice(0, -basename(path).length - 1),
      run: inChat(() => void openFileTab(chat!.id, path)),
    }));
    if (mode === 'files') return [{ id: 'files', rows: fileRows(50) }];

    const tabs: Row[] = open ? [
      { id: 'terminal', icon: icon('Terminal'), label: '终端', shortcut: 'terminal', run: inChat(() => void openTab(open.id, 'terminal')) },
      { id: 'browser', icon: icon('Globe'), label: '浏览器', run: inChat(() => void openTab(open.id, 'browser')) },
    ] : [];
    const openFile: Row[] = chat ? [{ id: 'files', icon: icon('FolderSearch'), label: '打开文件…', shortcut: 'files', run: () => openLauncher('files', at) }] : [];
    const agents: Row[] = chat || activeProject ? FLOW_AGENTS.map(agent => (
      { id: `new:${agent}`, icon: <AgentIcon agent={agent} size={16} />, label: AGENT_META[agent].label, hint: root ? '在旁边开' : '新对话', run: () => newChat(agent) })) : [];
    const more: Row = { id: 'more', icon: icon('SlidersHorizontal'), label: '更多设置…', shortcut: 'chat', run: () => openNewSessionModal(null) };
    const pages: Row[] = PAGES.map(([key, label, name]) => ({ id: `page:${key}`, icon: icon(name), label, run: () => setActivePage(key) }));
    const help: Row = { id: 'help', icon: icon('Keyboard'), label: SHORTCUTS.help.label, shortcut: 'help', run: openShortcutHelp };
    const chatRow = (s: Session): Row => ({
      id: `chat:${s.id}`, icon: <AgentIcon agent={s.agent_cli ?? 'claude'} size={16} />, label: s.title,
      hint: mode === 'all' ? projects.find(p => p.id === s.project_id)?.name : undefined, run: () => selectSession(s.id),
    });
    const chats = sessions.filter(s => !s.archived && s.id !== chat?.id && (mode === 'all' || s.project_id === chat?.project_id)).sort((a, b) => usedAt(b) - usedAt(a));
    if (!query) {
      return mode === 'tab' ? [{ id: 'tabs', rows: [...tabs, ...openFile] }, { id: 'agents', rows: agents }, { id: 'more', rows: [more] }]
        : [{ id: 'chats', name: '最近的对话', rows: chats.slice(0, 6).map(chatRow) }, { id: 'pages', name: '前往', rows: pages }, { id: 'do', name: '操作', rows: [...openFile, ...tabs, more, help] }];
    }
    const address = open && parseLocalAddress(query);
    const opened = (chat && tabsBySession[rootOf(sessions, chat).id]) ?? [];
    return [
      { id: 'web', rows: address ? [{ id: 'web', icon: icon('Globe'), label: '打开网页', hint: new URL(address).host + new URL(address).pathname.replace(/^\/$/, ''), run: inChat(() => void openTab(open.id, 'browser', address)) }] : [] },
      { id: 'opened', name: '打开的标签', rows: rank(opened, query, t => `${t.title} ${t.path ?? t.url ?? ''}`).map(t => (
        { id: `tab:${t.id}`, icon: icon(TAB_ICON[t.kind]), label: t.title, hint: t.path ?? undefined, run: inChat(() => showTab(t.session_id, t.id)) })) },
      { id: 'do', name: '操作', rows: rank([...tabs, ...openFile, ...agents, more, ...(mode === 'all' ? pages : []), help], query, r => `${r.label} ${r.hint ?? ''}`) },
      { id: 'chats', name: '对话', rows: rank(chats, query, s => s.title).slice(0, 8).map(chatRow) },
      { id: 'files', name: '文件', rows: fileRows(8) },
    ];
    // newChat only reads what the listed values are made of.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, at, query, files, chat, open, activeProject, sessions, projects, tabsBySession, device]);
  const shown = groups.filter(g => g.rows.length);
  const rows = shown.flatMap(g => g.rows);
  const now = Math.min(active, rows.length - 1);

  useEffect(() => setText(''), [mode]);
  useEffect(() => setActive(0), [query, mode]);
  useEffect(() => { list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' }); }, [now, rows.length]);
  useEffect(() => {
    const outside = (e: MouseEvent) => {
      // The button it hangs from closes it by itself.
      if (!box.current?.contains(e.target as Node) && !(e.target as Element).closest('[data-launcher]')) closeLauncher();
    };
    document.addEventListener('mousedown', outside, true);
    window.addEventListener('resize', closeLauncher);
    return () => { document.removeEventListener('mousedown', outside, true); window.removeEventListener('resize', closeLauncher); };
  }, []);

  function leave() {
    closeLauncher();
    if (before.current instanceof HTMLElement) before.current.focus();
  }
  function choose(row: Row | undefined) {
    if (!row) return;
    closeLauncher();
    row.run();
  }
  function onKey(e: KeyboardEvent) {
    // The page behind hears nothing of what is typed here.
    e.stopPropagation();
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    const pressed = shortcutOf(e.nativeEvent);
    if (pressed === 'search' || pressed === 'files') {
      e.preventDefault();
      const next = pressed === 'search' ? 'all' : 'files';
      return mode === next ? leave() : openLauncher(next);
    }
    const step = e.key === 'ArrowDown' ? 1 : e.key === 'ArrowUp' ? -1 : 0;
    if (step) { e.preventDefault(); setActive(rows.length ? (now + step + rows.length) % rows.length : 0); }
    else if (e.key === 'Enter') { e.preventDefault(); choose(rows[now]); }
    else if (e.key === 'Escape') { e.preventDefault(); leave(); }
    else if (e.key === 'Tab') e.preventDefault();
  }

  const note = waiting ? '正在查找…' : query ? '没有找到' : mode === 'files' ? (chat ? '输入文件名的一部分，按回车打开' : '先打开一个对话，才能找它的文件') : '';
  return createPortal(<div ref={box} className={`launcher ${at ? 'is-hung' : ''}`} role="dialog" aria-label={HINT[mode]} onKeyDown={onKey}
    style={at && { left: Math.max(8, Math.min(at.left, window.innerWidth - WIDTH - 8)), top: at.top, width: WIDTH }}>
    <div className="launcher-search"><Icon name="Search" size={15} />
      <input autoFocus value={text} onChange={e => setText(e.target.value)} placeholder={HINT[mode]} aria-label={HINT[mode]} role="combobox" aria-expanded={rows.length > 0}
        aria-controls={`${id}list`} aria-autocomplete="list" aria-activedescendant={rows.length ? `${id}${now}` : undefined} spellCheck={false} autoComplete="off" /></div>
    <div className="launcher-list" id={`${id}list`} role="listbox" aria-label="结果" ref={list}>
      {shown.map(group => <div key={group.id} className="launcher-group" role="group" aria-label={group.name}>
        {group.name && <div className="launcher-name" role="presentation">{group.name}</div>}
        {group.rows.map(row => {
          const n = rows.indexOf(row);
          return <div key={row.id} id={`${id}${n}`} className="launcher-row" role="option" aria-selected={n === now} onMouseMove={() => { if (n !== now) setActive(n); }} onClick={() => choose(row)}>
            <span className="launcher-icon">{row.icon}</span><span className="cut">{row.label}</span>
            {row.hint && <small className="cut">{row.hint}</small>}
            {row.shortcut && <kbd className="push">{shortcutText(row.shortcut)}</kbd>}</div>;
        })}
      </div>)}
    </div>
    {note && !rows.length && <div className="launcher-note" role="status">{note}</div>}
  </div>, document.body);
}

function ShortcutHelp() {
  const panel = useRef<HTMLElement>(null);
  useLayoutEffect(() => { const before = document.activeElement; panel.current?.focus(); return () => { if (before instanceof HTMLElement) before.focus(); }; }, []);
  return <div className="overlay" onClick={e => { if (e.target === e.currentTarget) closeLauncher(); }} onKeyDown={e => { if (e.key === 'Escape') { e.stopPropagation(); closeLauncher(); } }}>
    <section ref={panel} className="modal shortcut-help" role="dialog" aria-modal="true" aria-label={SHORTCUTS.help.label} tabIndex={-1}>
      <div className="row spread"><h2>{SHORTCUTS.help.label}</h2><button type="button" className="icon" aria-label="关闭" onClick={closeLauncher}><Icon name="X" size={16} /></button></div>
      <dl>{(Object.keys(SHORTCUTS) as ShortcutId[]).map(id => <div key={id}><dt>{SHORTCUTS[id].label}</dt><dd>{shortcutKeys(id).map(key => <kbd key={key}>{key}</kbd>)}</dd></div>)}</dl>
      <p>在终端里打字时，按键都交给终端。</p>
    </section>
  </div>;
}

/** Search and new tabs, from "+" above a chat or from the keyboard, and the shortcuts that work on every page. */
export function Launcher() {
  const { setSidebarFolded, setInspectorHidden, openNewSessionModal } = useRelay();
  const state = useLauncher();
  useShortcuts({
    search: () => openLauncher('all'), files: () => openLauncher('files'), help: openShortcutHelp, chat: () => openNewSessionModal(null),
    left: () => setSidebarFolded(v => !v), right: () => setInspectorHidden(v => !v),
  });
  return state === 'help' ? <ShortcutHelp /> : state && <Palette {...state} />;
}
