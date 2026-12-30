import { useAttachments } from '../components/Attachments';
import { createTask, startTask, listTasks } from '../api/wave23Api';
import type { FlowMode, Task } from '@relay/shared';
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import {
  normalizePermissionModeForAgent,
  type AgentCli,
  type PermissionMode,
} from '@relay/shared';
import { Icon } from '../components/Icon';
import { ChatFeed } from '../components/ChatFeed';
import { TerminalDrawer } from '../components/TerminalDrawer';
import { StatusBar } from '../components/StatusBar';
import { Inspector, ProjectInspector } from '../components/Inspector';
import { FlowPanel } from '../components/FlowPanel';
import {
  AGENT_META,
  AgentBadge,
  ModelEffortPicker,
  getDefaultModelForAgent,
  normalizeEffort,
  type ModelEffortValue,
} from '../components/ModelEffortPicker';
import { PermissionPicker, getPermissionLabel } from '../components/PermissionPicker';
import { useRelay } from '../store/RelayContext';

function isSameModelConfig(a: ModelEffortValue, b: ModelEffortValue): boolean {
  return (
    a.agentCli === b.agentCli &&
    a.model === b.model &&
    normalizeEffort(a.effort) === normalizeEffort(b.effort) &&
    a.fastMode === b.fastMode
  );
}

