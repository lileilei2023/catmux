import { useAttachments } from '../components/Attachments';
import { useCommandMenu } from '../components/CommandMenu';
import { offeredPipelines, pipelineInUse } from '../utils/pipeline-in-use';
import { InUsePipeline } from '../components/InUsePipeline';
import { createItem, listPipelines, listTasks, startPoolDraft } from '../api/flowApi';
import { errorText } from '../api/request';
import type { FlowMode, Task } from '@relay/shared';
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import {
  normalizePermissionModeForAgent,
  BUILTIN_PIPELINES,
  FLOW_AGENTS,
  canPlan,
  commandAction,
  pipelineIdForTemplate,
  type AgentCli,
  type CommandAction,
  type PermissionMode,
  type Session,
  type UpdateSessionRequest,
} from '@relay/shared';
import { Icon } from '../components/Icon';
import { ChatFeed } from '../components/ChatFeed';
import { ChatTabs } from '../components/ChatTabs';
import { TerminalDrawer } from '../components/TerminalDrawer';
import { MessageModePicker } from '../components/MessageModePicker';
import { DeviceChip } from '../components/DeviceChip';
import { Splitter } from '../components/Splitter';
import { StatusBar } from '../components/StatusBar';
import { Inspector, ProjectInspector } from '../components/Inspector';
import { FlowDock } from '../components/FlowDock';
import {
  AGENT_META,
  AgentBadge,
  ModelEffortPicker,
  getDefaultModelForAgent,
  getEffortLabel,
  getModelDisplayLabel,
  modelUnavailable,
  modelsOn,
  normalizeEffort,
  onDevice,
  type ModelEffortValue,
} from '../components/ModelEffortPicker';
import { PermissionPicker, getPermissionLabel } from '../components/PermissionPicker';
import { useRelay } from '../store/RelayContext';
import { flowOf, loadMessageMode, messageModes, saveMessageMode, type MessageMode } from '../utils/messageMode';
import { useDeviceModels } from '../store/useDeviceModels';
import { useChatDefaults } from '../store/useChatDefaults';

type ModelPatch = Pick<UpdateSessionRequest, 'model' | 'effort' | 'fast_mode'>;

/** Only what differs, so that a chat on its CLI's own default model stays there when its effort changes. */
function modelPatch(from: ModelEffortValue, to: ModelEffortValue): ModelPatch {
  return {
    ...(to.model !== from.model ? { model: to.model || null } : {}),
    ...(normalizeEffort(to.effort) !== normalizeEffort(from.effort) ? { effort: to.effort } : {}),
    ...(to.fastMode !== from.fastMode ? { fast_mode: to.fastMode } : {}),
  };
}

/** Kept over a visit to another page. */
let keptDrafts: Record<string, string> = {};

