import type { SessionStatus } from '@relay/shared';
import { Icon } from './Icon';
import type { IconName } from './icons';
import { AGENT_META, AgentBadge } from './ModelEffortPicker';
import { PermissionBadge } from './PermissionPicker';
import { ContextMenu, useContextMenu, type ContextMenuEntry } from './ContextMenu';
import { useRelay, type PageKey } from '../store/RelayContext';
import { formatShortId } from '../utils/format';

const PAGE_TITLES: Record<PageKey, string> = {
  work: '工作台',
  inbox: '待我处理',
  pool: '需求池',
  schedule: '自动化',
  insight: '用量统计',
  runners: '执行器',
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
    forkSession,
    rollbackSession,
    deleteSession,
    openPromptDialog,
    insertIntoComposer,
    sseStatus,
    useMock,
    toggleMockMode,
  } = useRelay();

  const { menu, openMenu, openMenuAt, closeMenu } = useContextMenu();

  const isWork = activePage === 'work';
  const badge = activeSession ? SESSION_BADGE[activeSession.status] ?? SESSION_BADGE.idle : null;

  const buildSessionQuickMenu = (): ContextMenuEntry[] => {
    if (!activeSession) return [];
    const s = activeSession;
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
        label: 'Fork 分叉新对话',
        icon: 'CopyPlus',
        onSelect: async () => {
          const res = await forkSession(s.id);
          if (res?.cacheExpiredWarning) {
            openPromptDialog({
              mode: 'confirm',
              title: '父会话缓存已冷却',
              description:
                res.message ||
                '父会话缓存已过期，继续 Fork 将重新计费缓存创建。是否仍要分叉？',
              confirmLabel: '仍要 Fork',
              onConfirm: async () => {
                await forkSession(s.id, { confirmColdFork: true });
              },
            });
          }
        },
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
        onSelect: () => {
          openPromptDialog({
            mode: 'confirm',
            danger: true,
            title: '删除对话',
            description: `确定要永久删除对话「${s.title}」吗？此操作不可撤销。`,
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
        <Icon name="PanelLeft" size={18} />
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
        {isWork ? (activeSession ? activeSession.title : '工作台') : PAGE_TITLES[activePage]}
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
        {isWork && activeSession && (
          <span
            className={`compliance-badge ${activeSession.runner_mode} nomobile`}
            title={
              activeSession.runner_mode === 'native'
                ? `使用本机 ${AGENT_META[activeSession.agent_cli ?? 'claude'].label} 原生 CLI（订阅安全伴侣模式，零套壳）`
                : '使用 Claude Agent SDK（仅官方 API Key / 云凭据可用）'
            }
          >
            <Icon name="ShieldCheck" size={14} />
            {activeSession.runner_mode === 'native' ? '订阅安全 · 引擎 A' : 'API Key · 引擎 B'}
          </span>
        )}

        {useMock ? (
          <button
            type="button"
            className="btn scene tiny"
            title="当前使用本地 Mock 数据，点击切换为实时本地守护进程"
            onClick={() => toggleMockMode(false)}
          >
            <Icon name="WandSparkles" size={13} />
            <span>Mock 演示</span>
          </button>
        ) : (
          <span
            className={`tag nomobile ${
              sseStatus === 'connected' ? 'green' : sseStatus === 'connecting' ? 'orange' : 'red'
            }`}
            title="SSE /api/stream 实时连接状态"
          >
            <span className={`dot ${sseStatus === 'connected' ? 'live' : ''}`} />
            {sseStatus === 'connected'
              ? '已连接'
              : sseStatus === 'connecting'
                ? '重连中'
                : '已断开'}
          </span>
        )}

        {isWork && activeSession && (
          <>
            <span className="sep nomobile" />
            <button
              type="button"
              className="icon"
              aria-label="会话快捷操作"
              title="重命名 / Fork / 回滚 / 归档 / 删除"
              onClick={(e) => {
                const rect = e.currentTarget.getBoundingClientRect();
                openMenuAt(rect.right - 4, rect.bottom + 4, buildSessionQuickMenu());
              }}
            >
              <Icon name="MoreHorizontal" size={18} />
            </button>
            <button
              type="button"
              disabled={activeSession.archived || activeSession.runner_mode !== 'native'}
              className={`icon ${terminalOpen ? 'blue' : ''}`}
              aria-label={terminalOpen ? '收起原生终端抽屉' : '展开原生终端抽屉'}
              title={terminalOpen ? '收起原生终端抽屉' : '展开原生终端抽屉'}
              onClick={() => setTerminalOpen((v) => !v)}
            >
              <Icon name="Terminal" size={18} />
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
              <Icon name="PanelRight" size={19} />
            </button>
        )}
      </div>

      <ContextMenu menu={menu} onClose={closeMenu} />
    </header>
  );
}
