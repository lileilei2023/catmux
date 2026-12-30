import { useAttachments } from './Attachments';
import { RemotePathField } from './RemotePathField';
import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  normalizePermissionModeForAgent,
  type AgentCli,
  type PermissionMode,
  type Project,
  type RemoteHost,
  type RunnerMode,
  type Session,
  type WorkflowTemplate,
} from '@relay/shared';
import { Icon } from './Icon';
import { DiffBlock } from './Inspector';
import {
  AGENT_META,
  ModelEffortPicker,
  getDefaultModelForAgent,
  type ModelEffortValue,
} from './ModelEffortPicker';
import { PermissionPicker } from './PermissionPicker';
import { useRelay } from '../store/RelayContext';
import { copyToClipboard, highlightCodeLine } from '../utils/format';

export function Modals() {
  const {
    projects,
    activeProject,
    activeProjectId,
    remoteHosts,
    sessions,
    projectModalOpen,
    setProjectModalOpen,
    selectProject,
    createProject,
    updateProject,
    deleteProject,
    newSessionModalOpen,
    setNewSessionModalOpen,
    newSessionPresetGroup,
    createSession,
    budgetModalOpen,
    setBudgetModalOpen,
    updateDailyBudget,
    insights,
    health,
    filePreview,
    setFilePreview,
    expandedDiff,
    setExpandedDiff,
    promptDialog,
    setPromptDialog,
    openPromptDialog,
    setActivePage,
    showToast,
  } = useRelay();

  return (
    <>
      {projectModalOpen && (
        <ProjectModal
          projects={projects}
          activeProjectId={activeProjectId}
          remoteHosts={remoteHosts}
          onClose={() => setProjectModalOpen(false)}
          onSelect={selectProject}
          onCreate={createProject}
          onUpdate={updateProject}
          onDelete={deleteProject}
          openPromptDialog={openPromptDialog}
          onGoRunners={() => {
            setProjectModalOpen(false);
            setActivePage('runners');
          }}
          showToast={showToast}
        />
      )}

      {newSessionModalOpen && (
        <NewSessionModal
          projects={projects}
          activeProjectId={activeProjectId}
          remoteHosts={remoteHosts}
          sessions={sessions}
          presetGroup={newSessionPresetGroup}
          apiSdkAvailable={Boolean(
            health?.runners.find((r) => r.mode === 'api_sdk')?.available,
          )}
          onClose={() => setNewSessionModalOpen(false)}
          onCreate={createSession}
          showToast={showToast}
        />
      )}

      {budgetModalOpen && (
        <BudgetModal
          currentBudget={
            activeProject?.config.dailyBudgetUsd ?? insights?.dailyBudgetUsd ?? 12
          }
          onClose={() => setBudgetModalOpen(false)}
          onSave={updateDailyBudget}
          showToast={showToast}
        />
      )}

      {filePreview && (
        <div
          className="overlay"
          onClick={(e) => {
            if (e.target === e.currentTarget) setFilePreview(null);
          }}
        >
          <section className="modal wide" role="dialog" aria-modal="true" aria-label="源码预览">
            <div className="row spread modalhead">
              <div className="cut">
                <h2 className="cut">{filePreview.path}</h2>
                {filePreview.truncated && (
                  <small className="orange">文件较大，已截断预览</small>
                )}
              </div>
              <div className="row">
                <button
                  type="button"
                  className="btn tiny"
                  onClick={async () => {
                    const ok = await copyToClipboard(filePreview.content);
                    showToast(ok ? '文件内容已复制' : '复制失败');
                  }}
                >
                  <Icon name="Copy" size={13} />
                  复制
                </button>
                <button
                  type="button"
                  className="icon"
                  aria-label="关闭"
                  onClick={() => setFilePreview(null)}
                >
                  <Icon name="X" size={17} />
                </button>
              </div>
            </div>
            <div className="editor" style={{ margin: 0 }}>
              <pre style={{ maxHeight: '66vh', height: 'auto' }}>
                {filePreview.content.replace(/\r\n/g, '\n').split('\n').map((line, i) => (
                  <span key={i} className="editor-line-ctx">
                    <span className="no">{i + 1}</span>
                    {highlightCodeLine(line)}
                  </span>
                ))}
              </pre>
            </div>
          </section>
        </div>
      )}

      {expandedDiff && (
        <div
          className="overlay"
          onClick={(e) => {
            if (e.target === e.currentTarget) setExpandedDiff(null);
          }}
        >
          <section className="modal wide" role="dialog" aria-modal="true" aria-label="查看文件变更">
            <div className="row spread modalhead">
              <h2 className="cut">{expandedDiff.path}</h2>
              <button
                type="button"
                className="icon"
                aria-label="关闭"
                onClick={() => setExpandedDiff(null)}
              >
                <Icon name="X" size={17} />
              </button>
            </div>
            <DiffBlock file={expandedDiff} expanded onCopy={showToast} />
          </section>
        </div>
      )}

      {promptDialog && (
        <PromptDialogModal
          dialog={promptDialog}
          onClose={() => setPromptDialog(null)}
        />
      )}
    </>
  );
}

