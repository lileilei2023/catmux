import { RemotePathField } from '../components/RemotePathField';
import { useEffect, useState, type FormEvent, type MouseEvent } from 'react';
import type {
  AgentCli,
  CreateRemoteHostRequest,
  RemoteHost,
  RemoteHostProbeResult,
  RemoteHostStatus,
} from '@relay/shared';
import { Icon } from '../components/Icon';
import { AGENT_META, AGENT_ORDER, AgentIcon } from '../components/ModelEffortPicker';
import { ContextMenu, useContextMenu, type ContextMenuEntry } from '../components/ContextMenu';
import { useRelay } from '../store/RelayContext';
import { copyToClipboard, formatClockTime } from '../utils/format';

const HOST_STATUS_META: Record<
  RemoteHostStatus,
  { label: string; tagCls: string; live?: boolean }
> = {
  online: { label: '在线', tagCls: 'green', live: true },
  offline: { label: '离线', tagCls: 'orange' },
  error: { label: '异常', tagCls: 'red' },
  unknown: { label: '未探测', tagCls: '' },
};

export function RunnersPage() {
  const {
    health,
    activeProject,
    remoteHosts,
    probeResultsByHostId,
    setActivePage,
    refreshAll,
    refreshRemoteHosts,
    addRemoteHost,
    editRemoteHost,
    removeRemoteHost,
    testRemoteHost,
    installRemoteHooks,
    installProjectHooks,
    openPromptDialog,
    showToast,
  } = useRelay();

  const { menu, openMenu, closeMenu } = useContextMenu();

  const [guideOpen, setGuideOpen] = useState(false);
  const [modalMode, setModalMode] = useState<'create' | 'edit' | null>(null);
  const [editingHost, setEditingHost] = useState<RemoteHost | null>(null);
  const [probingIds, setProbingIds] = useState<Record<string, boolean>>({});
  const [installingIds, setInstallingIds] = useState<Record<string, boolean>>({});
  const [hookResultByHostId, setHookResultByHostId] = useState<
    Record<string, { ok: boolean; path?: string; message?: string }>
  >({});
  const [installingLocalHooks, setInstallingLocalHooks] = useState(false);
  const [localHookResult, setLocalHookResult] = useState<{
    ok: boolean;
    path?: string;
    message?: string;
  } | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deletingIds, setDeletingIds] = useState<Record<string, boolean>>({});

  const engineA = health?.runners.find((r) => r.mode === 'native') ?? {
    mode: 'native' as const,
    name: '引擎 A · NativeCliObserverRunner',
    available: true,
    supportsUnattended: false,
    complianceLabel: '订阅安全 · 本机原生 claude CLI',
    reason: undefined,
  };

  const engineB = health?.runners.find((r) => r.mode === 'api_sdk') ?? {
    mode: 'api_sdk' as const,
    name: '引擎 B · ApiSdkRunner',
    available: false,
    supportsUnattended: true,
    complianceLabel: 'API Key / 云凭据专属（严禁 OAuth 回退）',
    reason: '未配置 ANTHROPIC_API_KEY（或 Bedrock/Vertex 凭据）',
  };

  const openCreateModal = () => {
    setEditingHost(null);
    setModalMode('create');
  };

  const openEditModal = (host: RemoteHost) => {
    setEditingHost(host);
    setModalMode('edit');
  };

  const closeModal = () => {
    setModalMode(null);
    setEditingHost(null);
  };

  const handleProbe = async (host: RemoteHost) => {
    setProbingIds((prev) => ({ ...prev, [host.id]: true }));
    try {
      await testRemoteHost(host.id);
    } catch (err) {
      showToast(`探测 ${host.name} 失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setProbingIds((prev) => ({ ...prev, [host.id]: false }));
    }
  };

  const runInstallRemoteHooks = async (host: RemoteHost, cwd?: string) => {
    setInstallingIds((prev) => ({ ...prev, [host.id]: true }));
    try {
      const res = await installRemoteHooks(host.id, cwd);
      const resolvedPath = res.path ?? (res as { filePath?: string }).filePath;
      setHookResultByHostId((prev) => ({
        ...prev,
        [host.id]: { ...res, path: resolvedPath },
      }));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setHookResultByHostId((prev) => ({
        ...prev,
        [host.id]: { ok: false, message: msg },
      }));
      showToast(`安装远端 Hooks 失败：${msg}`);
    } finally {
      setInstallingIds((prev) => ({ ...prev, [host.id]: false }));
    }
  };

  const handleInstallHooks = (host: RemoteHost) => {
    const existingCwd = host.default_cwd?.trim();
    if (existingCwd) {
      void runInstallRemoteHooks(host, existingCwd);
      return;
    }
    openPromptDialog({
      mode: 'prompt',
      title: `安装远端 Hooks · ${host.name}`,
      description:
        '该设备尚未设置默认仓库路径，请输入要写入 .claude/settings.local.json 的远端项目路径（默认 ~）：',
      placeholder: '/home/user/repo 或 ~',
      defaultValue: '~',
      confirmLabel: '安装 Hooks',
      onConfirm: async (val) => {
        const targetCwd = val.trim() || '~';
        await runInstallRemoteHooks(host, targetCwd);
      },
    });
  };

  const handleInstallLocalHooks = async () => {
    if (!activeProject || activeProject.remote_host_id) return;
    setInstallingLocalHooks(true);
    try {
      const res = await installProjectHooks(activeProject.id);
      const resolvedPath = res.path ?? (res as { filePath?: string }).filePath;
      setLocalHookResult({ ...res, path: resolvedPath });
      if (res.ok) {
        showToast(
          resolvedPath
            ? `已安装本机项目 Hooks：${resolvedPath}`
            : res.message || `已为项目「${activeProject.name}」安装本机 Hooks`,
        );
      } else {
        showToast(res.message || '安装本机项目 Hooks 失败');
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setLocalHookResult({ ok: false, message: msg });
      showToast(`安装本机项目 Hooks 失败：${msg}`);
    } finally {
      setInstallingLocalHooks(false);
    }
  };

  const handleDelete = async (host: RemoteHost) => {
    setDeletingIds((prev) => ({ ...prev, [host.id]: true }));
    try {
      await removeRemoteHost(host.id);
      setConfirmDeleteId(null);
    } catch (err) {
      showToast(`删除 ${host.name} 失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setDeletingIds((prev) => ({ ...prev, [host.id]: false }));
    }
  };

  const buildHostMenu = (host: RemoteHost): ContextMenuEntry[] => {
    const sshCmd = `ssh -p ${host.port} ${host.username}@${host.host}`;
    return [
      {
        id: 'probe-host',
        label: '测试连接',
        icon: 'Play',
        disabled: Boolean(probingIds[host.id]),
        onSelect: () => handleProbe(host),
      },
      {
        id: 'install-hooks',
        label: '安装远端 Hooks',
        icon: 'Cable',
        disabled: Boolean(installingIds[host.id]),
        onSelect: () => handleInstallHooks(host),
      },
      {
        id: 'edit-host',
        label: '编辑设备',
        icon: 'Pencil',
        onSelect: () => openEditModal(host),
      },
      {
        id: 'copy-ssh',
        label: '复制 SSH 连接命令',
        icon: 'Terminal',
        hint: `:${host.port}`,
        onSelect: async () => {
          const ok = await copyToClipboard(sshCmd);
          showToast(ok ? `已复制：${sshCmd}` : '复制失败');
        },
      },
      { type: 'separator', id: 'sep-host' },
      {
        id: 'delete-host',
        label: '删除设备',
        icon: 'Trash2',
        danger: true,
        disabled: Boolean(deletingIds[host.id]),
        onSelect: () => {
          openPromptDialog({
            mode: 'confirm',
            danger: true,
            title: '删除远程设备',
            description: `确定要删除远程 SSH 设备「${host.name}」(${host.username}@${host.host}:${host.port}) 吗？`,
            confirmLabel: '确认删除',
            onConfirm: async () => {
              await handleDelete(host);
            },
          });
        },
      },
    ];
  };

  return (
    <section className="page">
      <div className="pageinner">
        <div className="row pagehead spread wrap">
          <div>
            <h2>执行器</h2>
            <p>
              管理本机双轨合规引擎与远程 SSH 设备（A 机部署 Relay，B 机运行 Claude / Codex / Antigravity）。失联后保留工作区并暂停重新派发。
            </p>
          </div>
          <div className="row wrap">
            <button
              type="button"
              className={`btn ${guideOpen ? 'tint' : ''}`}
              onClick={() => setGuideOpen((v) => !v)}
            >
              <Icon name="Cable" size={14} />
              连接说明
            </button>
            <button
              type="button"
              className="btn"
              onClick={() => {
                void refreshAll();
                void refreshRemoteHosts();
              }}
            >
              <Icon name="RotateCcw" size={14} />
              刷新状态
            </button>
            <button type="button" className="btn primary" onClick={openCreateModal}>
              <Icon name="Plus" size={15} />
              添加远程设备
            </button>
          </div>
        </div>

        {guideOpen && (
          <div className="guide remote-guide">
            <div className="row spread" style={{ marginBottom: 10 }}>
              <h3 className="row">
                <Icon name="Cable" size={17} />
                A 机 Relay → B 机 Claude 远程 SSH 连接说明
              </h3>
              <button
                type="button"
                className="icon"
                aria-label="收起连接说明"
                onClick={() => setGuideOpen(false)}
              >
                <Icon name="X" size={15} />
              </button>
            </div>
            <div className="grid">
              <div className="remote-guide-item">
                <b>1. A/B 分离原理</b>
                <p>
                  Relay 守护进程与 Web 控制台运行在 A 机，代码仓库、Git Worktree 与原生{' '}
                  <code>claude</code> 进程完整保留在 B 机，无需把源码同步到 A 机。
                </p>
              </div>
              <div className="remote-guide-item">
                <b>2. SSH ControlMaster 长连接复用与密钥认证</b>
                <p>
                  支持指定私钥路径（如 <code>~/.ssh/id_ed25519</code>）与跳板机{' '}
                  <code>ProxyJump</code>，通过 ControlMaster 复用单条 SSH 通道降低延迟，全程免密密钥认证、绝不存储明文密码。
                </p>
              </div>
              <div className="remote-guide-item">
                <b>3. 反向隧道 Hooks 回传</b>
                <p>
                  点击「安装远端 Hooks」将官方 Hook 写入 B 机仓库的{' '}
                  <code>.claude/settings.local.json</code>，并通过 SSH 反向端口转发把审批、子代理与完成事件安全回传到 A 机{' '}
                  <code>127.0.0.1:48740</code>。
                </p>
              </div>
              <div className="remote-guide-item">
                <b>4. 租约代次防断网重跑</b>
                <p>
                  每次建连探测递增 <code>lease_generation (gen #N)</code>
                  ，网络抖动恢复时先核对执行器身份与租约代次再补读事件，绝不在本机或远端重复执行同一任务。
                </p>
              </div>
            </div>
          </div>
        )}

        {/* 本机执行器与合规隔离区 */}
        <div className="row spread wrap" style={{ marginBottom: 12 }}>
          <h3 className="row">
            <Icon name="Laptop" size={17} className="blue" />
            本机执行器与合规隔离
          </h3>
          <span className="small">消费者订阅只走原生 CLI · 无人值守只认官方 API Key</span>
        </div>

        <div className="grid">
          <div className="box">
            <div className="row spread">
              <h3>
                <Icon name="Laptop" size={20} className="blue" />
                引擎 A · Native Claude CLI
              </h3>
              <span className={`tag ${engineA.available ? 'green' : 'red'}`}>
                <span className={`dot ${engineA.available ? 'live' : ''}`} />
                {engineA.available ? '在线' : '不可用'}
              </span>
            </div>
            <p>
              <b>订阅安全伴侣模式</b> · PTY 托管未修改的原生 <code>claude --session-id</code>
              ，通过只读 JSONL 增量观察器与官方 Hooks 驱动界面。
            </p>
            <div className="stack" style={{ gap: 6, marginBottom: 14 }}>
              <div className="row small">
                <Icon name="CircleCheck" size={14} className="green" />
                <span>支持日常交互开发、Subagent 侧链、天然 1h 缓存 TTL</span>
              </div>
              <div className="row small">
                <Icon name="CircleCheck" size={14} className="green" />
                <span>一键复制 <code>claude --resume</code> 原生终端逃生口</span>
              </div>
              <div className="row small">
                <Icon name="Ban" size={14} className="orange" />
                <span>合规锁定：禁止用于 Cron 定时无人值守或批量自动跑队列</span>
              </div>
            </div>
            {engineA.reason && <p className="small red">{engineA.reason}</p>}
            {localHookResult && (
              <div
                className={`remote-hook-note ${localHookResult.ok ? 'ok' : 'err'}`}
                style={{ marginBottom: 12 }}
              >
                <Icon
                  name={localHookResult.ok ? 'CircleCheck' : 'CircleX'}
                  size={14}
                  className={localHookResult.ok ? 'green' : 'red'}
                />
                <span className="cut" title={localHookResult.path || localHookResult.message}>
                  {localHookResult.message ||
                    (localHookResult.ok ? '本机项目 Hooks 已就绪' : '本机 Hooks 安装失败')}
                  {localHookResult.path ? ` · ${localHookResult.path}` : ''}
                </span>
              </div>
            )}
            <div className="row wrap" style={{ gap: 8 }}>
              <button type="button" className="btn tint" onClick={() => setActivePage('work')}>
                <Icon name="ArrowUpRight" size={14} />
                前往工作台使用
              </button>
              {activeProject && !activeProject.remote_host_id && (
                <button
                  type="button"
                  className="btn"
                  disabled={installingLocalHooks}
                  title={`为本机项目 ${activeProject.name} (${activeProject.cwd}) 安装 .claude/settings.local.json Hooks`}
                  onClick={() => void handleInstallLocalHooks()}
                >
                  <Icon
                    name={installingLocalHooks ? 'LoaderCircle' : 'Cable'}
                    size={14}
                    className={installingLocalHooks ? 'spin' : ''}
                  />
                  {installingLocalHooks ? '安装中…' : '安装当前项目 Hooks'}
                </button>
              )}
            </div>
          </div>

          <div className="box">
            <div className="row spread">
              <h3>
                <Icon name="Server" size={20} className="blue" />
                引擎 B · Agent SDK
              </h3>
              <span className={`tag ${engineB.available ? 'green' : 'orange'}`}>
                <span className={`dot ${engineB.available ? 'live' : ''}`} />
                {engineB.available ? '在线' : '未配置 Key'}
              </span>
            </div>
            <p>
              <b>仅 API Key 无人值守引擎</b> · 基于{' '}
              <code>@anthropic-ai/claude-agent-sdk</code>
              ，强制显式校验 API Key，严禁 OAuth 订阅回退。
            </p>
            <div className="stack" style={{ gap: 6, marginBottom: 14 }}>
              <div className="row small">
                <Icon name="CircleCheck" size={14} className="green" />
                <span>网页内嵌结构化 <code>canUseTool</code> 权限审批卡片</span>
              </div>
              <div className="row small">
                <Icon name="CircleCheck" size={14} className="green" />
                <span>解锁无人值守需求池、Cron 定时执行、Strike-1 自动修复与 Draft PR</span>
              </div>
              <div className="row small">
                <Icon name="ShieldCheck" size={14} className="blue" />
                <span>受单任务预算上限、每日预算熔断与独立 Worktree 沙箱保护</span>
              </div>
            </div>
            {engineB.reason && (
              <div className="card warn" style={{ marginTop: 0, padding: '10px 12px' }}>
                <small style={{ color: '#8f550b' }}>{engineB.reason}</small>
              </div>
            )}
          </div>
        </div>

        {/* 远程 SSH 设备管理区 */}
        <div className="row spread wrap paneltitle">
          <div>
            <h3 className="row">
              <Icon name="Server" size={17} className="blue" />
              远程 SSH 设备（A 机 Relay → B 机多智能体 CLI）
              <span className="tag blue">{remoteHosts.length} 台</span>
            </h3>
            <p className="small" style={{ marginTop: 3 }}>
              保存 B 机 SSH 连接信息，探测远端 Claude / Codex / Antigravity 与 Git 环境，一键部署反向隧道 Hooks 并在新建项目或会话时直接绑定。
            </p>
          </div>
          <div className="row">
            <button
              type="button"
              className="btn tiny"
              onClick={() => setGuideOpen((v) => !v)}
            >
              <Icon name="Cable" size={13} />
              {guideOpen ? '收起说明' : '连接说明'}
            </button>
            <button type="button" className="btn primary tiny" onClick={openCreateModal}>
              <Icon name="Plus" size={13} />
              添加远程设备
            </button>
          </div>
        </div>

        {remoteHosts.length > 0 ? (
          <div className="grid">
            {remoteHosts.map((host) => (
              <RemoteHostCard
                key={host.id}
                host={host}
                probe={probeResultsByHostId[host.id]}
                probing={Boolean(probingIds[host.id])}
                installing={Boolean(installingIds[host.id])}
                hookResult={hookResultByHostId[host.id]}
                confirmingDelete={confirmDeleteId === host.id}
                deleting={Boolean(deletingIds[host.id])}
                onProbe={() => void handleProbe(host)}
                onInstallHooks={() => void handleInstallHooks(host)}
                onEdit={() => openEditModal(host)}
                onRequestDelete={() => setConfirmDeleteId(host.id)}
                onCancelDelete={() => setConfirmDeleteId(null)}
                onConfirmDelete={() => void handleDelete(host)}
                onContextMenu={(e) => openMenu(e, buildHostMenu(host))}
              />
            ))}
          </div>
        ) : (
          <div className="box empty-state">
            <Icon name="Server" size={28} className="blue" />
            <h3 style={{ marginTop: 10 }}>尚未配置远程 SSH 设备</h3>
            <p className="small" style={{ marginBottom: 16 }}>
              如果你的代码仓库与 Claude Code 运行在另一台 Linux / macOS 开发机或 GPU 服务器上，点击下方添加即可从本机 Relay 直接调度。
            </p>
            <div className="row" style={{ justifyContent: 'center' }}>
              <button type="button" className="btn primary" onClick={openCreateModal}>
                <Icon name="Plus" size={15} />
                添加第一台远程设备
              </button>
              <button type="button" className="btn" onClick={() => setGuideOpen(true)}>
                <Icon name="Cable" size={14} />
                查看连接说明
              </button>
            </div>
          </div>
        )}

        {/* 底部运行策略卡片（对齐 runners.png） */}
        <h3 className="paneltitle">运行策略</h3>
        <div className="box">
          <p style={{ marginTop: 0 }}>
            远端持有进程和会话记录。连接恢复时先核对执行器身份与租约代次，再补读事件。失联期间不会在本机重跑同一个任务。
          </p>
          <div className="rule" />
          <div className="row wrap" style={{ gap: 22 }}>
            <div>
              <small>监听地址</small>
              <div className="mono">127.0.0.1:48740（仅本机回环）</div>
            </div>
            <div>
              <small>Hook 回调端点</small>
              <div className="mono">
                {health?.hookEndpoint || 'http://127.0.0.1:48740/api/hooks/claude'}
              </div>
            </div>
            <div>
              <small>守护进程版本</small>
              <div className="mono">{health?.version || '待连接'}</div>
            </div>
          </div>
        </div>
      </div>

      {modalMode && (
        <RemoteHostModal
          mode={modalMode}
          initialHost={editingHost}
          onClose={closeModal}
          onSubmit={async (payload) => {
            if (modalMode === 'edit' && editingHost) {
              await editRemoteHost(editingHost.id, payload);
            } else {
              await addRemoteHost(payload);
            }
            closeModal();
          }}
          showToast={showToast}
        />
      )}

      <ContextMenu menu={menu} onClose={closeMenu} />
    </section>
  );
}

function RemoteHostCard({
  host,
  probe,
  probing,
  installing,
  hookResult,
  confirmingDelete,
  deleting,
  onProbe,
  onInstallHooks,
  onEdit,
  onRequestDelete,
  onCancelDelete,
  onConfirmDelete,
  onContextMenu,
}: {
  host: RemoteHost;
  probe?: RemoteHostProbeResult;
  probing: boolean;
  installing: boolean;
  hookResult?: { ok: boolean; path?: string; message?: string };
  confirmingDelete: boolean;
  deleting: boolean;
  onProbe: () => void;
  onInstallHooks: () => void;
  onEdit: () => void;
  onRequestDelete: () => void;
  onCancelDelete: () => void;
  onConfirmDelete: () => void;
  onContextMenu?: (e: MouseEvent<HTMLDivElement>) => void;
}) {
  const statusMeta = HOST_STATUS_META[host.status] ?? HOST_STATUS_META.unknown;
  const errText = probe && !probe.reachable ? probe.error || host.last_error : host.last_error;
  const defaultAgent: AgentCli = host.default_agent ?? 'claude';
  const cliStatuses: Array<{
    key: string;
    label: string;
    agent?: AgentCli;
    bin: string;
    version: string | null | undefined;
  }> = [
    {
      key: 'claude',
      label: 'Claude',
      agent: 'claude',
      bin: host.claude_bin || 'claude',
      version: probe?.claudeVersion,
    },
    {
      key: 'codex',
      label: 'Codex',
      agent: 'codex',
      bin: host.codex_bin || 'codex',
      version: probe?.codexVersion,
    },
    {
      key: 'agy',
      label: 'AGY',
      agent: 'agy',
      bin: host.agy_bin || 'agy',
      version: probe?.agyVersion,
    },
    {
      key: 'git',
      label: 'Git',
      bin: 'git',
      version: probe?.gitVersion,
    },
  ];

  return (
    <div
      className="box remote-card"
      onContextMenu={onContextMenu}
      title="右键可测试连接、复制 SSH 命令或管理设备"
    >
      <div className="row spread">
        <h3 className="cut">
          <Icon name="Server" size={19} className="blue" />
          <span className="cut">{host.name}</span>
        </h3>
        <div className="row" style={{ gap: 6, flexShrink: 0 }}>
          {probe?.reachable && (
            <span className="tag mono" title="最近一次 SSH 探测往返延迟">
              {probe.latencyMs}ms
            </span>
          )}
          <span className={`tag ${statusMeta.tagCls}`}>
            <span className={`dot ${statusMeta.live ? 'live' : ''}`} />
            {statusMeta.label}
          </span>
        </div>
      </div>

      <div className="row wrap remote-target">
        <span className="mono">
          {host.username}@{host.host}:{host.port}
        </span>
        <span
          className="tag remote-default-agent"
          title={`默认智能体：${AGENT_META[defaultAgent].label}`}
        >
          <AgentIcon agent={defaultAgent} size={13} />
          默认 {AGENT_META[defaultAgent].shortLabel}
        </span>
        {host.proxy_jump && (
          <span className="tag" title={`ProxyJump: ${host.proxy_jump}`}>
            跳板 {host.proxy_jump}
          </span>
        )}
        <span className="tag blue push" title="断网重连校验的租约代次">
          租约代次 gen #{host.lease_generation}
        </span>
      </div>

      {/* Multi-CLI Probe Badges (Claude / Codex / AGY / Git) */}
      <div className="remote-cli-badges" aria-label="远端 CLI 探测状态">
        {cliStatuses.map((cli) => {
          const hasProbe = Boolean(probe);
          const installed = Boolean(cli.version);
          const cls = !hasProbe ? 'pending' : installed ? 'installed' : 'missing';
          const valueText = !hasProbe
            ? cli.key === 'git'
              ? '待探测'
              : cli.bin
            : installed
              ? cli.version!
              : '未安装';
          return (
            <span
              key={cli.key}
              className={`cli-ver-badge ${cls}`}
              title={`${cli.label} (${cli.bin}): ${valueText}`}
            >
              {cli.agent ? (
                <AgentIcon agent={cli.agent} size={13} />
              ) : (
                <Icon name="GitBranch" size={12} />
              )}
              <span className="cli-ver-name">{cli.label}</span>
              <span className="cli-ver-val mono cut">{valueText}</span>
            </span>
          );
        })}
      </div>

      <div className="remote-meta-grid">
        <div className="remote-meta-item">
          <small>远端主机 / OS</small>
          <span className="cut" title={probe?.os || probe?.hostname || ''}>
            {probe?.hostname || probe?.os
              ? [probe.hostname, probe.os].filter(Boolean).join(' · ')
              : '点击「测试连接」获取'}
          </span>
        </div>
        <div className="remote-meta-item">
          <small>默认仓库路径</small>
          <span className="mono cut" title={host.default_cwd || ''}>
            {host.default_cwd ? (
              <>
                {host.default_cwd}
                {probe?.defaultCwdExists === true && (
                  <span className="green"> ✓</span>
                )}
                {probe?.defaultCwdExists === false && (
                  <span className="orange"> (不存在)</span>
                )}
              </>
            ) : (
              '未设置'
            )}
          </span>
        </div>
        <div className="remote-meta-item">
          <small>SSH 私钥</small>
          <span className="mono cut">{host.identity_file || '默认 SSH Agent / ~/.ssh'}</span>
        </div>
        <div className="remote-meta-item">
          <small>最近探测在线</small>
          <span>{host.last_seen_at ? formatClockTime(host.last_seen_at) : '从未在线'}</span>
        </div>
      </div>

      {errText && (
        <div className="remote-err">
          <Icon name="CircleAlert" size={14} className="red" />
          <span className="mono">{errText}</span>
        </div>
      )}

      {hookResult && (
        <div className={`remote-hook-note ${hookResult.ok ? 'ok' : 'err'}`}>
          <Icon
            name={hookResult.ok ? 'CircleCheck' : 'CircleX'}
            size={14}
            className={hookResult.ok ? 'green' : 'red'}
          />
          <span className="cut" title={hookResult.path || hookResult.message}>
            {hookResult.message || (hookResult.ok ? '远端 Hooks 已就绪' : 'Hooks 安装失败')}
            {hookResult.path ? ` · ${hookResult.path}` : ''}
          </span>
        </div>
      )}

      <div className="row wrap remote-actions">
        <button
          type="button"
          className="btn primary tiny"
          disabled={probing}
          onClick={onProbe}
        >
          <Icon name={probing ? 'LoaderCircle' : 'Play'} size={13} className={probing ? 'spin' : ''} />
          {probing ? '测试中…' : '测试连接'}
        </button>

        <button
          type="button"
          className="btn tint tiny"
          disabled={installing}
          onClick={onInstallHooks}
          title={
            host.default_cwd
              ? `在远端 ${host.default_cwd} 写入 Relay Hooks`
              : '在远端用户目录写入 Relay Hooks'
          }
        >
          <Icon
            name={installing ? 'LoaderCircle' : 'Cable'}
            size={13}
            className={installing ? 'spin' : ''}
          />
          {installing ? '安装中…' : '安装远端 Hooks'}
        </button>

        <span className="push" />

        {!confirmingDelete ? (
          <>
            <button type="button" className="btn tiny" onClick={onEdit}>
              <Icon name="Pencil" size={12} />
              编辑
            </button>
            <button type="button" className="btn tiny danger" onClick={onRequestDelete}>
              删除
            </button>
          </>
        ) : (
          <div className="row" style={{ gap: 6 }}>
            <button
              type="button"
              className="btn tiny danger"
              disabled={deleting}
              onClick={onConfirmDelete}
            >
              {deleting ? '删除中…' : '确认删除'}
            </button>
            <button type="button" className="btn tiny" onClick={onCancelDelete}>
              取消
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

function RemoteHostModal({
  mode,
  initialHost,
  onClose,
  onSubmit,
  showToast,
}: {
  mode: 'create' | 'edit';
  initialHost: RemoteHost | null;
  onClose: () => void;
  onSubmit: (req: CreateRemoteHostRequest) => Promise<void>;
  showToast: (msg: string) => void;
}) {
  const [name, setName] = useState(initialHost?.name ?? '');
  const [host, setHost] = useState(initialHost?.host ?? '');
  const [port, setPort] = useState(String(initialHost?.port ?? 22));
  const [username, setUsername] = useState(initialHost?.username ?? '');
  const [identityFile, setIdentityFile] = useState(initialHost?.identity_file ?? '');
  const [proxyJump, setProxyJump] = useState(initialHost?.proxy_jump ?? '');
  const [defaultCwd, setDefaultCwd] = useState(initialHost?.default_cwd ?? '');
  const [defaultAgent, setDefaultAgent] = useState<AgentCli>(
    initialHost?.default_agent ?? 'claude',
  );
  const [claudeBin, setClaudeBin] = useState(initialHost?.claude_bin ?? 'claude');
  const [codexBin, setCodexBin] = useState(initialHost?.codex_bin ?? 'codex');
  const [agyBin, setAgyBin] = useState(initialHost?.agy_bin ?? 'agy');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!name.trim() || !host.trim() || !username.trim()) {
      showToast('请填写设备名称、SSH 主机地址和用户名');
      return;
    }
    const parsedPort = Number.parseInt(port, 10);
    if (!Number.isFinite(parsedPort) || parsedPort <= 0 || parsedPort > 65535) {
      showToast('SSH 端口需为 1~65535 之间的整数');
      return;
    }
    setSaving(true);
    try {
      await onSubmit({
        name: name.trim(),
        host: host.trim(),
        port: parsedPort,
        username: username.trim(),
        identity_file: identityFile.trim() || null,
        proxy_jump: proxyJump.trim() || null,
        default_cwd: defaultCwd.trim() || null,
        claude_bin: claudeBin.trim() || 'claude',
        codex_bin: codexBin.trim() || 'codex',
        agy_bin: agyBin.trim() || 'agy',
        default_agent: defaultAgent,
      });
    } catch (err) {
      showToast(`保存失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      className="overlay"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <section
        className="modal"
        role="dialog"
        aria-modal="true"
        aria-label={mode === 'edit' ? '编辑远程 SSH 设备' : '添加远程 SSH 设备'}
      >
        <div className="row spread modalhead">
          <h2>{mode === 'edit' ? `编辑远程设备 · ${initialHost?.name}` : '添加远程 SSH 设备'}</h2>
          <button type="button" className="icon" aria-label="关闭" onClick={onClose}>
            <Icon name="X" size={17} />
          </button>
        </div>

        <form onSubmit={(e) => void handleSubmit(e)}>
          <div className="grid">
            <label className="field" style={{ marginTop: 0 }}>
              设备名称
              <input
                type="text"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="例如：dev-gpu-b"
                autoFocus
              />
            </label>

            <label className="field" style={{ marginTop: 0 }}>
              用户名
              <input
                type="text"
                className="mono"
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                placeholder="例如：ubuntu"
              />
            </label>
          </div>

          <div className="grid">
            <label className="field">
              SSH 主机地址（IP / 域名）
              <input
                type="text"
                className="mono"
                value={host}
                onChange={(e) => setHost(e.target.value)}
                placeholder="10.24.0.88 或 gpu.internal"
              />
            </label>

            <label className="field">
              SSH 端口
              <input
                type="number"
                min={1}
                max={65535}
                className="mono"
                value={port}
                onChange={(e) => setPort(e.target.value)}
                placeholder="22"
              />
            </label>
          </div>

          <div className="grid">
            <label className="field">
              私钥路径（可选）
              <input
                type="text"
                className="mono"
                value={identityFile}
                onChange={(e) => setIdentityFile(e.target.value)}
                placeholder="~/.ssh/id_ed25519"
              />
            </label>

            <label className="field">
              跳板机 ProxyJump（可选）
              <input
                type="text"
                className="mono"
                value={proxyJump}
                onChange={(e) => setProxyJump(e.target.value)}
                placeholder="bastion@jump.example.com"
              />
            </label>
          </div>

          <RemotePathField
            label="远端默认仓库路径（可选，新建项目绑定时自动预填）"
            connection={{
              host: host.trim(), username: username.trim(), port: Number(port),
              identity_file: identityFile.trim() || null, proxy_jump: proxyJump.trim() || null,
            }}
            value={defaultCwd}
            onChange={setDefaultCwd}
            placeholder="/home/user/repo"
          />

          <div className="field-block">
            <span className="field-label">默认智能体</span>
            <div className="agent-seg" role="radiogroup" aria-label="默认智能体">
              {AGENT_ORDER.map((agent) => {
                const active = defaultAgent === agent;
                return (
                  <button
                    key={agent}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    className={`agent-seg-btn ${active ? 'active' : ''}`}
                    onClick={() => setDefaultAgent(agent)}
                  >
                    <AgentIcon agent={agent} size={15} />
                    <span>{AGENT_META[agent].label}</span>
                  </button>
                );
              })}
            </div>
          </div>

          <div className="remote-cli-grid">
            <label className="field">
              远端 Claude 命令
              <input
                type="text"
                className="mono"
                value={claudeBin}
                onChange={(e) => setClaudeBin(e.target.value)}
                placeholder="claude"
              />
            </label>

            <label className="field">
              远端 Codex 命令
              <input
                type="text"
                className="mono"
                value={codexBin}
                onChange={(e) => setCodexBin(e.target.value)}
                placeholder="codex"
              />
            </label>

            <label className="field">
              远端 Antigravity 命令
              <input
                type="text"
                className="mono"
                value={agyBin}
                onChange={(e) => setAgyBin(e.target.value)}
                placeholder="agy"
              />
            </label>
          </div>

          <p className="small" style={{ marginTop: 10 }}>
            提示：保存后可立即点击「测试连接」验证 SSH 连通性与远端 Claude / Codex / Antigravity / Git 版本，再点击「安装远端 Hooks」完成 A/B 联动配置。
          </p>

          <div className="actions">
            <button type="button" className="btn" onClick={onClose}>
              取消
            </button>
            <button type="submit" className="btn primary" disabled={saving}>
              {saving ? '保存中…' : mode === 'edit' ? '保存修改' : '保存远程设备'}
            </button>
          </div>
        </form>
      </section>
    </div>
  );
}
