import type { SessionStatus } from '@relay/shared';
import { Icon } from './Icon';
import type { IconName } from './icons';
import { AgentBadge } from './ModelEffortPicker';
import { useFork, useRollback } from './useChatActions';
import { PermissionBadge } from './PermissionPicker';
import { ContextMenu, useContextMenu, type ContextMenuEntry } from './ContextMenu';
import { getUnfinished } from '../api/flowApi';
import { useRelay, type PageKey } from '../store/RelayContext';
import { copyToClipboard, formatShortId } from '../utils/format';
import { deletionText } from '../utils/home';
import { resumeCommand } from '../utils/resume';

const PAGE_TITLES: Record<PageKey, string> = {
  work: '工作台',
  home: '主页',
  schedule: '自动化',
  settings: '设置',
};

const SESSION_BADGE: Record<SessionStatus, { label: string; cls: string; icon: IconName }> = {
  idle: { label: '空闲', cls: '', icon: 'CircleDashed' },
  running: { label: '运行中', cls: 'blue', icon: 'LoaderCircle' },
  needs_you: { label: '待处理', cls: 'orange', icon: 'ShieldAlert' },
  done: { label: '已完成', cls: 'green', icon: 'CircleCheck' },
  error: { label: '异常', cls: 'red', icon: 'CircleAlert' },
  interrupted: { label: '已中断', cls: 'orange', icon: 'CirclePause' },
};

export function Topbar() {
  const {
    activePage,
    activeSession,
    activeProject,
    setSidebarFolded,
    setMobileMenuOpen,
    inspectorHidden,
    setInspectorHidden,
    setTerminalOpen,
    terminalOpen,
    updateSession,
    deleteSession,
    openPromptDialog,
    remoteHosts,
    showToast,
    sseStatus,
    openItemId,
    openTrainId,
    openRunId,
  } = useRelay();

  const { menu, openMenu, openMenuAt, closeMenu } = useContextMenu();

  const askRollback = useRollback();
  const fork = useFork();
  const inDetail = Boolean(openItemId || openTrainId || openRunId);
  const isWork = activePage === 'work' && !inDetail;
  const badge = activeSession ? SESSION_BADGE[activeSession.status] ?? SESSION_BADGE.idle : null;

  const buildSessionQuickMenu = (): ContextMenuEntry[] => {
    if (!activeSession) return [];
    const s = activeSession;
    const resume = resumeCommand(s, remoteHosts);
    return [
      {
        id: 'rename',
        label: '重命名对话',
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
      {
        id: 'copy-resume',
        label: '复制接管命令',
        icon: 'Terminal',
        disabled: !resume,
        onSelect: async () => { if (resume) showToast(await copyToClipboard(resume) ? `已复制：${resume}` : '复制失败'); },
      },
      {
        id: 'archive',
        label: s.archived ? '取消归档' : '归档对话',
        icon: 'Archive',
        onSelect: async () => { await updateSession(s.id, { archived: !s.archived }); },
      },
      { type: 'separator', id: 'sep-top' },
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
    ];
  };

  return (
    <header className="row top">
      <button
        type="button"
        className="icon mobile"
        aria-label="打开导航"
        title="打开导航"
        onClick={() => setMobileMenuOpen((v) => !v)}
      >
        <Icon name="Menu" size={18} />
      </button>

      <button
        type="button"
        className="icon onlyfold nomobile"
        aria-label="展开侧栏"
        title="展开侧栏"
        onClick={() => setSidebarFolded(false)}
      >
        <Icon name="PanelLeft" size={16} />
      </button>

      <h1
        className="cut"
        title={isWork && activeSession ? `${activeSession.title}（右键快捷管理）` : undefined}
        onContextMenu={(e) => {
          if (isWork && activeSession) {
            openMenu(e, buildSessionQuickMenu());
          }
        }}
      >
        {isWork ? (activeSession ? activeSession.title : '工作台') : openRunId ? '执行过程' : openItemId ? '事项' : openTrainId ? '班车' : PAGE_TITLES[activePage]}
      </h1>

      {isWork && activeSession && (
        <>
          <span className="id nomobile">#{formatShortId(activeSession.id)}</span>
          {badge && (
            <span className={`tag ${badge.cls}`}>
              <Icon
                name={badge.icon}
                size={13}
                className={activeSession.status === 'running' ? 'spin' : ''}
              />
              {badge.label}
            </span>
          )}
          <AgentBadge
            agentCli={activeSession.agent_cli}
            model={activeSession.model}
            effort={activeSession.effort}
            fastMode={activeSession.fast_mode}
            className="nomobile"
          />
          <PermissionBadge
            agentCli={activeSession.agent_cli}
            mode={activeSession.permission_mode}
            compact
            className="nomobile"
          />
        </>
      )}

      <div className="push row rightactions">
        {isWork && activeSession?.runner_mode === 'api_sdk' && (
          <span className="tag nomobile" title="这个对话用 API Key 运行，按量计费">API Key</span>
        )}

        {sseStatus !== 'connected' && (
          <span className={`tag ${sseStatus === 'connecting' ? 'orange' : 'red'}`} role="status">
            <span className="dot" />
            {sseStatus === 'connecting' ? '连接中' : '已断开，重连中'}
          </span>
        )}

        {isWork && activeSession && (
          <>
            <button
              type="button"
              className="icon"
              aria-label="会话快捷操作"
              title="重命名、分叉、撤回、归档、删除"
              onClick={(e) => {
                const rect = e.currentTarget.getBoundingClientRect();
                openMenuAt(rect.right - 4, rect.bottom + 4, buildSessionQuickMenu());
              }}
            >
              <Icon name="MoreHorizontal" size={16} />
            </button>
            <button
              type="button"
              disabled={activeSession.archived || activeSession.runner_mode !== 'native'}
              className={`icon ${terminalOpen ? 'blue' : ''}`}
              aria-label={terminalOpen ? '收起原生终端抽屉' : '展开原生终端抽屉'}
              title={terminalOpen ? '收起原生终端抽屉' : '展开原生终端抽屉'}
              onClick={() => setTerminalOpen((v) => !v)}
            >
              <Icon name="Terminal" size={16} />
            </button>
          </>
        )}
        {isWork && (activeSession || activeProject) && (
            <button
              type="button"
              className={`icon ${inspectorHidden ? '' : 'blue'}`}
              aria-label={inspectorHidden ? '展开右侧检视栏' : '收起右侧检视栏'}
              title={inspectorHidden ? '展开右侧检视栏' : '收起右侧检视栏'}
              onClick={() => setInspectorHidden((v) => !v)}
            >
              <Icon name="PanelRight" size={16} />
            </button>
        )}
      </div>

      <ContextMenu menu={menu} onClose={closeMenu} />
    </header>
  );
}