function ProjectModal({
  projects,
  activeProjectId,
  remoteHosts,
  onClose,
  onSelect,
  onCreate,
  onUpdate,
  onDelete,
  openPromptDialog,
  onGoRunners,
  showToast,
}: {
  projects: ReturnType<typeof useRelay>['projects'];
  activeProjectId: string | null;
  remoteHosts: RemoteHost[];
  onClose: () => void;
  onSelect: (id: string) => void;
  onCreate: ReturnType<typeof useRelay>['createProject'];
  onUpdate: ReturnType<typeof useRelay>['updateProject'];
  onDelete: ReturnType<typeof useRelay>['deleteProject'];
  openPromptDialog: ReturnType<typeof useRelay>['openPromptDialog'];
  onGoRunners: () => void;
  showToast: (m: string) => void;
}) {
  const [viewMode, setViewMode] = useState<'list' | 'create' | 'edit'>(
    projects.length === 0 ? 'create' : 'list',
  );
  const [name, setName] = useState('');
  const [cwd, setCwd] = useState('');
  const [remoteHostId, setRemoteHostId] = useState<string>('');
  const [autoFilledCwd, setAutoFilledCwd] = useState<string>('');
  const [template, setTemplate] = useState<WorkflowTemplate>('train');
  const [baseBranch, setBaseBranch] = useState('main');
  const [submitting, setSubmitting] = useState(false);

  // Edit Project Settings state
  const [editingProject, setEditingProject] = useState<Project | null>(null);
  const [editName, setEditName] = useState('');
  const [editRemoteHostId, setEditRemoteHostId] = useState('');
  const [editTemplate, setEditTemplate] = useState<WorkflowTemplate>('train');
  const [editBaseBranch, setEditBaseBranch] = useState('main');
  const [editPrTargetBranch, setEditPrTargetBranch] = useState('main');
  const [editLintCmd, setEditLintCmd] = useState('');
  const [editTypecheckCmd, setEditTypecheckCmd] = useState('');
  const [editTestCmd, setEditTestCmd] = useState('');
  const [editAllowedPrefixes, setEditAllowedPrefixes] = useState('');

  const openEditProject = (p: Project) => {
    setEditingProject(p);
    setEditName(p.name);
    setEditRemoteHostId(p.remote_host_id ?? '');
    setEditTemplate(p.workflow_template);
    setEditBaseBranch(p.default_base_branch || 'main');
    setEditPrTargetBranch(p.pr_target_branch || 'main');
    setEditLintCmd(p.config.lintCmd ?? '');
    setEditTypecheckCmd(p.config.typecheckCmd ?? '');
    setEditTestCmd(p.config.testCmd ?? '');
    setEditAllowedPrefixes((p.config.allowedBashPrefixes ?? []).join(', '));
    setViewMode('edit');
  };

  const handleEditSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!editingProject) return;
    const trimmedName = editName.trim();
    if (!trimmedName) {
      showToast('项目名称不能为空');
      return;
    }
    const prefixes = editAllowedPrefixes
      .split(/[\n,]/)
      .map((s) => s.trim())
      .filter(Boolean);
    setSubmitting(true);
    try {
      const updated = await onUpdate(editingProject.id, {
        name: trimmedName,
        remote_host_id: editRemoteHostId || null,
        workflow_template: editTemplate,
        default_base_branch: editBaseBranch.trim() || 'main',
        pr_target_branch: editPrTargetBranch.trim() || 'main',
        config: {
          ...editingProject.config,
          lintCmd: editLintCmd.trim(),
          typecheckCmd: editTypecheckCmd.trim(),
          testCmd: editTestCmd.trim(),
          allowedBashPrefixes: prefixes,
        },
      });
      if (updated) {
        setEditingProject(null);
        setViewMode('list');
      }
    } finally {
      setSubmitting(false);
    }
  };

  const hostById = useMemo(
    () => new Map(remoteHosts.map((h) => [h.id, h])),
    [remoteHosts],
  );
  const selectedHost = remoteHostId ? hostById.get(remoteHostId) ?? null : null;

  const handleHostChange = (nextHostId: string) => {
    setRemoteHostId(nextHostId);
    const nextHost = nextHostId ? hostById.get(nextHostId) : undefined;
    const isEmptyOrAuto = !cwd.trim() || cwd === autoFilledCwd;
    if (nextHost?.default_cwd && isEmptyOrAuto) {
      setCwd(nextHost.default_cwd);
      setAutoFilledCwd(nextHost.default_cwd);
    } else if (!nextHost && cwd === autoFilledCwd) {
      setCwd('');
      setAutoFilledCwd('');
    }
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!name.trim() || !cwd.trim()) {
      showToast(
        selectedHost
          ? '请填写项目名称和远端 B 机仓库绝对路径'
          : '请填写项目名称和本地仓库绝对路径',
      );
      return;
    }
    setSubmitting(true);
    try {
      await onCreate({
        name: name.trim(),
        cwd: cwd.trim(),
        remote_host_id: remoteHostId || null,
        workflow_template: template,
        default_base_branch: baseBranch.trim() || 'main',
        pr_target_branch: baseBranch.trim() || 'main',
      });
    } catch (err) {
      showToast(`创建项目失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="overlay"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <section className="modal" role="dialog" aria-modal="true" aria-label="项目管理">
        <div className="row spread modalhead">
          <h2>
            {viewMode === 'create'
              ? '新建项目'
              : viewMode === 'edit' && editingProject
                ? `项目设置 · ${editingProject.name}`
                : '切换项目'}
          </h2>
          <button type="button" className="icon" aria-label="关闭" onClick={onClose}>
            <Icon name="X" size={17} />
          </button>
        </div>

        {viewMode === 'list' ? (
          <>
            <div className="stack" style={{ gap: 8 }}>
              {projects.map((p) => {
                const boundHost = p.remote_host_id ? hostById.get(p.remote_host_id) : undefined;
                return (
                  <div
                    key={p.id}
                    className={`box row spread proj-row ${p.id === activeProjectId ? 'is-active' : ''}`}
                    style={{
                      width: '100%',
                      padding: '10px 12px',
                      borderColor: p.id === activeProjectId ? '#d97757' : undefined,
                      background: p.id === activeProjectId ? '#faeee8' : 'white',
                    }}
                  >
                    <button
                      type="button"
                      className="proj-row-main cut grow"
                      onClick={() => onSelect(p.id)}
                    >
                      <div className="row" style={{ gap: 6 }}>
                        <b className="cut">{p.name}</b>
                        {p.remote_host_id && (
                          <span className="ssh-pill mini">
                            <Icon name="Server" size={10} />
                            SSH · {boundHost?.name ?? '远程设备'}
                          </span>
                        )}
                      </div>
                      <small className="mono cut" style={{ display: 'block', marginTop: 2 }}>
                        {p.cwd}
                      </small>
                    </button>
                    <div className="row proj-row-actions" style={{ gap: 4, flexShrink: 0 }}>
                      {p.id === activeProjectId && <span className="tag blue">当前</span>}
                      <button
                        type="button"
                        className="icon"
                        style={{ width: 26, height: 26 }}
                        title="项目设置（工作流、分支与 0-Token 门禁）"
                        aria-label={`设置 ${p.name}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          openEditProject(p);
                        }}
                      >
                        <Icon name="Settings2" size={13} />
                      </button>
                      <button
                        type="button"
                        className="icon"
                        style={{ width: 26, height: 26 }}
                        title="重命名项目"
                        aria-label={`重命名 ${p.name}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          openPromptDialog({
                            title: '重命名项目',
                            defaultValue: p.name,
                            placeholder: '输入新的项目名称…',
                            confirmLabel: '保存',
                            onConfirm: async (val) => {
                              const nextName = val.trim();
                              if (!nextName || nextName === p.name) return;
                              await onUpdate(p.id, { name: nextName });
                            },
                          });
                        }}
                      >
                        <Icon name="Pencil" size={13} />
                      </button>
                      <button
                        type="button"
                        className="icon"
                        style={{ width: 26, height: 26, color: 'var(--red)' }}
                        title="删除项目"
                        aria-label={`删除 ${p.name}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          openPromptDialog({
                            mode: 'confirm',
                            danger: true,
                            title: '删除项目',
                            description: `确定要从 Relay 移除项目「${p.name}」吗？（不会删除磁盘上的本地代码仓库）`,
                            confirmLabel: '确认删除',
                            onConfirm: async () => {
                              await onDelete(p.id);
                            },
                          });
                        }}
                      >
                        <Icon name="Trash2" size={13} />
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
            <div className="actions">
              <button type="button" className="btn" onClick={onClose}>
                关闭
              </button>
              <button type="button" className="btn primary" onClick={() => setViewMode('create')}>
                <Icon name="Plus" size={15} />
                添加项目仓库
              </button>
            </div>
          </>
        ) : viewMode === 'edit' && editingProject ? (
          <form onSubmit={(e) => void handleEditSubmit(e)}>
            <label className="field" style={{ marginTop: 0 }}>
              项目名称
              <input
                type="text"
                value={editName}
                onChange={(e) => setEditName(e.target.value)}
                placeholder="例如：orbit-shop"
                autoFocus
              />
            </label>

            <label className="field">
              仓库路径（只读）
              <input type="text" className="mono" value={editingProject.cwd} disabled />
            </label>

            <div className="grid">
              <label className="field">
                执行设备
                <select
                  value={editRemoteHostId}
                  onChange={(e) => setEditRemoteHostId(e.target.value)}
                >
                  <option value="">本机 (Local)</option>
                  {remoteHosts.map((h) => (
                    <option key={h.id} value={h.id}>
                      SSH · {h.name} ({h.username}@{h.host}:{h.port})
                    </option>
                  ))}
                </select>
              </label>

              <label className="field">
                工作流模板
                <select
                  value={editTemplate}
                  onChange={(e) => setEditTemplate(e.target.value as WorkflowTemplate)}
                >
                  <option value="train">发布班车（推荐）</option>
                  <option value="direct_pr">单任务独立 PR</option>
                  <option value="custom">自由模式</option>
                </select>
              </label>
            </div>

            <div className="grid">
              <label className="field">
                默认主干分支
                <input
                  type="text"
                  className="mono"
                  value={editBaseBranch}
                  onChange={(e) => setEditBaseBranch(e.target.value)}
                  placeholder="main"
                />
              </label>

              <label className="field">
                PR 目标分支
                <input
                  type="text"
                  className="mono"
                  value={editPrTargetBranch}
                  onChange={(e) => setEditPrTargetBranch(e.target.value)}
                  placeholder="main"
                />
              </label>
            </div>

            <div
              style={{
                marginTop: 14,
                paddingTop: 12,
                borderTop: '1px solid var(--line)',
              }}
            >
              <div className="row spread" style={{ marginBottom: 4 }}>
                <b style={{ fontSize: 13 }}>0-Token 门禁与命令白名单</b>
                <small className="muted">留空表示跳过对应检查</small>
              </div>

              <label className="field" style={{ marginTop: 8 }}>
                Lint 命令 (lintCmd)
                <input
                  type="text"
                  className="mono"
                  value={editLintCmd}
                  onChange={(e) => setEditLintCmd(e.target.value)}
                  placeholder="例如：pnpm lint"
                />
              </label>

              <label className="field">
                类型检查命令 (typecheckCmd)
                <input
                  type="text"
                  className="mono"
                  value={editTypecheckCmd}
                  onChange={(e) => setEditTypecheckCmd(e.target.value)}
                  placeholder="例如：pnpm typecheck"
                />
              </label>

              <label className="field">
                测试命令 (testCmd)
                <input
                  type="text"
                  className="mono"
                  value={editTestCmd}
                  onChange={(e) => setEditTestCmd(e.target.value)}
                  placeholder="例如：pnpm test"
                />
              </label>

              <label className="field">
                允许自动放行的 Bash 命令前缀（逗号分隔）
                <input
                  type="text"
                  className="mono"
                  value={editAllowedPrefixes}
                  onChange={(e) => setEditAllowedPrefixes(e.target.value)}
                  placeholder="例如：pnpm test, pnpm lint, git status"
                />
              </label>
            </div>

            <div className="actions">
              <button
                type="button"
                className="btn"
                onClick={() => {
                  setEditingProject(null);
                  setViewMode('list');
                }}
              >
                返回列表
              </button>
              <button type="submit" className="btn primary" disabled={submitting}>
                {submitting ? '保存中…' : '保存设置'}
              </button>
            </div>
          </form>
        ) : (
          <form onSubmit={(e) => void handleSubmit(e)}>
            <label className="field" style={{ marginTop: 0 }}>
              项目名称
              <input
                type="text"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="例如：orbit-shop"
                autoFocus
              />
            </label>

            <label className="field">
              执行设备
              <select
                value={remoteHostId}
                onChange={(e) => handleHostChange(e.target.value)}
              >
                <option value="">本机 (Local)</option>
                {remoteHosts.map((h) => (
                  <option key={h.id} value={h.id}>
                    SSH · {h.name} ({h.username}@{h.host}:{h.port})
                  </option>
                ))}
              </select>
            </label>

            {remoteHosts.length === 0 && (
              <div className="row spread" style={{ marginTop: 6 }}>
                <small>暂未添加远程 SSH 设备，可在「执行器」页配置 B 机。</small>
                <button type="button" className="textbtn" onClick={onGoRunners}>
                  前往配置
                </button>
              </div>
            )}

            <RemotePathField
              label={selectedHost ? `远端仓库路径（${selectedHost.name} 上的绝对路径）` : '本地仓库路径（绝对路径）'}
              connection={selectedHost}
              value={cwd}
              onChange={setCwd}
              placeholder={
                selectedHost?.default_cwd ||
                (selectedHost ? `/home/${selectedHost.username}/repo` : '/home/agent/work/my-repo')
              }
            />

            {selectedHost && (
              <small style={{ display: 'block', marginTop: 5 }}>
                {selectedHost.default_cwd
                  ? `提示：该远程设备默认仓库路径为 ${selectedHost.default_cwd}，可直接沿用或按项目修改。`
                  : `提示：将通过 SSH 在 ${selectedHost.username}@${selectedHost.host}:${selectedHost.port} 上运行 Claude。`}
              </small>
            )}

            <div className="grid">
              <label className="field">
                工作流模板
                <select
                  value={template}
                  onChange={(e) => setTemplate(e.target.value as WorkflowTemplate)}
                >
                  <option value="train">发布班车（推荐）</option>
                  <option value="direct_pr">单任务独立 PR</option>
                  <option value="custom">自由模式</option>
                </select>
              </label>

              <label className="field">
                默认主干分支
                <input
                  type="text"
                  value={baseBranch}
                  onChange={(e) => setBaseBranch(e.target.value)}
                  placeholder="main"
                />
              </label>
            </div>

            <div className="actions">
              {projects.length > 0 && (
                <button type="button" className="btn" onClick={() => setViewMode('list')}>
                  返回列表
                </button>
              )}
              <button type="submit" className="btn primary" disabled={submitting}>
                {submitting ? '保存中…' : '创建项目'}
              </button>
            </div>
          </form>
        )}
      </section>
    </div>
  );
}

