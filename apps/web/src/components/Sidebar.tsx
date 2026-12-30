import { useMemo, useState, type MouseEvent } from 'react';
import type { Session, SessionStatus } from '@relay/shared';
import { Icon, RelayLogo } from './Icon';
import type { IconName } from './icons';
import { ContextMenu, useContextMenu, type ContextMenuEntry } from './ContextMenu';
import { buildResumeCommand } from './ModelEffortPicker';
import { useRelay, type PageKey } from '../store/RelayContext';
import { copyToClipboard } from '../utils/format';

const SESSION_ICON_MAP: Record<SessionStatus, { icon: IconName; tone: string; label: string }> = {
  idle: { icon: 'CircleDashed', tone: 'dim', label: '空闲' },
  running: { icon: 'LoaderCircle', tone: 'blue spin', label: '运行中' },
  needs_you: { icon: 'ShieldAlert', tone: 'orange', label: '待我处理' },
  done: { icon: 'CircleCheck', tone: 'green', label: '已完成' },
  error: { icon: 'CircleAlert', tone: 'red', label: '出错' },
  interrupted: { icon: 'CirclePause', tone: 'orange', label: '已中断' },
};

export function Sidebar() {
  const {
    projects,
    activeProject,
    activeProjectId,
    remoteHosts,
    sessions,
    activeSessionId,
    pendingNeedsYouCount,
    activePage,
    setActivePage,
    setSidebarFolded,
    setMobileMenuOpen,
    setProjectModalOpen,
    openNewSessionModal,
    selectSession,
    updateSession,
    deleteSession,
    forkSession,
    rollbackSession,
    renameSessionGroup,
    abortSession,
    updateProject,
    deleteProject,
    openPromptDialog,
    insertIntoComposer,
    showToast,
    sseStatus,
    useMock,
    toggleMockMode,
  } = useRelay();

  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});
  const [archivedOpen, setArchivedOpen] = useState(false);

  const { menu, openMenu, openMenuAt, closeMenu } = useContextMenu();

  const hostById = useMemo(
    () => new Map(remoteHosts.map((h) => [h.id, h])),
    [remoteHosts],
  );

  const projectById = useMemo(
    () => new Map(projects.map((p) => [p.id, p])),
    [projects],
  );

  const activeProjectHost = activeProject?.remote_host_id
    ? hostById.get(activeProject.remote_host_id) ?? null
    : null;

  const allProjectSessions = useMemo(
    () =>
      activeProjectId
        ? sessions.filter((s) => s.project_id === activeProjectId)
        : sessions,
    [sessions, activeProjectId],
  );

  const existingGroupNames = useMemo(() => {
    const set = new Set<string>();
    for (const s of allProjectSessions) {
      const g = s.group_name?.trim();
      if (g) set.add(g);
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b, 'zh-CN'));
  }, [allProjectSessions]);

  const projectSessions = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return allProjectSessions;
    return allProjectSessions.filter(
      (s) =>
        s.title.toLowerCase().includes(q) ||
        (s.group_name && s.group_name.toLowerCase().includes(q)),
    );
  }, [allProjectSessions, query]);

  const { pinnedSessions, groupedSessions, ungroupedSessions, archivedSessions } = useMemo(() => {
    const pinned: Session[] = [];
    const groupsMap = new Map<string, Session[]>();
    const ungrouped: Session[] = [];
    const archived: Session[] = [];

    for (const s of projectSessions) {
      if (s.archived) {
        archived.push(s);
        continue;
      }
      if (s.pinned) {
        pinned.push(s);
        continue;
      }
      const g = s.group_name?.trim();
      if (g) {
        const list = groupsMap.get(g) ?? [];
        list.push(s);
        groupsMap.set(g, list);
      } else if (!s.pinned) {
        ungrouped.push(s);
      }
    }

    const grouped = Array.from(groupsMap.entries())
      .map(([name, list]): [string, Session[]] => [
        name,
        [...list].sort((a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned))),
      ])
      .sort(([a], [b]) => a.localeCompare(b, 'zh-CN'));

    return {
      pinnedSessions: pinned,
      groupedSessions: grouped,
      ungroupedSessions: ungrouped,
      archivedSessions: archived,
    };
  }, [projectSessions]);

  const navClick = (page: PageKey) => {
    setActivePage(page);
    setMobileMenuOpen(false);
  };

  const toggleGroupCollapsed = (groupName: string) => {
    setCollapsedGroups((prev) => ({ ...prev, [groupName]: !prev[groupName] }));
  };

  const handleForkSession = async (sessionId: string) => {
    const res = await forkSession(sessionId);
    if (res?.cacheExpiredWarning) {
      openPromptDialog({
        mode: 'confirm',
        title: '父会话缓存已冷却',
        description:
          res.message ||
          '父会话 Prompt Cache 已过期，继续 Fork 将重新计费缓存创建。是否仍要分叉新对话？',
        confirmLabel: '仍要 Fork',
        onConfirm: async () => {
          await forkSession(sessionId, { confirmColdFork: true });
        },
      });
    }
  };

  const buildSessionMenu = (s: Session): ContextMenuEntry[] => {
    const resumeInfo = buildResumeCommand(s.agent_cli, s.claude_session_id);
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
            description: '点击下方已有分组或输入新分组名；留空则移回未分组。',
            defaultValue: s.group_name ?? '',
            placeholder: '例如：后端接口 / Bug 排查',
            suggestions: existingGroupNames,
            confirmLabel: '应用分组',
            onConfirm: async (val) => {
              await updateSession(s.id, { group_name: val.trim() || null });
            },
          });
        },
      },
      {
        id: 'fork',
        label: 'Fork 分叉新对话',
        icon: 'CopyPlus',
        onSelect: () => handleForkSession(s.id),
      },
      {
        id: 'rollback',
        label: '回滚上一轮',
        icon: 'Undo2',
        onSelect: () => {
          openPromptDialog({
            mode: 'confirm',
            title: '回滚会话上一轮',
            description: '将撤回最后一条用户消息及其后续回复，并把原指令填回输入框。',
            checkboxLabel: '同时还原工作区未提交的 Git 修改（git checkout -- .）',
            checkboxDefault: false,
            confirmLabel: '确认回滚',
            danger: true,
            onConfirm: async (_v, revertGit) => {
              const res = await rollbackSession(s.id, { steps: 1, revert_git: revertGit });
              if (res?.restoredPrompt) {
                insertIntoComposer(res.restoredPrompt, 'replace');
              }
            },
          });
        },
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
        disabled: !resumeInfo?.cmd,
        onSelect: async () => {
          if (!resumeInfo?.cmd) return;
          const ok = await copyToClipboard(resumeInfo.cmd);
          showToast(ok ? `已复制：${resumeInfo.cmd}` : '复制失败');
        },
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
        onSelect: () => {
          openPromptDialog({
            mode: 'confirm',
            danger: true,
            title: '删除对话',
            description: `确定要永久删除对话「${s.title}」吗？该会话的历史记录将被移除且不可撤销。`,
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

  const buildGroupMenu = (groupName: string): ContextMenuEntry[] => [
    {
      id: 'new-in-group',
      label: '在此分组新建对话',
      icon: 'Plus',
      disabled: !activeProjectId,
      onSelect: () => {
        if (!activeProjectId) return;
        openNewSessionModal(groupName);
      },
    },
    {
      id: 'rename-group',
      label: '重命名分组',
      icon: 'Pencil',
      disabled: !activeProjectId,
      onSelect: () => {
        if (!activeProjectId) return;
        openPromptDialog({
          title: '重命名分组',
          defaultValue: groupName,
          placeholder: '输入新的分组名称…',
          confirmLabel: '保存',
          onConfirm: async (val) => {
            const next = val.trim();
            if (!next || next === groupName) return;
            await renameSessionGroup(activeProjectId, groupName, next);
          },
        });
      },
    },
    { type: 'separator', id: 'sep-g' },
    {
      id: 'dissolve-group',
      label: '解散分组',
      icon: 'FolderOpen',
      danger: true,
      disabled: !activeProjectId,
      onSelect: () => {
        if (!activeProjectId) return;
        openPromptDialog({
          mode: 'confirm',
          danger: true,
          title: `解散分组「${groupName}」`,
          description: '分组内的对话将全部移回未分组，不会删除对话内容。',
          confirmLabel: '确认解散',
          onConfirm: async () => {
            await renameSessionGroup(activeProjectId, groupName, null);
          },
        });
      },
    },
  ];

  const handleProjectContextMenu = (e: MouseEvent<HTMLButtonElement>) => {
    const items: ContextMenuEntry[] = [
      {
        id: 'manage-projects',
        label: '切换 / 管理项目',
        icon: 'Box',
        onSelect: () => setProjectModalOpen(true),
      },
    ];
    if (activeProject) {
      items.push(
        {
          id: 'rename-project',
          label: '重命名当前项目',
          icon: 'Pencil',
          onSelect: () => {
            openPromptDialog({
              title: '重命名项目',
              defaultValue: activeProject.name,
              placeholder: '输入新的项目名称…',
              confirmLabel: '保存',
              onConfirm: async (val) => {
                const name = val.trim();
                if (!name || name === activeProject.name) return;
                await updateProject(activeProject.id, { name });
              },
            });
          },
        },
        {
          id: 'copy-cwd',
          label: '复制仓库路径',
          icon: 'Copy',
          onSelect: async () => {
            const ok = await copyToClipboard(activeProject.cwd);
            showToast(ok ? `已复制路径：${activeProject.cwd}` : '复制失败');
          },
        },
        { type: 'separator', id: 'sep-p' },
        {
          id: 'delete-project',
          label: '删除当前项目',
          icon: 'Trash2',
          danger: true,
          onSelect: () => {
            openPromptDialog({
              mode: 'confirm',
              danger: true,
              title: '删除项目',
              description: `确定要从 Relay 移除项目「${activeProject.name}」吗？（不会删除磁盘上的代码仓库）`,
              confirmLabel: '确认删除',
              onConfirm: async () => {
                await deleteProject(activeProject.id);
              },
            });
          },
        },
      );
    }
    openMenu(e, items);
  };

  const renderSessionItem = (s: Session) => {
    const meta = SESSION_ICON_MAP[s.status] ?? SESSION_ICON_MAP.idle;
    const isSel = activePage === 'work' && activeSessionId === s.id;
    const effectiveHostId =
      s.remote_host_id !== undefined
        ? s.remote_host_id
        : (projectById.get(s.project_id)?.remote_host_id ?? null);
    const remoteHost = effectiveHostId ? hostById.get(effectiveHostId) : undefined;
    const hostLabel = effectiveHostId ? `SSH · ${remoteHost?.name ?? '远端'}` : null;

    return (
      <div
        key={s.id}
        className={`task-row ${isSel ? 'sel' : ''} ${s.archived ? 'is-archived' : ''}`}
        onContextMenu={(e) => openMenu(e, buildSessionMenu(s))}
      >
        <button
          type="button"
          className={`task ${isSel ? 'sel' : ''}`}
          title={`${s.title} · ${meta.label}${s.group_name ? ` · 分组: ${s.group_name}` : ''}${hostLabel ? ` · ${hostLabel}` : ''}`}
          onClick={() => selectSession(s.id, true)}
        >
          <Icon name={meta.icon} size={15} className={meta.tone} />
          {s.pinned && <Icon name="Pin" size={11} className="task-pin-icon" />}
          <span className="cut grow">{s.title}</span>
          {hostLabel && (
            <span
              className="ssh-pill mini"
              title={
                remoteHost
                  ? `${remoteHost.username}@${remoteHost.host}:${remoteHost.port}`
                  : hostLabel
              }
            >
              {hostLabel}
            </span>
          )}
        </button>
        <button
          type="button"
          className="icon task-more-btn"
          aria-label="对话更多操作"
          title="更多操作（右键同样可打开）"
          onClick={(e) => {
            e.stopPropagation();
            const rect = e.currentTarget.getBoundingClientRect();
            openMenuAt(rect.right - 4, rect.bottom + 4, buildSessionMenu(s));
          }}
        >
          <Icon name="MoreHorizontal" size={14} />
        </button>
      </div>
    );
  };

  const hasAnySessions =
    pinnedSessions.length > 0 ||
    groupedSessions.length > 0 ||
    ungroupedSessions.length > 0 ||
    archivedSessions.length > 0;
  const showUngroupedHeader =
    ungroupedSessions.length > 0 && (pinnedSessions.length > 0 || groupedSessions.length > 0);

  const statusDotColor =
    sseStatus === 'connected'
      ? 'green'
      : sseStatus === 'mock'
        ? 'blue'
        : sseStatus === 'connecting'
          ? 'orange'
          : 'red';
  const statusText =
    sseStatus === 'connected'
      ? 'SSE 实时连接'
      : sseStatus === 'mock'
        ? 'Mock 演示模式'
        : sseStatus === 'connecting'
          ? '正在连接…'
          : '已断开（重试中）';

  return (
    <aside className="sidebar">
      <div className="row brand">
        <RelayLogo size={30} />
        <span className="word">Relay</span>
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
          <Icon name="PanelLeft" size={17} />
        </button>
      </div>

      <button
        type="button"
        className="project"
        title={
          activeProject
            ? `${activeProject.name} (${activeProject.cwd})${
                activeProjectHost
                  ? ` · SSH ${activeProjectHost.username}@${activeProjectHost.host}:${activeProjectHost.port}`
                  : ''
              } · 右键可管理项目`
            : '选择或新建项目'
        }
        onClick={() => setProjectModalOpen(true)}
        onContextMenu={handleProjectContextMenu}
      >
        <span className="cube">
          <Icon name={activeProject?.remote_host_id ? 'Server' : 'Box'} size={15} />
        </span>
        <span className="project-name-wrap">
          <span className="cut">{activeProject ? activeProject.name : '新建项目'}</span>
          {activeProject?.remote_host_id && (
            <span className="ssh-pill mini">
              SSH · {activeProjectHost?.name ?? '远端'}
            </span>
          )}
        </span>
        <Icon name="ChevronsUpDown" size={15} className="push dim" />
      </button>

      <button
        type="button"
        className="btn primary new"
        onClick={() => openNewSessionModal(null)}
      >
        <Icon name="Plus" size={18} />
        新建对话
        <kbd className="push">⌘ N</kbd>
      </button>

      <nav className="nav" aria-label="主导航">
        <button
          type="button"
          className={`navitem ${activePage === 'work' ? 'sel' : ''}`}
          onClick={() => navClick('work')}
        >
          <Icon name="PanelsTopLeft" size={18} />
          工作台
        </button>

        <button
          type="button"
          className={`navitem ${activePage === 'inbox' ? 'sel' : ''}`}
          onClick={() => navClick('inbox')}
        >
          <Icon name="Inbox" size={18} />
          待我处理
          {pendingNeedsYouCount > 0 && (
            <span className="push counter">{pendingNeedsYouCount}</span>
          )}
        </button>

        <button
          type="button"
          className={`navitem ${activePage === 'pool' ? 'sel' : ''}`}
          onClick={() => navClick('pool')}
        >
          <Icon name="Layers3" size={18} />
          需求池
        </button>

        <button
          type="button"
          className={`navitem ${activePage === 'schedule' ? 'sel' : ''}`}
          onClick={() => navClick('schedule')}
        >
          <Icon name="CalendarClock" size={18} />
          自动化
        </button>
      </nav>

      <div className="row sidehead">
        <span>当前项目对话</span>
        <button
          type="button"
          className="icon push"
          aria-label="筛选对话"
          title="筛选对话"
          onClick={() => {
            setSearchOpen((v) => !v);
            if (searchOpen) setQuery('');
          }}
        >
          <Icon name="Search" size={15} />
        </button>
      </div>

      {searchOpen && (
        <input
          type="text"
          className="side-search"
          placeholder="搜索会话标题或分组…"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          autoFocus
        />
      )}

      <div className="recent">
        {hasAnySessions ? (
          <>
            {/* 1. Pinned Sessions */}
            {pinnedSessions.length > 0 && (
              <div className="side-group">
                <div className="side-group-head is-static">
                  <Icon name="Pin" size={12} className="blue" />
                  <span className="cut grow">置顶对话</span>
                  <span className="side-group-count">{pinnedSessions.length}</span>
                </div>
                <div className="side-group-items">
                  {pinnedSessions.map(renderSessionItem)}
                </div>
              </div>
            )}

            {/* 2. Custom Groups */}
            {groupedSessions.map(([groupName, groupItems]) => {
              const collapsed = Boolean(collapsedGroups[groupName]);
              return (
                <div key={groupName} className="side-group">
                  <div
                    className="side-group-head"
                    onContextMenu={(e) => openMenu(e, buildGroupMenu(groupName))}
                  >
                    <button
                      type="button"
                      className="side-group-toggle"
                      onClick={() => toggleGroupCollapsed(groupName)}
                      title={`分组「${groupName}」· 点击折叠/展开，右键可管理分组`}
                    >
                      <Icon
                        name={collapsed ? 'ChevronRight' : 'ChevronDown'}
                        size={12}
                        className="dim"
                      />
                      <Icon
                        name={collapsed ? 'Folder' : 'FolderOpen'}
                        size={13}
                        className="muted"
                      />
                      <span className="cut grow">{groupName}</span>
                      <span className="side-group-count">{groupItems.length}</span>
                    </button>
                    <button
                      type="button"
                      className="icon side-group-more"
                      aria-label={`分组 ${groupName} 操作`}
                      title="分组操作"
                      onClick={(e) => {
                        e.stopPropagation();
                        const rect = e.currentTarget.getBoundingClientRect();
                        openMenuAt(rect.right - 4, rect.bottom + 4, buildGroupMenu(groupName));
                      }}
                    >
                      <Icon name="MoreHorizontal" size={13} />
                    </button>
                  </div>
                  {!collapsed && (
                    <div className="side-group-items">
                      {groupItems.map(renderSessionItem)}
                    </div>
                  )}
                </div>
              );
            })}

            {/* 3. Ungrouped Sessions */}
            {ungroupedSessions.length > 0 && (
              <div className="side-group">
                {showUngroupedHeader && (
                  <div className="side-group-head is-static">
                    <Icon name="Folder" size={12} className="dim" />
                    <span className="cut grow">未分组对话</span>
                    <span className="side-group-count">{ungroupedSessions.length}</span>
                  </div>
                )}
                <div className="side-group-items">
                  {ungroupedSessions.map(renderSessionItem)}
                </div>
              </div>
            )}

            {/* 4. Archived Sessions (collapsed by default) */}
            {archivedSessions.length > 0 && (
              <div className="side-group side-archived">
                <button
                  type="button"
                  className="side-archived-toggle"
                  onClick={() => setArchivedOpen((v) => !v)}
                >
                  <Icon
                    name={archivedOpen ? 'ChevronDown' : 'ChevronRight'}
                    size={12}
                    className="dim"
                  />
                  <Icon name="Archive" size={12} className="dim" />
                  <span className="cut grow">已归档</span>
                  <span className="side-group-count">{archivedSessions.length}</span>
                </button>
                {archivedOpen && (
                  <div className="side-group-items">
                    {archivedSessions.map(renderSessionItem)}
                  </div>
                )}
              </div>
            )}
          </>
        ) : (
          <div className="small" style={{ padding: '10px 12px' }}>
            {query ? '未匹配到对话' : '暂无对话，点击上方新建'}
          </div>
        )}
      </div>

      <div className="foot">
        <button
          type="button"
          className={`navitem ${activePage === 'insight' ? 'sel' : ''}`}
          onClick={() => navClick('insight')}
        >
          <Icon name="ChartNoAxesColumn" size={18} />
          用量统计
        </button>
        <button
          type="button"
          className={`navitem ${activePage === 'runners' ? 'sel' : ''}`}
          onClick={() => navClick('runners')}
        >
          <Icon name="MonitorCog" size={18} />
          执行器
          {remoteHosts.length > 0 && (
            <span className="push badge-mini">SSH {remoteHosts.length}</span>
          )}
        </button>

        <div className="row profile">
          <div className="avatar">RL</div>
          <div className="grow">
            <b className="cut" style={{ display: 'block' }}>
              本地工作台
            </b>
            <div className="row" style={{ gap: 6 }}>
              <span
                className={`dot ${statusDotColor} ${
                  sseStatus === 'connected' || sseStatus === 'connecting' ? 'live' : ''
                }`}
              />
              <small className="cut">{statusText}</small>
            </div>
          </div>
          <button
            type="button"
            className="btn tiny"
            title={useMock ? '当前为 Mock 模式，点击切回真实后端' : '当前对接本地后端，点击切换 Mock 演示'}
            onClick={() => toggleMockMode()}
          >
            {useMock ? 'Mock' : '实时'}
          </button>
        </div>
      </div>

      <ContextMenu menu={menu} onClose={closeMenu} />
    </aside>
  );
}
