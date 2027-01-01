import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent } from 'react';
import { rootOf, descendantIds, type Session } from '@relay/shared';
import { Icon, Logo, Wordmark } from './Icon';
import type { IconName } from './icons';
import { ContextMenu, useContextMenu, type ContextMenuEntry } from './ContextMenu';
import { ProjectTree, type TreeActions } from './ProjectTree';
import { QuotaOverview } from './Quota';
import { getUnfinished } from '../api/flowApi';
import { useRelay, type PageKey } from '../store/RelayContext';
import { copyToClipboard } from '../utils/format';
import { deletionText } from '../utils/home';
import { buildProjectTree, type ProjectNode } from '../utils/projects';
import { resumeCommand } from '../utils/resume';
import { useFork, useRollback } from './useChatActions';

const PAGES: Array<[PageKey, string, IconName]> = [
  ['work', '工作台', 'PanelsTopLeft'], ['home', '主页', 'House'], ['schedule', '自动化', 'CalendarClock'], ['settings', '设置', 'Settings2'],
];

interface TreeState { open: Record<string, boolean>; pinned: string[]; hidden: string[] }
const TREE_KEY = 'relay_projects';

function readTree(): TreeState {
  try {
    const saved = JSON.parse(localStorage.getItem(TREE_KEY) ?? 'null') as Partial<TreeState> | null;
    return { open: saved?.open ?? {}, pinned: saved?.pinned ?? [], hidden: saved?.hidden ?? [] };
  } catch { return { open: {}, pinned: [], hidden: [] }; }
}