export function WorkbenchPage() {
  const {
    activeProject, projects, selectProject, selectSession, setActivePage, lastTaskSse,
    activeSession,
    remoteHosts,
    eventsBySession,
    needsYou,
    artifactsBySession,
    diffBySession,
    inspectorHidden,
    createSession,
    updateSession,
    sendMessage,
    abortSession,
    composerDraftSeed,
    setNewSessionModalOpen,
    setProjectModalOpen,
    loading,
    loadError,
    refreshAll,
    toggleMockMode,
    useMock,
    showToast,
  } = useRelay();

  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const draftKey = activeSession?.id ?? 'project:' + activeProject?.id;
  const draft = drafts[draftKey] ?? '';
  function setDraft(value: string | ((prev: string) => string)) {
    setDrafts(prev => ({ ...prev, [draftKey]: typeof value === 'function' ? value(prev[draftKey] ?? '') : value }));
  }
  const [sending, setSending] = useState(false);
  const [switchingSession, setSwitchingSession] = useState(false);
  const busy = sending || switchingSession;
  const attachments = useAttachments(draftKey, busy, setDraft);
  const [template, setTemplate] = useState<'' | 'train' | 'direct_pr' | 'plain'>('');
  const [linked, setLinked] = useState<Task>();
  useEffect(() => { setTemplate(''); }, [draftKey]);
  useEffect(() => {
    let stale = false;
    setLinked(prev => prev?.id === activeSession?.task_id ? prev : undefined);
    if (activeSession?.task_id) {
      listTasks(activeSession.project_id, useMock).then(items => {
        if (!stale) setLinked(items.find(t => t.id === activeSession.task_id));
      }).catch(() => { if (!stale) showToast('无法读取关联需求'); });
    }
    return () => { stale = true; };
  }, [activeSession?.task_id, lastTaskSse, useMock]);

  const hostId = activeSession ? activeSession.remote_host_id : activeProject?.remote_host_id;
  const target = activeSession && activeProject?.remote_host_id !== hostId
    ? projects.find(p => p.remote_host_id === hostId && p.cwd === activeSession.cwd)
    : activeProject;
  function clearSent() {
    attachments.clear();
    setDraft(current => current === draft ? '' : current);
    setTemplate('');
  }
  async function submitTask(saveOnly: boolean) {
    if (busy || (!draft.trim() && !attachments.hasFiles)) return;
    if (!target) return showToast('请先把当前执行器和仓库路径绑定为项目，再创建需求');
    const config = pendingSwitch ?? sessionConfig ?? quickPicker;
    setSending(true);
    let saved = false;
    try {
      const description = await attachments.prepare(draft.trim(), hostId);
      const task = await createTask({
        project_id: target.id, title: description.split('\n')[0].slice(0, 72),
        description, status: 'backlog', runner_mode: 'native',
        context: {
          template: template === 'train' || template === 'direct_pr' ? template : undefined, agent: config.agentCli,
          sourceSessionId: target.id === activeSession?.project_id ? activeSession.id : undefined,
          cwd: target.id === activeSession?.project_id ? activeSession.cwd : target.cwd,
          remoteHostId: hostId ?? null, model: config.model, effort: config.effort,
          permission: normalizePermissionModeForAgent(config.agentCli,
            activeSession ? pendingPermission ?? activeSession.permission_mode ?? 'ask' : quickPerm),
          fast: config.fastMode,
        },
      }, useMock);
      saved = true;
      clearSent();
      if (target.id !== activeProject?.id) selectProject(target.id);
      if (saveOnly) {
        setActivePage('pool');
        showToast('已存入需求池，尚未启动');
        return;
      }
      const result = await startTask(task.id, {}, useMock);
      await refreshAll();
      if (result.sessionId) selectSession(result.sessionId);
      else setActivePage('pool');
    } catch (err) {
      if (saved) setActivePage('pool');
      showToast((saved ? '需求已保存，请从需求池继续。' : '') + String(err));
    } finally { setSending(false); }
  }
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const lastSeedNonceRef = useRef<number | null>(null);

  useEffect(() => {
    if (!composerDraftSeed || composerDraftSeed.nonce === lastSeedNonceRef.current) return;
    lastSeedNonceRef.current = composerDraftSeed.nonce;
    if (composerDraftSeed.mode === 'replace') {
      setDraft(composerDraftSeed.text);
    } else {
      setDraft((prev) => {
        if (!prev) return composerDraftSeed.text;
        const needsSpace = !prev.endsWith(' ') && !prev.endsWith('\n');
        return `${prev}${needsSpace ? ' ' : ''}${composerDraftSeed.text}`;
      });
    }
    window.requestAnimationFrame(() => {
      textareaRef.current?.focus();
    });
  }, [composerDraftSeed]);

  const projectDefaultAgent: AgentCli = useMemo(() => {
    if (!activeProject?.remote_host_id) return 'claude';
    const host = remoteHosts.find((h) => h.id === activeProject.remote_host_id);
    return host?.default_agent ?? 'claude';
  }, [activeProject, remoteHosts]);

  const [quickPicker, setQuickPicker] = useState<ModelEffortValue>(() => ({
    agentCli: projectDefaultAgent,
    model: getDefaultModelForAgent(projectDefaultAgent),
    effort: 'default',
    fastMode: false,
  }));

  const [quickPerm, setQuickPerm] = useState<PermissionMode>('ask');

  useEffect(() => {
    setQuickPicker((prev) =>
      prev.agentCli === projectDefaultAgent
        ? prev
        : {
            ...prev,
            agentCli: projectDefaultAgent,
            model: getDefaultModelForAgent(projectDefaultAgent),
          },
    );
    setQuickPerm((prev) => normalizePermissionModeForAgent(projectDefaultAgent, prev));
  }, [projectDefaultAgent]);

  const handleQuickPickerChange = (next: ModelEffortValue) => {
    setQuickPicker(next);
    if (next.agentCli !== quickPicker.agentCli) {
      setQuickPerm((prev) => normalizePermissionModeForAgent(next.agentCli, prev));
    }
  };

  const sessionConfig: ModelEffortValue | null = useMemo(() => {
    if (!activeSession) return null;
    const agentCli: AgentCli = activeSession.agent_cli ?? 'claude';
    return {
      agentCli,
      model: activeSession.model?.trim() || getDefaultModelForAgent(agentCli),
      effort: normalizeEffort(activeSession.effort),
      fastMode: Boolean(activeSession.fast_mode),
    };
  }, [activeSession]);

  const [pendingSwitch, setPendingSwitch] = useState<ModelEffortValue | null>(null);
  const [pendingPermission, setPendingPermission] = useState<PermissionMode | null>(null);

  useEffect(() => {
    setPendingSwitch(null);
    setPendingPermission(null);
  }, [activeSession?.id]);

  const agentNow = (pendingSwitch ?? sessionConfig ?? quickPicker).agentCli;
  const atProjectRoot = !!target && (!activeSession || (activeSession.project_id === target.id && activeSession.cwd === target.cwd));
  /** The chat itself can split requirements and board them, no extra session. */
  const inChat = agentNow === 'claude' && atProjectRoot;
  const autoFlow = inChat && target?.workflow_template === 'train';
  const flow: FlowMode | undefined = !inChat ? undefined
    : template === 'train' ? 'train' : template === '' && autoFlow ? 'auto' : undefined;
  /** These choices still need their own worktree session. */
  const separateTask = template === 'direct_pr' || (template === 'train' && !inChat);
  const actions = <>
    {attachments.picker}
    <select className="template-select" aria-label="本次任务模板" disabled={busy} value={template}
      onChange={e => setTemplate(e.target.value as typeof template)}>
      <option value="">{autoFlow ? '自动' : '普通对话'}</option>
      <option value="train">发布班车</option>
      <option value="direct_pr">独立 PR</option>
      {autoFlow && <option value="plain">只对话</option>}
    </select>
    <button className="btn tiny" disabled={busy || (!draft.trim() && !attachments.hasFiles)}
      title="只保存当前输入，稍后从需求池启动" onClick={() => void submitTask(true)}>存为需求</button>
    <span className="push" />
  </>;
  const preview = <>
    {attachments.preview}
    {separateTask && <div className="small flow-hint">将用本次输入在「{target?.name ?? '未绑定项目'}」新建需求和独立开发对话，完成后回需求池验收。</div>}
    {flow === 'train' && <div className="small flow-hint">Claude 会在当前对话里拆出每项需求、分 lane 实现并验证，全部通过后自动上车。</div>}
  </>;

  if (loading && !activeSession) {
    return (
      <section className="page">
        <div className="pageinner">
          <div className="box empty-state">
            <Icon name="LoaderCircle" size={24} className="blue spin" />
            <h3 style={{ marginTop: 12 }}>正在连接 Relay 本地工作台…</h3>
            <p className="small">读取项目、历史对话与 SSE 实时通道</p>
          </div>
        </div>
      </section>
    );
  }

  if (loadError && !activeSession) {
    return (
      <section className="page">
        <div className="pageinner">
          <div className="box empty-state">
            <h3>无法连接本地守护进程 (/api)</h3>
            <p className="small" style={{ marginBottom: 16 }}>
              {loadError}
            </p>
            <div className="row" style={{ justifyContent: 'center' }}>
              <button type="button" className="btn primary" onClick={() => void refreshAll()}>
                <Icon name="RotateCcw" size={14} />
                重新连接
              </button>
              {!useMock && (
                <button type="button" className="btn tint" onClick={() => toggleMockMode(true)}>
                  <Icon name="WandSparkles" size={14} />
                  切换本地 Mock 演示
                </button>
              )}
            </div>
          </div>
        </div>
      </section>
    );
  }

  if (!activeSession) {
    const handleQuickStart = async () => {
      if (!activeProject || sending) return;
      if (separateTask) return submitTask(false);
      if (!draft.trim() && !attachments.hasFiles) return;
      setSending(true);
      try {
        const text = await attachments.prepare(draft.trim(), hostId);
        const created = await createSession({
          project_id: activeProject.id,
          remote_host_id: activeProject.remote_host_id ?? null,
          runner_mode: 'native',
          agent_cli: quickPicker.agentCli,
          model: quickPicker.model || null,
          effort: quickPicker.effort,
          fast_mode: quickPicker.fastMode,
          permission_mode: normalizePermissionModeForAgent(quickPicker.agentCli, quickPerm),
          prompt: text,
          flow,
        });
        if (created) {
          clearSent();
        }
      } catch (err) { showToast(String(err)); } finally {
        setSending(false);
      }
    };

    const handleQuickKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
        e.preventDefault();
        void handleQuickStart();
      }
    };

    if (!activeProject) {
      return (
        <section className="page">
          <div className="pageinner">
            <div className="box empty-state">
              <h3>欢迎使用 Relay 自主研发工作台</h3>
              <p className="small" style={{ marginBottom: 18 }}>
                请先绑定一个本地或远端 SSH Git 仓库目录，或切换本地 Mock 演示模式体验完整工作台。
              </p>
              <div className="row" style={{ justifyContent: 'center' }}>
                <button
                  type="button"
                  className="btn primary"
                  onClick={() => setProjectModalOpen(true)}
                >
                  <Icon name="Box" size={15} />
                  添加项目仓库
                </button>
                {!useMock && (
                  <button type="button" className="btn" onClick={() => toggleMockMode(true)}>
                    体验 Mock 模式
                  </button>
                )}
              </div>
            </div>
          </div>
        </section>
      );
    }

    return (
      <div className={`work ${inspectorHidden ? 'noright' : ''}`}>
      <section className="page empty-workbench-page">
        <div className="empty-workbench">
          <div className="empty-workbench-head">
            <h3>「{activeProject.name}」准备就绪</h3>
            <p className="small">
              在下方选好智能体、模型、推理力度与权限等级，直接发消息即可一键创建新对话。
            </p>
          </div>

          <div className="composer quick-composer" {...attachments.handlers}>
            {preview}
            <textarea
              ref={textareaRef}
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={handleQuickKeyDown}
              placeholder={`给 ${AGENT_META[quickPicker.agentCli].label} 下达首条开发指令…（Enter 一键新建并发送，Shift+Enter 换行）`}
              aria-label="输入首条指令创建新对话"
              autoFocus
            />
            <div className="row bottom">
              {actions}
              <ModelEffortPicker
                value={quickPicker}
                onChange={handleQuickPickerChange}
                align="up"
                compact
              />
              <PermissionPicker
                agentCli={quickPicker.agentCli}
                value={normalizePermissionModeForAgent(quickPicker.agentCli, quickPerm)}
                onChange={setQuickPerm}
                align="up"
                compact
              />

              <button
                type="button"
                className="btn tiny"
                onClick={() => setNewSessionModalOpen(true)}
              >
                <Icon name="SlidersHorizontal" size={12} />
                高级配置
              </button>
              <button
                type="button"
                className="icon send"
                aria-label="创建并发送"
                title="创建并发送 (Enter)"
                disabled={(!draft.trim() && !attachments.hasFiles) || busy}
                onClick={() => void handleQuickStart()}
              >
                <Icon name="ArrowUp" size={17} />
              </button>
            </div>
          </div>

          {!useMock && (
            <div className="row" style={{ justifyContent: 'center', marginTop: 14 }}>
              <button type="button" className="btn tiny" onClick={() => toggleMockMode(true)}>
                <Icon name="WandSparkles" size={13} />
                体验 Mock 演示模式
              </button>
            </div>
          )}
        </div>
      </section>
      <ProjectInspector />
      </div>
    );
  }

  const events = eventsBySession[activeSession.id] ?? [];
  const artifacts = artifactsBySession[activeSession.id] ?? [];
  const diff = diffBySession[activeSession.id];
  const sessionPendingNeedsYou = needsYou.filter(
    (n) => n.session_id === activeSession.id && n.status === 'pending',
  );
  const isRunning = activeSession.status === 'running';
  // A chat started inside the task's worktree has nowhere to run once it is boarded.
  const worktreeGone = linked?.status === 'boarded' && activeSession.cwd.includes('/.relay/worktrees/');

  const handleSend = async () => {
    if (busy) return;
    if (separateTask) return submitTask(false);
    if (pendingSwitch) return handleStartWithNewModel();
    if (!draft.trim() && !attachments.hasFiles) return;
    setSending(true);
    try {
      const text = await attachments.prepare(draft.trim(), hostId);
      if (await sendMessage(activeSession.id, text, flow)) clearSent();
    } catch (err) { showToast(String(err));
    } finally {
      setSending(false);
    }
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void handleSend();
    }
  };

  const effectivePicker: ModelEffortValue = pendingSwitch ?? sessionConfig!;
  const sessionPermissionMode: PermissionMode = normalizePermissionModeForAgent(
    effectivePicker.agentCli,
    pendingPermission ?? activeSession.permission_mode ?? 'ask',
  );

  const handleSessionPickerChange = (next: ModelEffortValue) => {
    if (sessionConfig && isSameModelConfig(next, sessionConfig)) {
      setPendingSwitch(null);
      setPendingPermission(null);
    } else {
      setPendingSwitch(next);
      setPendingPermission((prev) =>
        normalizePermissionModeForAgent(
          next.agentCli,
          prev ?? activeSession.permission_mode ?? 'ask',
        ),
      );
    }
  };

  const handlePermissionChange = async (next: PermissionMode) => {
    const normalized = normalizePermissionModeForAgent(effectivePicker.agentCli, next);
    if (pendingSwitch) {
      setPendingPermission(normalized);
      return;
    }
    setPendingPermission(normalized);
    try {
      const updated = await updateSession(activeSession.id, { permission_mode: normalized });
      if (updated) {
        const permLabel = getPermissionLabel(effectivePicker.agentCli, normalized);
        showToast(
          activeSession.runner_mode === 'native'
            ? `已切换权限为「${permLabel}」；新权限将在下一回合/重启终端后生效`
            : `已切换权限为「${permLabel}」，将于下一回合生效`,
        );
      }
    } finally {
      setPendingPermission(null);
    }
  };

  const handleStartWithNewModel = async () => {
    if (!pendingSwitch || switchingSession) return;
    setSwitchingSession(true);
    try {
      const initialPrompt = await attachments.prepare(draft.trim(), hostId) || undefined;
      const created = await createSession({
        project_id: activeSession.project_id,
        remote_host_id: activeSession.remote_host_id ?? null,
        runner_mode: pendingSwitch.agentCli !== 'claude' ? 'native' : activeSession.runner_mode,
        agent_cli: pendingSwitch.agentCli,
        model: pendingSwitch.model || null,
        effort: pendingSwitch.effort,
        fast_mode: pendingSwitch.fastMode,
        permission_mode: sessionPermissionMode,
        group_name: activeSession.group_name ?? null,
        cwd: activeSession.cwd,
        prompt: initialPrompt,
        flow,
      });
      if (created) {
        if (initialPrompt) clearSent();
        setPendingSwitch(null);
        setPendingPermission(null);
      }
    } catch (err) { showToast(String(err)); } finally {
      setSwitchingSession(false);
    }
  };

  return (
    <div className={`work ${inspectorHidden ? 'noright' : ''}`}>
      <section className="chat">
        {linked?.context?.items ? <div className="flow-dock"><FlowPanel task={linked} session={activeSession} /></div>
          : linked && <div className="task-link row">
          <button className="btn tiny" onClick={() => setActivePage('pool')}>需求池</button>
          <strong className="cut">{linked.title}</strong>
          <button className="btn tiny push" onClick={() => setActivePage('pool')}>
            {linked.status === 'boarded' ? '已上车 · 查看班车' : linked.train_id ? '验收与上车 →' : '查看任务 →'}
          </button>
        </div>}
        <ChatFeed
          session={activeSession}
          events={events}
          pendingNeedsYou={sessionPendingNeedsYou}
        />

        {!worktreeGone && <TerminalDrawer session={activeSession} />}

        <div className="composearea">
          {worktreeGone ? (
            <div className="composer row">
              <span>已上车，开发工作树已清理。</span>
              <button className="btn tiny push" onClick={() => setNewSessionModalOpen(true)}>新建对话</button>
            </div>
          ) : activeSession.archived ? (
            <div className="composer row">
              <Icon name="Archive" size={16} />
              <span>对话已归档</span>
              <button className="btn tiny primary push" onClick={() => void updateSession(activeSession.id, { archived: false })}>
                取消归档并继续
              </button>
            </div>
          ) : (
          <div className="composer" {...attachments.handlers}>
            {preview}
            {pendingSwitch && (
              <div className="model-switch-banner row wrap">
                <span className="small">已切换目标配置：</span>
                <AgentBadge
                  agentCli={pendingSwitch.agentCli}
                  model={pendingSwitch.model}
                  effort={pendingSwitch.effort}
                  fastMode={pendingSwitch.fastMode}
                  compact
                />
                <span className="push" />
                <button
                  type="button"
                  className="btn primary tiny"
                  disabled={switchingSession}
                  onClick={() => void handleSend()}
                >
                  <Icon name="Plus" size={12} />
                  {switchingSession
                    ? '创建中…'
                    : draft.trim()
                      ? '以新模型新建并发送'
                      : '以新模型新建对话'}
                </button>
                <button
                  type="button"
                  className="icon"
                  style={{ width: 24, height: 24 }}
                  aria-label="取消模型切换"
                  title="还原为当前会话模型"
                  onClick={() => {
                    setPendingSwitch(null);
                    setPendingPermission(null);
                  }}
                >
                  <Icon name="X" size={13} />
                </button>
              </div>
            )}

            <textarea
              ref={textareaRef}
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={handleKeyDown}
              placeholder={
                pendingSwitch
                  ? `将以 ${AGENT_META[pendingSwitch.agentCli].label} (${pendingSwitch.model}) 新建对话并发送…（Enter 创建并发送，Shift+Enter 换行）`
                  : isRunning
                    ? '补充要求，或按右侧中断按钮停止当前回合…（Enter 发送，Shift+Enter 换行）'
                    : `给 ${AGENT_META[sessionConfig!.agentCli].label} 发消息继续开发…（Enter 发送，Shift+Enter 换行）`
              }
              aria-label={pendingSwitch ? '以新模型新建对话并发送' : '发送消息'}
            />
            <div className="row bottom">
              {actions}
              <ModelEffortPicker
                value={effectivePicker}
                onChange={handleSessionPickerChange}
                align="up"
                compact
              />
              <PermissionPicker
                agentCli={effectivePicker.agentCli}
                value={sessionPermissionMode}
                onChange={(mode) => void handlePermissionChange(mode)}
                align="up"
                compact
              />

              {isRunning && !attachments.hasFiles && !draft.trim() && !pendingSwitch ? (
                <button
                  type="button"
                  className="btn tiny stop"
                  style={{ color: 'white', padding: '5px 10px' }}
                  title="中断当前回合 (POST /api/sessions/:id/abort)"
                  onClick={() => void abortSession(activeSession.id)}
                >
                  <Icon name="Square" size={12} fill="currentColor" />
                  中断
                </button>
              ) : (
                <>
                  {isRunning && (
                    <button
                      type="button"
                      className="btn tiny danger"
                      title="中断当前回合"
                      onClick={() => void abortSession(activeSession.id)}
                    >
                      <Icon name="Square" size={11} fill="currentColor" />
                      中断
                    </button>
                  )}
                  <button
                    type="button"
                    className="icon send"
                    aria-label={pendingSwitch ? '以新模型新建并发送' : '发送消息'}
                    title={pendingSwitch ? '以新模型新建对话并发送 (Enter)' : '发送消息 (Enter)'}
                    disabled={pendingSwitch && !separateTask ? busy : (!draft.trim() && !attachments.hasFiles) || busy}
                    onClick={() => void (handleSend())}
                  >
                    <Icon name="ArrowUp" size={17} />
                  </button>
                </>
              )}
            </div>
          </div>

          )}
          <StatusBar session={activeSession} branch={diff?.branch} />
        </div>
      </section>

      <Inspector
        session={activeSession}
        diff={diff}
        artifacts={artifacts}
        events={events}
        worktree={linked?.worktree_path}
      />
    </div>
  );
}