const HOST_INHERIT = '__inherit__';
const HOST_LOCAL = '__local__';

function NewSessionModal({
  projects,
  activeProjectId,
  remoteHosts,
  sessions,
  presetGroup,
  apiSdkAvailable,
  onClose,
  onCreate,
  showToast,
}: {
  projects: ReturnType<typeof useRelay>['projects'];
  activeProjectId: string | null;
  remoteHosts: RemoteHost[];
  sessions: Session[];
  presetGroup: string | null;
  apiSdkAvailable: boolean;
  onClose: () => void;
  onCreate: ReturnType<typeof useRelay>['createSession'];
  showToast: (m: string) => void;
}) {
  const [projectId, setProjectId] = useState(activeProjectId ?? projects[0]?.id ?? '');
  const [deviceChoice, setDeviceChoice] = useState<string>(HOST_INHERIT);
  const [overrideCwd, setOverrideCwd] = useState<string>('');
  const [runnerMode, setRunnerMode] = useState<RunnerMode>('native');
  const [groupName, setGroupName] = useState<string>(presetGroup ?? '');
  const [prompt, setPrompt] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const existingGroups = useMemo(() => {
    const set = new Set<string>();
    for (const s of sessions) {
      if (s.project_id === projectId) {
        const g = s.group_name?.trim();
        if (g) set.add(g);
      }
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b, 'zh-CN'));
  }, [sessions, projectId]);

  const hostById = useMemo(
    () => new Map(remoteHosts.map((h) => [h.id, h])),
    [remoteHosts],
  );
  const selectedProject = useMemo(
    () => projects.find((p) => p.id === projectId) ?? null,
    [projects, projectId],
  );
  const projectBoundHost = selectedProject?.remote_host_id
    ? hostById.get(selectedProject.remote_host_id) ?? null
    : null;

  const resolvedRemoteHostId: string | null =
    deviceChoice === HOST_INHERIT
      ? (selectedProject?.remote_host_id ?? null)
      : deviceChoice === HOST_LOCAL
        ? null
        : deviceChoice;

  const isDeviceOverridden =
    deviceChoice !== HOST_INHERIT &&
    resolvedRemoteHostId !== (selectedProject?.remote_host_id ?? null);

  const attachments = useAttachments(projectId + resolvedRemoteHostId, submitting, setPrompt);
  const resolvedHost = resolvedRemoteHostId ? hostById.get(resolvedRemoteHostId) ?? null : null;

  const [pickerValue, setPickerValue] = useState<ModelEffortValue>(() => {
    const initialAgent: AgentCli = resolvedHost?.default_agent ?? 'claude';
    return {
      agentCli: initialAgent,
      model: getDefaultModelForAgent(initialAgent),
      effort: 'default',
      fastMode: false,
    };
  });

  const [permissionMode, setPermissionMode] = useState<PermissionMode>('ask');

  const apiSdkDisabled =
    !apiSdkAvailable || Boolean(resolvedRemoteHostId) || pickerValue.agentCli !== 'claude';

  useEffect(() => {
    if (apiSdkDisabled && runnerMode === 'api_sdk') {
      setRunnerMode('native');
    }
  }, [apiSdkDisabled, runnerMode]);

  useEffect(() => {
    setPermissionMode((prev) => normalizePermissionModeForAgent(pickerValue.agentCli, prev));
  }, [pickerValue.agentCli]);

  const lastSyncedHostIdRef = useRef<string | null>(resolvedRemoteHostId);

  useEffect(() => {
    if (lastSyncedHostIdRef.current === resolvedRemoteHostId) return;
    lastSyncedHostIdRef.current = resolvedRemoteHostId;
    if (resolvedHost?.default_agent) {
      const nextAgent = resolvedHost.default_agent;
      setPickerValue((prev) =>
        prev.agentCli === nextAgent
          ? prev
          : {
              ...prev,
              agentCli: nextAgent,
              model: getDefaultModelForAgent(nextAgent),
            },
      );
    }
  }, [resolvedRemoteHostId, resolvedHost]);

  const handleDeviceChange = (next: string) => {
    setDeviceChoice(next);
    if (next === HOST_INHERIT) {
      setOverrideCwd('');
    } else if (next === HOST_LOCAL) {
      setOverrideCwd(selectedProject?.remote_host_id ? '' : (selectedProject?.cwd ?? ''));
    } else {
      const h = hostById.get(next);
      setOverrideCwd(h?.default_cwd ?? '');
    }
  };

  const handleCreate = async (e: FormEvent) => {
    e.preventDefault();
    if (!projectId) {
      showToast('请先添加一个项目');
      return;
    }
    setSubmitting(true);
    try {
      await onCreate({
        project_id: projectId,
        remote_host_id: resolvedRemoteHostId,
        cwd: isDeviceOverridden && overrideCwd.trim() ? overrideCwd.trim() : undefined,
        runner_mode: apiSdkDisabled ? 'native' : runnerMode,
        agent_cli: pickerValue.agentCli,
        model: pickerValue.model || null,
        effort: pickerValue.effort,
        fast_mode: pickerValue.fastMode,
        permission_mode: normalizePermissionModeForAgent(pickerValue.agentCli, permissionMode),
        group_name: groupName.trim() || null,
        prompt: await attachments.prepare(prompt.trim(), resolvedRemoteHostId) || undefined,
      });
    } catch (err) {
      showToast(`创建对话失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="overlay"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <section className="modal" role="dialog" aria-modal="true" aria-label="新建对话">
        <div className="row spread modalhead">
          <h2>新建对话</h2>
          <button type="button" className="icon" aria-label="关闭" onClick={onClose}>
            <Icon name="X" size={17} />
          </button>
        </div>

        <form onSubmit={(e) => void handleCreate(e)}>
          <label className="field" style={{ marginTop: 0 }}>
            所属项目
            <select
              value={projectId}
              onChange={(e) => {
                setProjectId(e.target.value);
                setDeviceChoice(HOST_INHERIT);
                setOverrideCwd('');
              }}
            >
              {projects.map((p) => {
                const h = p.remote_host_id ? hostById.get(p.remote_host_id) : undefined;
                return (
                  <option key={p.id} value={p.id}>
                    {p.name} {h ? `[SSH · ${h.name}]` : `[Local]`} ({p.cwd})
                  </option>
                );
              })}
            </select>
          </label>

          <div className="grid">
            <label className="field">
              执行设备
              <select
                value={deviceChoice}
                onChange={(e) => handleDeviceChange(e.target.value)}
              >
                <option value={HOST_INHERIT}>
                  继承项目默认（
                  {projectBoundHost
                    ? `SSH · ${projectBoundHost.name}`
                    : selectedProject?.remote_host_id
                      ? 'SSH · 远程设备'
                      : '本机 Local'}
                  ）
                </option>
                <option value={HOST_LOCAL}>本机 (Local)</option>
                {remoteHosts.map((h) => (
                  <option key={h.id} value={h.id}>
                    SSH · {h.name} ({h.username}@{h.host}:{h.port})
                  </option>
                ))}
              </select>
            </label>

            <label className="field">
              执行引擎（合规硬隔离）
              <select
                value={apiSdkDisabled ? 'native' : runnerMode}
                onChange={(e) => setRunnerMode(e.target.value as RunnerMode)}
              >
                <option value="native">引擎 A · 原生 CLI（订阅伴侣）</option>
                <option value="api_sdk" disabled={apiSdkDisabled}>
                  引擎 B · Agent SDK（仅 API Key
                  {pickerValue.agentCli !== 'claude'
                    ? ' · 仅支持 Claude'
                    : resolvedRemoteHostId
                      ? ' · 仅支持本机'
                      : apiSdkAvailable
                        ? ''
                        : ' · 未配置 Key'}
                  ）
                </option>
              </select>
            </label>
          </div>

          {isDeviceOverridden && (
            <RemotePathField
              label="本次覆盖工作目录（可选）"
              connection={resolvedHost}
              value={overrideCwd}
              onChange={setOverrideCwd}
              placeholder={
                resolvedHost?.default_cwd ||
                (resolvedHost
                  ? `/home/${resolvedHost.username}/repo`
                  : selectedProject?.cwd || '/path/to/repo')
              }
            />
          )}

          {resolvedHost && (
            <div className="row" style={{ gap: 6, marginTop: 8 }}>
              <span className="ssh-pill">
                <Icon name="Server" size={11} />
                SSH · {resolvedHost.name}
              </span>
              <small className="mono cut">
                {resolvedHost.username}@{resolvedHost.host}:{resolvedHost.port}
              </small>
            </div>
          )}

          <div className="field-block">
            <div className="row spread">
              <span className="field-label">智能体 · 模型与推理力度</span>
              {resolvedHost?.default_agent && (
                <small className="muted">
                  已同步 {resolvedHost.name} 默认（{AGENT_META[resolvedHost.default_agent].shortLabel}）
                </small>
              )}
            </div>
            <ModelEffortPicker
              value={pickerValue}
              onChange={setPickerValue}
              align="down"
              fullWidth
            />
          </div>

          <div className="field-block">
            <span className="field-label">权限等级（适配 {AGENT_META[pickerValue.agentCli].label}）</span>
            <PermissionPicker
              agentCli={pickerValue.agentCli}
              value={normalizePermissionModeForAgent(pickerValue.agentCli, permissionMode)}
              onChange={setPermissionMode}
              align="down"
              fullWidth
            />
          </div>

          <label className="field">
            所属分组（可选）
            <input
              type="text"
              value={groupName}
              onChange={(e) => setGroupName(e.target.value)}
              placeholder="例如：后端接口 / Bug 排查（留空为未分组）"
            />
          </label>

          {existingGroups.length > 0 && (
            <div className="prompt-suggestions" style={{ marginTop: 6 }}>
              {existingGroups.map((g) => (
                <button
                  key={g}
                  type="button"
                  className={`prompt-chip ${groupName === g ? 'active' : ''}`}
                  onClick={() => setGroupName(g)}
                >
                  <Icon name="Folder" size={11} />
                  <span>{g}</span>
                </button>
              ))}
              {groupName && (
                <button
                  type="button"
                  className="prompt-chip is-clear"
                  onClick={() => setGroupName('')}
                >
                  <Icon name="X" size={11} />
                  <span>清空</span>
                </button>
              )}
            </div>
          )}

          <div {...attachments.handlers}>
          <label className="field">
            首条指令（可选，留空将创建空白会话）
            <textarea
              rows={4}
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              placeholder={`描述你想让 ${AGENT_META[pickerValue.agentCli].label} 完成的开发任务、验收边界或待排查问题…`}
              autoFocus
            />
          </label>

          {attachments.preview}{attachments.picker}
          </div>
          <p className="small" style={{ marginTop: 10 }}>
            会话标题由首句纯代码截断生成（0 Token），系统前缀保持不可变以最大化 Prompt Cache 命中率。
          </p>

          <div className="actions">
            <button type="button" className="btn" onClick={onClose}>
              取消
            </button>
            <button type="submit" className="btn primary" disabled={submitting || !projectId}>
              <Icon name="Plus" size={15} />
              {submitting ? '创建中…' : prompt.trim() ? '新建并发送' : '新建空会话'}
            </button>
          </div>
        </form>
      </section>
    </div>
  );
}

function BudgetModal({
  currentBudget,
  onClose,
  onSave,
  showToast,
}: {
  currentBudget: number;
  onClose: () => void;
  onSave: (val: number) => Promise<void>;
  showToast: (m: string) => void;
}) {
  const [val, setVal] = useState(String(currentBudget));
  const [saving, setSaving] = useState(false);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const num = Number.parseFloat(val);
    if (!Number.isFinite(num) || num <= 0) {
      showToast('请输入大于 0 的有效每日预算金额（USD）');
      return;
    }
    setSaving(true);
    try {
      await onSave(num);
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
      <section className="modal" role="dialog" aria-modal="true" aria-label="设置每日预算上限">
        <div className="row spread modalhead">
          <h2>设置每日预算上限</h2>
          <button type="button" className="icon" aria-label="关闭" onClick={onClose}>
            <Icon name="X" size={17} />
          </button>
        </div>
        <form onSubmit={(e) => void handleSubmit(e)}>
          <label className="field">
            每日全局上限（USD）
            <input
              type="number"
              min="1"
              step="0.5"
              value={val}
              onChange={(e) => setVal(e.target.value)}
              autoFocus
            />
          </label>
          <p className="small" style={{ marginTop: 10 }}>
            累计达到上限后，无人值守引擎将拒绝派发新任务，保护账号与费用不超支。
          </p>
          <div className="actions">
            <button type="button" className="btn" onClick={onClose}>
              取消
            </button>
            <button type="submit" className="btn primary" disabled={saving}>
              {saving ? '保存中…' : '保存上限'}
            </button>
          </div>
        </form>
      </section>
    </div>
  );
}

function PromptDialogModal({
  dialog,
  onClose,
}: {
  dialog: NonNullable<ReturnType<typeof useRelay>['promptDialog']>;
  onClose: () => void;
}) {
  const mode = dialog.mode ?? 'prompt';
  const [value, setValue] = useState(dialog.defaultValue ?? '');
  const [checked, setChecked] = useState(Boolean(dialog.checkboxDefault));
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    setValue(dialog.defaultValue ?? '');
    setChecked(Boolean(dialog.checkboxDefault));
  }, [dialog]);

  useEffect(() => {
    const onKeyDown = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape' && !submitting) {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [onClose, submitting]);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    setSubmitting(true);
    try {
      await dialog.onConfirm(value, checked);
      onClose();
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="overlay prompt-overlay"
      onClick={(e) => {
        if (e.target === e.currentTarget && !submitting) onClose();
      }}
    >
      <section className="modal prompt-modal" role="dialog" aria-modal="true" aria-label={dialog.title}>
        <div className="row spread modalhead" style={{ marginBottom: 12 }}>
          <h2 className="row" style={{ gap: 8 }}>
            {dialog.danger && <Icon name="CircleAlert" size={18} className="red" />}
            <span>{dialog.title}</span>
          </h2>
          <button
            type="button"
            className="icon"
            aria-label="关闭"
            disabled={submitting}
            onClick={onClose}
          >
            <Icon name="X" size={17} />
          </button>
        </div>

        <form onSubmit={(e) => void handleSubmit(e)}>
          {dialog.description && (
            <p className="small" style={{ color: '#64625a', lineHeight: 1.65, marginBottom: 12 }}>
              {dialog.description}
            </p>
          )}

          {mode === 'prompt' && (
            <>
              <input
                type="text"
                value={value}
                onChange={(e) => setValue(e.target.value)}
                placeholder={dialog.placeholder || '请输入内容…'}
                autoFocus
              />

              {dialog.suggestions && dialog.suggestions.length > 0 && (
                <div className="prompt-suggestions">
                  {dialog.suggestions.map((s) => (
                    <button
                      key={s}
                      type="button"
                      className={`prompt-chip ${value === s ? 'active' : ''}`}
                      onClick={() => setValue(s)}
                    >
                      <Icon name="Folder" size={11} />
                      <span>{s}</span>
                    </button>
                  ))}
                  {value && (
                    <button
                      type="button"
                      className="prompt-chip is-clear"
                      onClick={() => setValue('')}
                    >
                      <Icon name="X" size={11} />
                      <span>清空</span>
                    </button>
                  )}
                </div>
              )}
            </>
          )}

          {dialog.checkboxLabel && (
            <label className="prompt-checkbox">
              <input
                type="checkbox"
                checked={checked}
                onChange={(e) => setChecked(e.target.checked)}
              />
              <span>{dialog.checkboxLabel}</span>
            </label>
          )}

          <div className="actions">
            <button type="button" className="btn" disabled={submitting} onClick={onClose}>
              取消
            </button>
            <button
              type="submit"
              className={`btn ${dialog.danger ? 'danger-solid' : 'primary'}`}
              disabled={submitting}
              autoFocus={mode === 'confirm'}
            >
              {submitting ? '处理中…' : dialog.confirmLabel || (dialog.danger ? '确认' : '确定')}
            </button>
          </div>
        </form>
      </section>
    </div>
  );
}