export function Sidebar() {
  const {
    projects, activeProjectId, remoteHosts, sessions, activeSessionId, needsYou, home, sessionNews, pendingNeedsYouCount, gitByProject,
    activePage, setActivePage, openItemId, openTrainId, openRunId, setSidebarFolded, setMobileMenuOpen, setProjectModalOpen, openNewSessionModal, openSettings,
    selectProject, selectSession, startChat, updateSession, deleteSession, renameSessionGroup, abortSession, updateProject, deleteProject,
    openPromptDialog, showToast,
  } = useRelay();
  const askRollback = useRollback();
  const fork = useFork();
  const waiting = useMemo(
    () => new Set(needsYou.filter((n) => n.status === 'pending').map((n) => n.session_id)),
    [needsYou],
  );

  const [query, setQuery] = useState('');
  const [tree, setTree] = useState(readTree);
  useEffect(() => { try { localStorage.setItem(TREE_KEY, JSON.stringify(tree)); } catch { /* not kept */ } }, [tree]);
  const { menu, openMenu, openMenuAt, closeMenu } = useContextMenu();

  const { machines, hidden } = useMemo(() => buildProjectTree({
    projects, hosts: remoteHosts, sessions, waiting, news: sessionNews, pinned: tree.pinned, hidden: tree.hidden, query,
    waitingProjects: new Set(home.filter((e) => e.group === 'needs_you').map((e) => e.item.project_id)),
  }), [projects, remoteHosts, sessions, waiting, sessionNews, tree.pinned, tree.hidden, query, home]);

  const navClick = (page: PageKey) => {
    setActivePage(page);
    setMobileMenuOpen(false);
  };
  const groupNames = (projectId: string) =>
    [...new Set(sessions.filter((s) => s.project_id === projectId).map((s) => s.group_name?.trim()).filter((g): g is string => Boolean(g)))];

  /** Chats this one can go under: same project, not archived, not itself or one of its own lanes. */
  const nestTargets = (s: Session): Session[] => {
    const below = descendantIds(sessions, s.id);
    return sessions.filter((x) => x.project_id === s.project_id && !x.archived && x.id !== s.id && x.id !== s.origin_session_id && !below.has(x.id))
      .sort((a, b) => (b.last_active_at ?? b.created_at) - (a.last_active_at ?? a.created_at)).slice(0, 12);
  };
  const nestMenu = (s: Session, at: { x: number; y: number }) => {
    const targets = nestTargets(s);
    const items: ContextMenuEntry[] = targets.length
      ? targets.map((t) => ({ id: `nest-${t.id}`, label: t.title, icon: 'MessageSquare', onSelect: async () => {
        if (!await updateSession(s.id, { origin_session_id: t.id })) return;
        setTree((prev) => ({ ...prev, open: { ...prev.open, [t.id]: true } }));
        showToast(`已放到「${t.title.slice(0, 20)}」下面`);
      } }))
      : [{ type: 'label', id: 'nest-none', label: '没有可以放的对话' }];
    openMenuAt(at.x, at.y, items, `把「${s.title.slice(0, 16)}」放到哪条对话下面`);
  };

  const buildSessionMenu = (s: Session, at: { x: number; y: number }): ContextMenuEntry[] => {
    const resume = resumeCommand(s, remoteHosts);
    const entries: ContextMenuEntry[] = [
      {
        id: 'open',
        label: '打开对话',
        icon: 'ExternalLink',
        onSelect: () => selectSession(s.id, true),
      },
      {
        id: 'pin',
        label: s.pinned ? '取消置顶' : '置顶对话',
        icon: s.pinned ? 'PinOff' : 'Pin',
        onSelect: async () => {
          await updateSession(s.id, { pinned: !s.pinned });
        },
      },
      {
        id: 'rename',
        label: '重命名',
        icon: 'Pencil',
        onSelect: () => {
          openPromptDialog({
            title: '重命名对话',
            defaultValue: s.title,
            placeholder: '输入新的对话标题…',
            confirmLabel: '保存',
            onConfirm: async (val) => {
              const title = val.trim();
              if (!title || title === s.title) return;
              await updateSession(s.id, { title });
            },
          });
        },
      },
      {
        id: 'group',
        label: '移动到分组 / 新建分组',
        icon: 'FolderPlus',
        hint: s.group_name ? s.group_name : undefined,
        onSelect: () => {
          openPromptDialog({
            title: '移动到分组 / 新建分组',
            description: '选一个已有的，或者输入新名字；留空就移出分组。',
            defaultValue: s.group_name ?? '',
            placeholder: '例如：后端接口 / Bug 排查',
            suggestions: groupNames(s.project_id),
            confirmLabel: '应用分组',
            onConfirm: async (val) => {
              await updateSession(s.id, { group_name: val.trim() || null });
            },
          });
        },
      },
      {
        id: 'nest',
        label: '放到另一条对话下面',
        icon: 'FolderTree',
        onSelect: () => nestMenu(s, at),
      },
      ...(s.origin_session_id ? [{
        id: 'unnest',
        label: '移出来，放回顶层',
        icon: 'ArrowUpRight' as const,
        onSelect: async () => { if (await updateSession(s.id, { origin_session_id: null })) showToast('已移回顶层'); },
      }] : []),
      {
        id: 'fork',
        label: '分叉出新对话',
        icon: 'CopyPlus',
        onSelect: () => fork(s.id),
      },
      {
        id: 'rollback',
        label: '撤回上一轮',
        icon: 'Undo2',
        onSelect: () => askRollback(s, { steps: 1 }, '撤回上一轮？', '撤回最后一条消息和它后面的回复，原文放回输入框。'),
      },
      { type: 'separator', id: 'sep-1' },
    ];

    if (s.status === 'running') {
      entries.push({
        id: 'abort',
        label: '中断当前回合',
        icon: 'Square',
        danger: true,
        onSelect: async () => {
          await abortSession(s.id);
        },
      });
    }

    entries.push(
      {
        id: 'copy-resume',
        label: '复制接管命令',
        icon: 'Terminal',
        disabled: !resume,
        onSelect: async () => { if (resume) showToast(await copyToClipboard(resume) ? `已复制：${resume}` : '复制失败'); },
      },
      {
        id: 'copy-id',
        label: '复制会话 ID',
        icon: 'Copy',
        onSelect: async () => {
          const ok = await copyToClipboard(s.id);
          showToast(ok ? `已复制会话 ID：${s.id}` : '复制失败');
        },
      },
      {
        id: 'archive',
        label: s.archived ? '取消归档' : '归档对话',
        icon: 'Archive',
        onSelect: async () => {
          await updateSession(s.id, { archived: !s.archived });
        },
      },
      { type: 'separator', id: 'sep-2' },
      {
        id: 'delete',
        label: '删除对话',
        icon: 'Trash2',
        danger: true,
        onSelect: async () => {
          const items = await getUnfinished(s.id).catch(() => null);
          openPromptDialog({
            mode: 'confirm',
            danger: true,
            title: '删除对话',
            description: deletionText(s.title, items),
            confirmLabel: '确认删除',
            onConfirm: async () => {
              await deleteSession(s.id);
            },
          });
        },
      },
    );

    return entries;
  };

  const buildGroupMenu = (projectId: string, group: string): ContextMenuEntry[] => [
    { id: 'new-in-group', label: '在这个分组新建对话', icon: 'Plus', onSelect: () => { selectProject(projectId); openNewSessionModal(group); } },
    { id: 'rename-group', label: '重命名分组', icon: 'Pencil', onSelect: () => openPromptDialog({
      title: '重命名分组', defaultValue: group, confirmLabel: '保存',
      onConfirm: async (value) => { if (value.trim() && value.trim() !== group) await renameSessionGroup(projectId, group, value.trim()); },
    }) },
    { type: 'separator', id: 'sep-g' },
    { id: 'dissolve-group', label: '解散分组', icon: 'FolderOpen', danger: true, onSelect: () => openPromptDialog({
      mode: 'confirm', danger: true, title: `解散分组「${group}」？`, description: '里面的对话都会留下，只是不再归在一起。', confirmLabel: '解散',
      onConfirm: () => renameSessionGroup(projectId, group, null),
    }) },
  ];

  const buildProjectMenu = ({ project }: ProjectNode): ContextMenuEntry[] => {
    const pinned = tree.pinned.includes(project.id);
    const away = tree.hidden.includes(project.id);
    const flip = (key: 'pinned' | 'hidden', on: boolean) => setTree((prev) => ({
      ...prev, [key]: on ? [...prev[key], project.id] : prev[key].filter((id) => id !== project.id),
    }));
    return [
      { id: 'new', label: '新建对话', icon: 'Plus', onSelect: () => startChat(project.id) },
      { id: 'pin', label: pinned ? '取消置顶' : '置顶', icon: pinned ? 'PinOff' : 'Pin', onSelect: () => flip('pinned', !pinned) },
      { id: 'hide', label: away ? '不再隐藏' : '隐藏', icon: 'Eye', onSelect: () => flip('hidden', !away) },
      { type: 'separator', id: 'sep-p1' },
      { id: 'settings', label: '项目设置', icon: 'Settings2', onSelect: () => { selectProject(project.id); openSettings('project'); } },
      { id: 'rename', label: '重命名', icon: 'Pencil', onSelect: () => openPromptDialog({
        title: '重命名项目', defaultValue: project.name, confirmLabel: '保存',
        onConfirm: async (value) => { if (value.trim() && value.trim() !== project.name) await updateProject(project.id, { name: value.trim() }); },
      }) },
      { id: 'copy', label: '复制路径', icon: 'Copy', onSelect: async () => showToast(await copyToClipboard(project.cwd) ? '已复制路径' : '复制失败') },
      { type: 'separator', id: 'sep-p2' },
      { id: 'delete', label: '移除项目', icon: 'Trash2', danger: true, onSelect: () => openPromptDialog({
        mode: 'confirm', danger: true, title: `移除「${project.name}」？`, description: '只从 Saidone 里移除，它的对话也会一起删掉；磁盘上的代码不动。', confirmLabel: '移除',
        onConfirm: async () => { await deleteProject(project.id); },
      }) },
    ];
  };

  const spot = (e: MouseEvent, atButton: boolean) => {
    if (!atButton) return { x: e.clientX, y: e.clientY };
    const at = e.currentTarget.getBoundingClientRect();
    return { x: at.right - 4, y: at.bottom + 4 };
  };
  const show = (e: MouseEvent, items: ContextMenuEntry[], atButton: boolean) => {
    if (!atButton) return openMenu(e, items);
    const { x, y } = spot(e, true);
    openMenuAt(x, y, items);
  };
  const latest: TreeActions = {
    toggle: (id, open) => setTree((prev) => ({ ...prev, open: { ...prev.open, [id]: open } })),
    pickProject: (id) => { selectProject(id); setActivePage(activePage); },
    newChat: startChat,
    pickSession: (id) => selectSession(id, true),
    projectMenu: (e, node, at) => show(e, buildProjectMenu(node), at),
    sessionMenu: (e, session, at) => show(e, buildSessionMenu(session, spot(e, at)), at),
    groupMenu: (e, projectId, group, at) => show(e, buildGroupMenu(projectId, group), at),
  };
  // Every message of the stream renders this bar; the tree must not follow when nothing in it changed.
  const live = useRef(latest);
  live.current = latest;
  const call = useCallback(<K extends keyof TreeActions>(key: K) => ((...args: unknown[]) => (live.current[key] as (...a: unknown[]) => void)(...args)) as TreeActions[K], []);
  const actions = useMemo<TreeActions>(() => ({
    toggle: call('toggle'), pickProject: call('pickProject'), newChat: call('newChat'), pickSession: call('pickSession'),
    projectMenu: call('projectMenu'), sessionMenu: call('sessionMenu'), groupMenu: call('groupMenu'),
  }), [call]);

  const active = sessions.find(s => s.id === activeSessionId);
  const activeRow = active && rootOf(sessions, active);

  return (
    <aside className="sidebar">
      <div className="row brand">
        <Logo size={22} />
        <Wordmark />
        <button
          type="button"
          className="icon push"
          aria-label="收起侧栏"
          title="收起侧栏"
          onClick={() => {
            setSidebarFolded((v) => !v);
            setMobileMenuOpen(false);
          }}
        >
          <Icon name="PanelLeft" size={16} />
        </button>
      </div>

      <button
        type="button"
        className="btn primary new"
        onClick={() => openNewSessionModal(null)}
      >
        <Icon name="Plus" size={16} />
        新建对话
        <kbd className="push">⌘ N</kbd>
      </button>

      <nav className="nav" aria-label="主导航">
        {PAGES.map(([page, label, icon]) => <button key={page} type="button" className={`navitem ${activePage === page ? 'sel' : ''}`} onClick={() => navClick(page)}>
          <Icon name={icon} size={16} />{label}
          {page === 'home' && pendingNeedsYouCount > 0 &&
            <span className="push counter" aria-label={`${pendingNeedsYouCount} 件事需要你`}>{pendingNeedsYouCount}</span>}
        </button>)}
      </nav>

      <div className="tree-search">
        <Icon name="Search" size={13} className="dim" />
        <input type="text" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="搜索项目和对话" aria-label="搜索项目和对话"
          onKeyDown={(e) => { if (e.key === 'Escape') setQuery(''); }} />
        {query && <button type="button" className="icon" aria-label="清除搜索" onClick={() => setQuery('')}><Icon name="X" size={12} /></button>}
        <button type="button" className="icon" aria-label="添加项目" title="添加项目" onClick={() => setProjectModalOpen(true)}><Icon name="FolderPlus" size={15} /></button>
      </div>

      <ProjectTree machines={machines} hidden={hidden} activeProjectId={activeProjectId}
        activeSessionId={activePage === 'work' && !openItemId && !openTrainId && !openRunId && activeRow ? activeRow.id : null}
        waiting={waiting} news={sessionNews} open={tree.open} pinned={tree.pinned} searching={Boolean(query.trim())} git={gitByProject} actions={actions} />
      <QuotaOverview />

      <ContextMenu menu={menu} onClose={closeMenu} />
    </aside>
  );
}