export function WorkbenchPage() {
  const {
    activeProject, projects, flowVersion, pipelinesVersion, reloadHome,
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
    poolDraft,
    dismissPoolDraft,
    retainPoolDraftGroups,
    selectSession,
    startChat,
    setTerminalOpen,
    suggestions,
    setNewSessionModalOpen,
    setProjectModalOpen,
    loading,
    loadError,
    refreshAll,
    showToast,
  } = useRelay();

  const [drafts, setDrafts] = useState(keptDrafts);
  keptDrafts = drafts;
  const [poolGroup, setPoolGroup] = useState<{ key: string; index: number }>();
  const [poolFailure, setPoolFailure] = useState<{ key: string; message: string }>();
  const currentPoolGroup = poolDraft?.groups.find(group => poolGroup?.key === poolDraft.key && group.key === poolGroup.index)
    ?? poolDraft?.groups[0];
  const poolKey = (index: number) => `${poolDraft?.key}:${index}`;
  const draftKey = currentPoolGroup ? poolKey(currentPoolGroup.key) : activeSession?.id ?? 'project:' + activeProject?.id;
  const initialDraft = currentPoolGroup?.text ?? '';
  const draft = drafts[draftKey] ?? initialDraft;
  function setDraft(value: string | ((prev: string) => string)) {
    setDrafts(prev => ({ ...prev, [draftKey]: typeof value === 'function' ? value(prev[draftKey] ?? initialDraft) : value }));
  }
  const [sending, setSending] = useState(false);
  const [switchingSession, setSwitchingSession] = useState(false);
  const busy = sending || switchingSession;
  const attachments = useAttachments(draftKey, busy, setDraft);
  /** Kept per chat, also over a reload. */
  const [modes, setModes] = useState<Record<string, MessageMode>>({});
  const mode = modes[draftKey] ?? loadMessageMode(draftKey);
  function setMode(chat: string, value: MessageMode) {
    saveMessageMode(chat, value);
    setModes(prev => ({ ...prev, [chat]: value }));
  }
  /** What was picked before the chat existed goes with it. */
  function startedWith(chat: Session) {
    setMode(chat.id, mode);
    if (!activeSession) setMode(draftKey, '');
  }
  const [linked, setLinked] = useState<Task>();
  useEffect(() => {
    let stale = false;
    setLinked(prev => prev?.id === activeSession?.task_id ? prev : undefined);
    if (activeSession?.task_id) {
      listTasks(activeSession.project_id).then(items => {
        if (!stale) setLinked(items.find(t => t.id === activeSession.task_id));
      }).catch(() => {});
    }
    return () => { stale = true; };
  }, [activeSession?.task_id, flowVersion]);

  const hostId = activeSession ? activeSession.remote_host_id : activeProject?.remote_host_id;
  const target = activeSession && activeProject?.remote_host_id !== hostId
    ? projects.find(p => p.remote_host_id === hostId && p.cwd === activeSession.cwd)
    : activeProject;
  function clearSent() {
    attachments.clear();
    setDraft(current => current === draft ? '' : current);
  }
  /** The first line is the title, the others say when it is done. */
  async function saveAsItem() {
    if (busy || !target || (!draft.trim() && !attachments.hasFiles)) return;
    setSending(true);
    try {
      const [title, ...rest] = (await attachments.prepare(draft.trim(), hostId, true)).split('\n').map(line => line.trim()).filter(Boolean);
      const item = await createItem(target.id, title.slice(0, 200), rest, 'chat');
      clearSent();
      showToast(`已登记为 #${item.number}，在主页可以开始`);
      void reloadHome();
    } catch (err) { showToast(`没有登记上：${String(err)}`); } finally { setSending(false); }
  }
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  /** Suggestions that were typed over, by chat. The same one does not come back. */
  const [typedOver, setTypedOver] = useState<Record<string, string>>({});
  const offered = activeSession ? suggestions[activeSession.id] : undefined;
  useEffect(() => {
    if (activeSession && offered && draft) setTypedOver(prev => ({ ...prev, [activeSession.id]: offered }));
  }, [activeSession?.id, offered, draft]);
  // The next turn may end in the same suggestion, and then it is a new one.
  useEffect(() => {
    if (activeSession && !offered) setTypedOver(({ [activeSession.id]: _, ...rest }) => rest);
  }, [activeSession?.id, offered]);
  const suggestion = activeSession && offered && !draft && !busy && !attachments.hasFiles && activeSession.status === 'idle'
    && typedOver[activeSession.id] !== offered ? offered : null;
  function takeSuggestion() {
    if (!suggestion) return;
    setDraft(suggestion);
    textareaRef.current?.focus();
  }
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

  const { device, busy: readingModels } = useDeviceModels(hostId);
  const { model: quickChoice, setModel: saveQuickModel, permissionFor, setPermission: saveNewPermission } = useChatDefaults(projectDefaultAgent);

  const quickPicker = onDevice(quickChoice, device);
  const quickModelMissing = modelUnavailable(quickPicker, device);
  const quickModelError = quickModelMissing
    ? `这台设备上的 ${AGENT_META[quickPicker.agentCli].label} 没有模型 ${quickPicker.model}，请重新选择。`
    : null;

  const quickPerm = permissionFor(quickPicker.agentCli);

  const handleQuickPickerChange = (next: ModelEffortValue, explicitModel?: boolean) => {
    saveQuickModel(explicitModel ? next : { ...next, model: quickChoice.model });
  };

  const sessionConfig: ModelEffortValue | null = useMemo(() => {
    if (!activeSession) return null;
    const agentCli: AgentCli = activeSession.agent_cli ?? 'claude';
    return {
      agentCli,
      model: activeSession.model?.trim() || modelsOn(device, agentCli).current || getDefaultModelForAgent(agentCli),
      effort: normalizeEffort(activeSession.effort),
      fastMode: Boolean(activeSession.fast_mode),
    };
  }, [activeSession, device]);

  /** Another agent was picked, which needs a new chat. */
  const [pendingSwitch, setPendingSwitch] = useState<ModelEffortValue | null>(null);
  /** Choices for a chat that the server has not confirmed yet. */
  const [savingModel, setSavingModel] = useState<Record<string, ModelEffortValue>>({});
  const modelSaves = useRef(new Map<string, { next: ModelPatch | null; done: Promise<boolean> }>());
  const [pendingPermission, setPendingPermission] = useState<PermissionMode | null>(null);

  useEffect(() => {
    setPendingSwitch(null);
    setPendingPermission(null);
  }, [activeSession?.id]);

  const agentNow = (pendingSwitch ?? sessionConfig ?? quickPicker).agentCli;
  /** Sending is defined further down, separately for a new chat and an open one. */
  const sendRef = useRef<(text?: string) => void>(() => {});
  function act(action: CommandAction) {
    setDraft('');
    if (action === 'new') {
      if (activeSession) startChat(activeSession.project_id);
      return;
    }
    document.querySelector<HTMLButtonElement>(action === 'model' ? '.composer .mep-trigger' : '.composer .perm-trigger')?.click();
  }
  const commandMenu = useCommandMenu({
    where: activeSession && !pendingSwitch ? `session=${activeSession.id}` : target ? `project=${target.id}` : null,
    agent: agentNow, draft, off: Boolean(poolDraft) || busy,
    onPick: (command, run) => {
      if (command.action) return act(command.action);
      if (run) return sendRef.current(command.name);
      setDraft(`${command.name} `);
      textareaRef.current?.focus();
    },
  });
  /** A command whose answer only shows there. */
  function showsOnTerminal(text: string) {
    const name = text.trim().split(/\s/)[0];
    return commandMenu.commands.some(c => c.terminal && c.name === name);
  }
  const atProjectRoot = !!target && (!activeSession || (activeSession.project_id === target.id && activeSession.cwd === target.cwd));
  /** The chat itself can split requirements and board them, no extra session. */
  const inChat = canPlan(agentNow) && atProjectRoot;
  const drafting = Boolean(poolDraft);
  const [pipelines, setPipelines] = useState(BUILTIN_PIPELINES);
  const pipelineId = target ? target.pipeline_id ?? pipelineIdForTemplate(target.workflow_template) : null;
  useEffect(() => {
    if (target && pipelineId && (drafting || !pipelineId.startsWith('builtin:'))) listPipelines(target.id).then(setPipelines, () => {});
  }, [target?.id, pipelineId, pipelinesVersion, drafting]);
  /** For the draft at hand only. */
  const [draftPipeline, setDraftPipeline] = useState<{ key: string; id: string } | null>(null);
  const inUse = target ? pipelineInUse(pipelines, target) : undefined;
  const launchPipeline = pipelines.find(p => p.id === (draftPipeline && draftPipeline.key === poolDraft?.key ? draftPipeline.id : inUse?.id));
  /** Only work that ends in a pull request is split by itself. */
  const ships = Boolean(inUse && (inUse.plan.some(x => x.on) || inUse.lane.some(b => b.on && (b.kind === 'open_pr' || b.kind === 'merge' || (b.kind === 'discuss' && agentNow === 'claude')))));
  const autoFlow = inChat && ships;
  const flow: FlowMode | undefined = inChat ? flowOf(mode, autoFlow) : undefined;
  const modeOptions = messageModes(autoFlow);
  const actions = <>
    {!poolDraft && attachments.picker}
    {inChat && !poolDraft && <MessageModePicker value={mode} options={modeOptions} disabled={busy} onChange={value => setMode(draftKey, value)} />}
    {target && !poolDraft && <button type="button" className="btn tiny" disabled={busy || (!draft.trim() && !attachments.hasFiles)}
      title="先记下来，不开始做；之后在主页勾选开始" onClick={() => void saveAsItem()}>存为需求</button>}
    <span className="push" />
  </>;
  const preview = <>
    {attachments.preview}
    {inChat && mode && modeOptions.filter(o => o.mode === mode).map(o => <div key={mode} className="small flow-hint">{o.label}：{o.hint}。</div>)}
  </>;

  if (loading && !activeSession) {
    return (
      <section className="page">
        <div className="pageinner">
          <div className="box empty-state">
            <Icon name="LoaderCircle" size={24} className="blue spin" />
            <h3 style={{ marginTop: 12 }}>正在连接…</h3>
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
            <h3>连不上 Saidone</h3>
            <p className="small" style={{ marginBottom: 16 }}>
              {loadError}
            </p>
            <div className="row" style={{ justifyContent: 'center' }}>
              <button type="button" className="btn primary" onClick={() => void refreshAll()}>
                <Icon name="RotateCcw" size={14} />
                重新连接
              </button>
            </div>
          </div>
        </div>
      </section>
    );
  }

  if (!activeSession) {
    const handleQuickStart = async (said = draft) => {
      if (!activeProject || sending) return;
      if (quickModelError) { showToast(quickModelError); return; }
      if (readingModels && quickChoice.agentCli === 'codex' && quickChoice.model) return;
      if (!poolDraft && !said.trim() && !attachments.hasFiles) return;
      const action = poolDraft || attachments.hasFiles ? null : commandAction(said);
      if (action) return act(action);
      setSending(true);
      try {
        if (poolDraft) {
          if (!canPlan(quickPicker.agentCli)) {
            setPoolFailure({ key: poolDraft.key, message: '需求池任务需要 Claude、Codex 或 Antigravity 来回报结果，请换一个执行器。' });
            return;
          }
          setPoolFailure(undefined);
          const result = await startPoolDraft({
            groups: poolDraft.groups.map(group => ({
              ids: group.items.map(item => item.id),
              prompt: (drafts[poolKey(group.key)] ?? group.text).trim(),
            })),
            launch: {
              agent_cli: quickPicker.agentCli, model: quickPicker.model || null, effort: quickPicker.effort,
              fast_mode: quickPicker.fastMode, permission_mode: quickPerm, pipeline_id: launchPipeline?.id ?? null,
            },
          });
          if (result.failed.length) {
            retainPoolDraftGroups(activeProject.id, poolDraft.key, result.failed.flatMap(group => group.ids));
            setPoolFailure({ key: poolDraft.key, message: `部分没有开始：${result.failed.map(group => group.error).join('；')}` });
          } else {
            dismissPoolDraft(activeProject.id, poolDraft.key);
            showToast(`已开始 ${poolDraft.groups.flatMap(group => group.items).length} 项`);
            if (result.sessions[0]) selectSession(result.sessions[0].id);
          }
          void reloadHome();
          return;
        }
        const text = await attachments.prepare(said.trim(), hostId);
        const created = await createSession({
          project_id: activeProject.id,
          remote_host_id: activeProject.remote_host_id ?? null,
          runner_mode: 'native',
          agent_cli: quickPicker.agentCli,
          model: quickPicker.model || null,
          effort: quickPicker.effort,
          fast_mode: quickPicker.fastMode,
          require_selected_model: true,
          permission_mode: quickPerm,
          prompt: text,
          flow,
        });
        if (created) {
          startedWith(created);
          clearSent();
          if (showsOnTerminal(text)) setTerminalOpen(true, created.id);
        }
      } catch (err) {
        if (poolDraft) setPoolFailure({ key: poolDraft.key, message: `需求未能全部开始：${errorText(err)}` });
        else showToast(errorText(err));
      } finally {
        setSending(false);
      }
    };

    sendRef.current = text => void handleQuickStart(text);
    const handleQuickKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
      if (commandMenu.onKeyDown(e)) return;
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
              <h3>先添加一个项目</h3>
              <p className="small" style={{ marginBottom: 18 }}>
                选一个本机或远程机器上的代码仓库，就可以开始对话。
              </p>
              <div className="row" style={{ justifyContent: 'center' }}>
                <button
                  type="button"
                  className="btn primary"
                  onClick={() => setProjectModalOpen(true)}
                >
                  <Icon name="Box" size={15} />
                  添加项目
                </button>
              </div>
            </div>
          </div>
        </section>
      );
    }

    return (
      <div className={`work ${inspectorHidden ? 'noright' : ''}`}>
      {!inspectorHidden && <Splitter side="right" />}
      <section className="page empty-workbench-page">
        <div className="empty-workbench">
          <div className="empty-workbench-head">
            <h3>{activeProject.name}</h3>
            <p className="small">
              {poolDraft ? '这是需求池草稿。可以修改内容；选好模型和权限后，发送才会开始。' : '说说要改什么，发出去就开始。一次说好几条需求也可以。'}
            </p>
            {!poolDraft && <InUsePipeline project={activeProject} />}
          </div>

          <div className="composer quick-composer" {...(poolDraft ? {} : attachments.handlers)}>
            {commandMenu.menu}
            {!poolDraft && preview}
            {quickModelError && <div className="notice err" role="alert">{quickModelError}</div>}
            {poolDraft && <div className="row wrap">
              {poolDraft.groups.map((group, index) => <button type="button" className="btn tiny"
                key={group.key} aria-pressed={currentPoolGroup?.key === group.key} disabled={busy}
                onClick={() => { setPoolGroup({ key: poolDraft.key, index: group.key }); textareaRef.current?.focus(); }}>
                {poolDraft.groups.length > 1 ? `对话 ${index + 1} · ` : ''}{group.items.map(item => `#${item.number}`).join('、')}
              </button>)}
              <button className="textbtn push" type="button" disabled={busy} onClick={() => dismissPoolDraft(activeProject.id, poolDraft.key)}>
                取消需求池草稿
              </button>
            </div>}
            {poolDraft && pipelineId && <label className="row draft-pipeline small"><Icon name="Workflow" size={14} />流水线
              <select value={launchPipeline?.id ?? pipelineId} disabled={busy} onChange={e => setDraftPipeline({ key: poolDraft.key, id: e.target.value })}>
                {!launchPipeline && <option value={pipelineId}>项目默认</option>}
                {offeredPipelines(pipelines, inUse?.id).filter(p => p.lane.some(b => b.on && b.kind === 'develop')).map(p => <option key={p.id} value={p.id}>{p.name}{p.id === inUse?.id ? '（在用）' : ''}</option>)}
              </select>
              <span className="cut" title={launchPipeline?.description}>{launchPipeline?.description}</span></label>}
            {poolDraft && poolFailure?.key === poolDraft.key && <div className="notice err" role="alert">{poolFailure.message}</div>}
            <textarea
              ref={textareaRef}
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={handleQuickKeyDown}
              {...commandMenu.box}
              placeholder={`给 ${AGENT_META[quickPicker.agentCli].label} 发消息…（回车发送，Shift+回车换行）`}
              aria-label={poolDraft ? '编辑需求池草稿' : '输入首条指令创建新对话'}
              disabled={Boolean(poolDraft && busy)}
              autoFocus
            />
            <div className="row bottom">
              {actions}
              <ModelEffortPicker
                value={quickPicker}
                hostId={hostId}
                onChange={handleQuickPickerChange}
                agents={poolDraft ? FLOW_AGENTS : undefined}
                disabled={busy}
                align="up"
                compact
              />
              <PermissionPicker
                agentCli={quickPicker.agentCli}
                value={quickPerm}
                onChange={value => saveNewPermission(quickPicker.agentCli, value)}
                disabled={busy}
                align="up"
                compact
              />

              {!poolDraft && <button
                type="button"
                className="btn tiny"
                onClick={() => setNewSessionModalOpen(true)}
              >
                <Icon name="SlidersHorizontal" size={12} />
                高级配置
              </button>}
              <button
                type="button"
                className="icon send"
                aria-label={poolDraft ? '发送全部草稿组' : '创建并发送'}
                title={poolDraft ? '发送全部草稿组 (Enter)' : '创建并发送 (Enter)'}
                disabled={(!poolDraft && !draft.trim() && !attachments.hasFiles) || busy || quickModelMissing || (readingModels && quickChoice.agentCli === 'codex' && !!quickChoice.model)}
                onClick={() => void handleQuickStart()}
              >
                <Icon name="ArrowUp" size={17} />
              </button>
            </div>
          </div>
          <div className="row meta"><DeviceChip hostId={hostId} project={activeProject.name} cwd={activeProject.cwd} /></div>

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
  const worktreeGone = (linked?.status === 'boarded' || linked?.status === 'done') && activeSession.cwd.includes('/.relay/worktrees/');

  const handleSend = async (said = draft) => {
    if (busy) return;
    const action = attachments.hasFiles ? null : commandAction(said);
    if (action) return act(action);
    if (pendingSwitch) return handleStartWithNewModel(said);
    if (!said.trim() && !attachments.hasFiles) return;
    setSending(true);
    try {
      // The message is meant for the model on display; when that was refused, it stays in the box.
      const saved = await modelSaves.current.get(activeSession.id)?.done;
      if (saved === false) return;
      const text = await attachments.prepare(said.trim(), hostId);
      if (await sendMessage(activeSession.id, text, flow)) {
        clearSent();
        if (showsOnTerminal(text)) setTerminalOpen(true, activeSession.id);
      }
    } catch (err) { showToast(String(err));
    } finally {
      setSending(false);
    }
  };

  sendRef.current = text => void handleSend(text);
  const next = pendingSwitch ? null : suggestion;
  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (commandMenu.onKeyDown(e)) return;
    if (e.key === 'Tab' && next && !e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      takeSuggestion();
      return;
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void handleSend();
    }
  };

  const sessionPicker: ModelEffortValue = savingModel[activeSession.id] ?? sessionConfig!;
  const effectivePicker: ModelEffortValue = pendingSwitch ?? sessionPicker;
  const sessionPermissionMode: PermissionMode = normalizePermissionModeForAgent(
    effectivePicker.agentCli,
    pendingPermission ?? (pendingSwitch ? permissionFor(pendingSwitch.agentCli) : activeSession.permission_mode) ?? 'ask',
  );

  /** One request at a time per chat; what is picked meanwhile goes out together afterwards. */
  const saveModel = (sessionId: string, patch: ModelPatch): void => {
    const running = modelSaves.current.get(sessionId);
    if (running) {
      running.next = { ...running.next, ...patch };
      return;
    }
    const entry = { next: patch as ModelPatch | null, done: Promise.resolve(true) };
    const work = async () => {
      let ok = true;
      let updated: Session | null = null;
      while (entry.next) {
        const body = entry.next;
        entry.next = null;
        updated = await updateSession(sessionId, body);
        ok = ok && updated !== null;
      }
      modelSaves.current.delete(sessionId);
      // Back to what the chat really has: the new choice, or the old one after a failure.
      setSavingModel(({ [sessionId]: _, ...rest }) => rest);
      if (ok && updated) {
        const label = [
          getModelDisplayLabel(updated.agent_cli, updated.model),
          `推理力度${getEffortLabel(updated.effort)}`,
          ...(updated.fast_mode ? ['快速'] : []),
        ].join(' · ');
        showToast(updated.status === 'running' || updated.status === 'needs_you' || updated.active_subagents > 0
          ? `已切换为「${label}」；当前回合不受影响，下一回合生效`
          : `已切换为「${label}」，下一条消息起生效`);
      }
      return ok;
    };
    modelSaves.current.set(sessionId, entry);
    entry.done = work();
  };

  const handleSessionPickerChange = (next: ModelEffortValue) => {
    if (next.agentCli !== sessionPicker.agentCli) {
      setPendingSwitch(next);
      if (next.agentCli !== pendingSwitch?.agentCli) setPendingPermission(null);
      return;
    }
    if (pendingSwitch) {
      setPendingSwitch(null);
      setPendingPermission(null);
    }
    const patch = modelPatch(sessionPicker, next);
    if (Object.keys(patch).length === 0) return;
    const agent = AGENT_META[next.agentCli].label;
    const said = eventsBySession[activeSession.id]?.some((e) => e.kind === 'user') ?? true;
    if (activeSession.runner_mode === 'native' && next.agentCli !== 'claude' && !activeSession.claude_session_id && said) {
      // Without the CLI's own id there is nothing to resume: a restart would start from nothing.
      showToast(`没有切换：Saidone 没有这条 ${agent} 对话的会话编号，重启会丢掉上下文。可以在下方终端里用 /model 切换`);
      return;
    }
    setSavingModel((prev) => ({ ...prev, [activeSession.id]: next }));
    saveModel(activeSession.id, patch);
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

  const handleStartWithNewModel = async (said = draft) => {
    if (!pendingSwitch || switchingSession) return;
    setSwitchingSession(true);
    try {
      const initialPrompt = await attachments.prepare(said.trim(), hostId) || undefined;
      const created = await createSession({
        project_id: activeSession.project_id,
        remote_host_id: activeSession.remote_host_id ?? null,
        runner_mode: pendingSwitch.agentCli !== 'claude' ? 'native' : activeSession.runner_mode,
        agent_cli: pendingSwitch.agentCli,
        model: pendingSwitch.model || null,
        require_selected_model: true,
        effort: pendingSwitch.effort,
        fast_mode: pendingSwitch.fastMode,
        permission_mode: sessionPermissionMode,
        group_name: activeSession.group_name ?? null,
        cwd: activeSession.cwd,
        prompt: initialPrompt,
        flow,
      });
      if (created) {
        saveQuickModel(pendingSwitch);
        if (pendingPermission) saveNewPermission(pendingSwitch.agentCli, pendingPermission);
        startedWith(created);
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
      {!inspectorHidden && <Splitter side="right" />}
      <section className="chat">
        <ChatTabs session={activeSession}>
        <div className="flow-dock"><FlowDock key={activeSession.id} session={activeSession} /></div>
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
            {commandMenu.menu}
            {preview}
            {pendingSwitch && (
              <div className="model-switch-banner row wrap">
                <span className="small">
                  {AGENT_META[sessionPicker.agentCli].shortLabel} 和 {AGENT_META[pendingSwitch.agentCli].shortLabel} 的会话记录不能互通，换智能体要新建对话：
                </span>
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
                      ? '新建对话并发送'
                      : '新建对话'}
                </button>
                <button
                  type="button"
                  className="icon"
                  style={{ width: 24, height: 24 }}
                  aria-label="取消切换智能体"
                  title="继续用当前对话的智能体"
                  onClick={() => {
                    setPendingSwitch(null);
                    setPendingPermission(null);
                  }}
                >
                  <Icon name="X" size={13} />
                </button>
              </div>
            )}

            <div className="composer-input">
            <textarea
              ref={textareaRef}
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={handleKeyDown}
              {...commandMenu.box}
              placeholder={
                next ? '' : pendingSwitch
                  ? `将以 ${AGENT_META[pendingSwitch.agentCli].label} (${getModelDisplayLabel(pendingSwitch.agentCli, pendingSwitch.model)}) 新建对话并发送…（Enter 创建并发送，Shift+Enter 换行）`
                  : isRunning
                    ? '补充要求…（回车发送，Shift+回车换行）'
                    : `给 ${AGENT_META[sessionConfig!.agentCli].label} 发消息…（回车发送，Shift+回车换行）`
              }
              aria-label={pendingSwitch ? '新建对话并发送' : '发送消息'}
            />
            {next && <button type="button" className="suggestion" tabIndex={-1} aria-label={`填入 Claude 推荐的下一句：${next}`}
              title="Claude 推荐的下一句，按 Tab 或点击填入，不会自动发送" onClick={takeSuggestion}>
              <span>{next}</span><kbd>Tab</kbd></button>}
            </div>
            <div className="row bottom">
              {actions}
              <ModelEffortPicker
                value={effectivePicker}
                hostId={hostId}
                onChange={handleSessionPickerChange}
                disabled={busy}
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
                  title="中断当前回合"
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
                    aria-label={pendingSwitch ? '新建对话并发送' : '发送消息'}
                    title={pendingSwitch ? '新建对话并发送 (Enter)' : '发送消息 (Enter)'}
                    disabled={pendingSwitch ? busy : (!draft.trim() && !attachments.hasFiles) || busy}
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
        </ChatTabs>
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
