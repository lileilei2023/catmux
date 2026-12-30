import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import type {
  Artifact,
  CreateArtifactRequest,
  CreateProjectRequest,
  CreateRemoteHostRequest,
  CreateSessionRequest,
  CreateSessionResponse,
  DiffFile,
  ForkSessionRequest,
  HealthResponse,
  InsightsToday,
  NeedsYouItem,
  NeedsYouResolution,
  Project,
  RemoteHost,
  RemoteHostProbeResult,
  RollbackSessionRequest,
  RollbackSessionResponse,
  Session,
  SessionDiffResponse,
  SessionEvent,
  SseEnvelope,
  Task,
  Train,
  UpdateArtifactRequest,
  UpdateProjectRequest,
  UpdateRemoteHostRequest,
  UpdateSessionRequest,
  FlowMode,
} from '@relay/shared';
import {
  apiClient,
  getInitialMockMode,
  mockBackend,
  type SseConnectionState,
} from '../api/client';

export type PageKey = 'work' | 'inbox' | 'pool' | 'schedule' | 'insight' | 'runners';
export type InspectorTab = 'files' | 'history' | 'diff' | 'tests' | 'art';

export interface FilePreviewModalData {
  path: string;
  content: string;
  truncated?: boolean;
}

export interface PromptDialogState {
  title: string;
  description?: string;
  placeholder?: string;
  defaultValue?: string;
  suggestions?: string[];
  confirmLabel?: string;
  danger?: boolean;
  mode?: 'prompt' | 'confirm';
  checkboxLabel?: string;
  checkboxDefault?: boolean;
  onConfirm: (value: string, checked: boolean) => void | Promise<void>;
}

interface RelayContextValue {
  // Data
  projects: Project[];
  activeProjectId: string | null;
  activeProject: Project | null;
  remoteHosts: RemoteHost[];
  probeResultsByHostId: Record<string, RemoteHostProbeResult>;
  sessions: Session[];
  activeSessionId: string | null;
  activeSession: Session | null;
  eventsBySession: Record<string, SessionEvent[]>;
  needsYou: NeedsYouItem[];
  pendingNeedsYouCount: number;
  artifactsBySession: Record<string, Artifact[]>;
  diffBySession: Record<string, SessionDiffResponse>;
  subscribeTerminal: (fn: TerminalListener) => () => void;
  insights: InsightsToday | null;
  health: HealthResponse | null;
  loading: boolean;
  loadError: string | null;

  // Connection & Mode
  sseStatus: SseConnectionState;
  lastTaskSse:
    | { kind: 'task'; task: Task; nonce: number }
    | { kind: 'task_deleted'; id: string; nonce: number }
    | null;
  lastTrainSse: { train: Train; nonce: number } | null;
  useMock: boolean;
  toggleMockMode: (next?: boolean) => void;

  // Layout & UI
  activePage: PageKey;
  setActivePage: (page: PageKey) => void;
  sidebarFolded: boolean;
  setSidebarFolded: (v: boolean | ((p: boolean) => boolean)) => void;
  mobileMenuOpen: boolean;
  setMobileMenuOpen: (v: boolean | ((p: boolean) => boolean)) => void;
  inspectorHidden: boolean;
  setInspectorHidden: (v: boolean | ((p: boolean) => boolean)) => void;
  inspectorTab: InspectorTab;
  setInspectorTab: (tab: InspectorTab) => void;
  terminalOpen: boolean;
  setTerminalOpen: (v: boolean | ((p: boolean) => boolean)) => void;

  // Modals
  projectModalOpen: boolean;
  setProjectModalOpen: (v: boolean) => void;
  newSessionModalOpen: boolean;
  setNewSessionModalOpen: (v: boolean) => void;
  newSessionPresetGroup: string | null;
  openNewSessionModal: (presetGroup?: string | null) => void;
  budgetModalOpen: boolean;
  setBudgetModalOpen: (v: boolean) => void;
  filePreview: FilePreviewModalData | null;
  setFilePreview: (v: FilePreviewModalData | null) => void;
  expandedDiff: DiffFile | null;
  setExpandedDiff: (v: DiffFile | null) => void;
  composerDraftSeed: { text: string; mode: 'append' | 'replace'; nonce: number } | null;
  insertIntoComposer: (text: string, mode?: 'append' | 'replace') => void;
  promptDialog: PromptDialogState | null;
  setPromptDialog: (v: PromptDialogState | null) => void;
  openPromptDialog: (opts: PromptDialogState) => void;

  // Toast & Notifications
  toast: string | null;
  showToast: (msg: string) => void;
  notifPermission: NotificationPermission | 'unsupported';
  requestDesktopNotification: () => Promise<void>;

  // Actions
  refreshAll: () => Promise<void>;
  refreshRemoteHosts: () => Promise<RemoteHost[]>;
  addRemoteHost: (req: CreateRemoteHostRequest) => Promise<RemoteHost>;
  editRemoteHost: (id: string, req: UpdateRemoteHostRequest) => Promise<RemoteHost>;
  removeRemoteHost: (id: string) => Promise<void>;
  testRemoteHost: (id: string) => Promise<RemoteHostProbeResult>;
  installRemoteHooks: (
    id: string,
    cwd?: string,
  ) => Promise<{ ok: boolean; path?: string; message?: string }>;
  installProjectHooks: (
    projectId: string,
  ) => Promise<{ ok: boolean; path?: string; message?: string }>;
  updateProjectInStore: (project: Project) => void;
  selectProject: (projectId: string) => void;
  createProject: (req: CreateProjectRequest) => Promise<Project>;
  updateProject: (projectId: string, req: UpdateProjectRequest) => Promise<Project | null>;
  deleteProject: (projectId: string) => Promise<boolean>;
  updateDailyBudget: (budgetUsd: number) => Promise<void>;
  selectSession: (sessionId: string, goWork?: boolean) => void;
  createSession: (req: CreateSessionRequest) => Promise<Session | null>;
  updateSession: (sessionId: string, req: UpdateSessionRequest) => Promise<Session | null>;
  deleteSession: (sessionId: string) => Promise<boolean>;
  forkSession: (sessionId: string, req?: ForkSessionRequest) => Promise<CreateSessionResponse>;
  rollbackSession: (
    sessionId: string,
    req?: RollbackSessionRequest,
  ) => Promise<RollbackSessionResponse | null>;
  renameSessionGroup: (
    projectId: string,
    oldGroup: string,
    newGroup: string | null,
  ) => Promise<void>;
  sendMessage: (sessionId: string, text: string, flow?: FlowMode) => Promise<boolean>;
  abortSession: (sessionId: string) => Promise<void>;
  sendTerminalInput: (sessionId: string, data: string) => Promise<void>;
  resizeTerminal: (sessionId: string, cols: number, rows: number) => Promise<void>;

  resolveNeedsYou: (
    id: string,
    resolution: NeedsYouResolution,
    status?: 'resolved' | 'dismissed',
  ) => Promise<void>;
  refreshDiff: (sessionId: string) => Promise<void>;
  revertSessionFile: (sessionId: string, path: string) => Promise<boolean>;
  refreshArtifacts: (sessionId: string) => Promise<void>;
  createArtifact: (sessionId: string, req: CreateArtifactRequest) => Promise<Artifact | null>;
  updateArtifact: (artifactId: number, req: UpdateArtifactRequest) => Promise<Artifact | null>;
  deleteArtifact: (sessionId: string, artifactId: number) => Promise<boolean>;
  openFilePreview: (sessionId: string, path: string) => Promise<void>;
}

const RelayContext = createContext<RelayContextValue | null>(null);

type TerminalListener = (chunk: Extract<SseEnvelope, { type: 'terminal' }>['data']) => void;

function getNotifPermission(): NotificationPermission | 'unsupported' {
  if (typeof window === 'undefined' || !('Notification' in window)) return 'unsupported';
  return Notification.permission;
}

export function RelayProvider({ children }: { children: ReactNode }) {
  const [useMock, setUseMock] = useState<boolean>(() => getInitialMockMode());
  const [sseStatus, setSseStatus] = useState<SseConnectionState>(() =>
    getInitialMockMode() ? 'mock' : 'connecting',
  );
  const [lastTaskSse, setLastTaskSse] = useState<
    | { kind: 'task'; task: Task; nonce: number }
    | { kind: 'task_deleted'; id: string; nonce: number }
    | null
  >(null);
  const [lastTrainSse, setLastTrainSse] = useState<{ train: Train; nonce: number } | null>(null);
  const sseNonceRef = useRef(0);

  const [projects, setProjects] = useState<Project[]>([]);
  const [activeProjectId, setActiveProjectId] = useState<string | null>(null);
  const [remoteHosts, setRemoteHosts] = useState<RemoteHost[]>([]);
  const [probeResultsByHostId, setProbeResultsByHostId] = useState<
    Record<string, RemoteHostProbeResult>
  >({});
  const [sessions, setSessions] = useState<Session[]>([]);
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [eventsBySession, setEventsBySession] = useState<Record<string, SessionEvent[]>>({});
  const [needsYou, setNeedsYou] = useState<NeedsYouItem[]>([]);
  const [artifactsBySession, setArtifactsBySession] = useState<Record<string, Artifact[]>>({});
  const [diffBySession, setDiffBySession] = useState<Record<string, SessionDiffResponse>>({});
  const terminalListeners = useRef(new Set<TerminalListener>());
  const subscribeTerminal = useCallback((fn: TerminalListener) => {
    terminalListeners.current.add(fn);
    return () => { terminalListeners.current.delete(fn); };
  }, []);
  const [insights, setInsights] = useState<InsightsToday | null>(null);
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  // UI state
  const [activePage, setActivePage] = useState<PageKey>('work');
  const [sidebarFolded, setSidebarFolded] = useState(false);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [inspectorHidden, setInspectorHidden] = useState<boolean>(
    () => typeof window !== 'undefined' && window.innerWidth <= 1060,
  );
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>('files');
  const [terminalOpen, setTerminalOpen] = useState(false);

  // Modals
  const [projectModalOpen, setProjectModalOpen] = useState(false);
  const [newSessionModalOpen, setNewSessionModalOpen] = useState(false);
  const [newSessionPresetGroup, setNewSessionPresetGroup] = useState<string | null>(null);
  const [budgetModalOpen, setBudgetModalOpen] = useState(false);
  const [filePreview, setFilePreview] = useState<FilePreviewModalData | null>(null);
  const [expandedDiff, setExpandedDiff] = useState<DiffFile | null>(null);
  const [composerDraftSeed, setComposerDraftSeed] = useState<{
    text: string;
    mode: 'append' | 'replace';
    nonce: number;
  } | null>(null);
  const [promptDialog, setPromptDialog] = useState<PromptDialogState | null>(null);
  const composerSeedNonceRef = useRef(0);
  const sessionsRef = useRef<Session[]>(sessions);
  sessionsRef.current = sessions;
  const projectsRef = useRef<Project[]>(projects);
  projectsRef.current = projects;
  const activeProjectIdRef = useRef<string | null>(activeProjectId);
  activeProjectIdRef.current = activeProjectId;
  const activeSessionIdRef = useRef<string | null>(activeSessionId);
  activeSessionIdRef.current = activeSessionId;
  const diffDebounceTimersRef = useRef<Record<string, number>>({});

  const openNewSessionModal = useCallback((presetGroup?: string | null) => {
    setNewSessionPresetGroup(presetGroup?.trim() || null);
    setNewSessionModalOpen(true);
  }, []);

  useEffect(() => {
    if (!newSessionModalOpen) {
      setNewSessionPresetGroup(null);
    }
  }, [newSessionModalOpen]);

  useEffect(() => {
    return () => {
      for (const timer of Object.values(diffDebounceTimersRef.current)) {
        window.clearTimeout(timer);
      }
      diffDebounceTimersRef.current = {};
    };
  }, []);

  const scheduleDiffRefresh = useCallback((sessionId: string) => {
    const prevTimer = diffDebounceTimersRef.current[sessionId];
    if (prevTimer !== undefined) {
      window.clearTimeout(prevTimer);
    }
    diffDebounceTimersRef.current[sessionId] = window.setTimeout(() => {
      delete diffDebounceTimersRef.current[sessionId];
      void apiClient
        .getSessionDiff(sessionId)
        .then((diff) => {
          setDiffBySession((prev) => ({ ...prev, [sessionId]: diff }));
        })
        .catch(() => {});
    }, 450);
  }, []);

  const insertIntoComposer = useCallback(
    (text: string, mode: 'append' | 'replace' = 'append') => {
      composerSeedNonceRef.current += 1;
      setComposerDraftSeed({ text, mode, nonce: composerSeedNonceRef.current });
    },
    [],
  );

  const openPromptDialog = useCallback((opts: PromptDialogState) => {
    setPromptDialog(opts);
  }, []);

  // Toast & Notifications
  const [toast, setToast] = useState<string | null>(null);
  const toastTimerRef = useRef<number | null>(null);
  const [notifPermission, setNotifPermission] = useState<NotificationPermission | 'unsupported'>(
    getNotifPermission,
  );

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
    }
    toastTimerRef.current = window.setTimeout(() => {
      setToast(null);
    }, 3000);
  }, []);

  const requestDesktopNotification = useCallback(async () => {
    if (typeof window === 'undefined' || !('Notification' in window)) {
      showToast('当前浏览器不支持桌面通知');
      return;
    }
    try {
      const perm = await Notification.requestPermission();
      setNotifPermission(perm);
      if (perm === 'granted') {
        showToast('已开启桌面通知：新待办到达时将自动提醒');
        new Notification('Relay 桌面通知已就绪', {
          body: '当有待授权、待澄清或阻塞任务时，将自动弹出提醒。',
        });
      } else if (perm === 'denied') {
        showToast('桌面通知权限已被拒绝，可在浏览器站点设置中重新允许');
      }
    } catch {
      showToast('请求桌面通知权限失败');
    }
  }, [showToast]);

  const loadSessionDetails = useCallback(async (sessionId: string) => {
    try {
      const [events, artifacts, diff] = await Promise.all([
        apiClient.getSessionEvents(sessionId),
        apiClient.getSessionArtifacts(sessionId),
        apiClient.getSessionDiff(sessionId).catch(
          (): SessionDiffResponse => ({
            sessionId,
            files: [],
            totalAdditions: 0,
            totalDeletions: 0,
          }),
        ),
      ]);
      setEventsBySession(prev => {
        const last = events.at(-1)?.id ?? 0;
        const newer = (prev[sessionId] ?? []).filter(e => e.id > last);
        return { ...prev, [sessionId]: [...events, ...newer] };
      });
      setArtifactsBySession((prev) => ({ ...prev, [sessionId]: artifacts }));
      setDiffBySession((prev) => ({ ...prev, [sessionId]: diff }));
    } catch (err) {
      showToast(`加载会话详情失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }, [showToast]);

  const refreshRemoteHosts = useCallback(async (): Promise<RemoteHost[]> => {
    try {
      const res = await apiClient.listRemoteHosts();
      const items = res.items ?? [];
      setRemoteHosts(items);
      if (apiClient.isMockMode()) {
        setProbeResultsByHostId((prev) => ({ ...mockBackend.probeResults, ...prev }));
      }
      return items;
    } catch {
      return [];
    }
  }, []);

  const refreshAll = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const [healthRes, projectList, remoteHostsRes, sessionList, needsYouRes, insightsRes] =
        await Promise.all([
          apiClient.getHealth().catch(() => null),
          apiClient.listProjects(),
          apiClient.listRemoteHosts().catch(() => ({ items: [] as RemoteHost[] })),
          apiClient.listSessions(),
          apiClient.listNeedsYou(),
          apiClient.getInsightsToday(activeProjectId).catch(() => null),
        ]);

      setHealth(healthRes);
      setProjects(projectList);
      setRemoteHosts(remoteHostsRes.items ?? []);
      if (apiClient.isMockMode()) {
        setProbeResultsByHostId({ ...mockBackend.probeResults });
      }
      setSessions(sessionList);
      setNeedsYou(needsYouRes.items);
      setInsights(insightsRes);

      const nextProjectId =
        activeProjectId && projectList.some((p) => p.id === activeProjectId)
          ? activeProjectId
          : projectList[0]?.id ?? null;
      setActiveProjectId(nextProjectId);

      const projectSessions = nextProjectId
        ? sessionList.filter((s) => s.project_id === nextProjectId)
        : sessionList;

      const nextSessionId =
        activeSessionId && projectSessions.some((s) => s.id === activeSessionId && !s.archived)
          ? activeSessionId
          : projectSessions.find(s => !s.archived)?.id ?? null;
      setActiveSessionId(nextSessionId);

      if (nextSessionId) {
        await loadSessionDetails(nextSessionId);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setLoadError(msg);
    } finally {
      setLoading(false);
    }
  }, [activeProjectId, activeSessionId, loadSessionDetails]);

  // Initial load & reload on mock mode switch
  useEffect(() => {
    apiClient.setMockMode(useMock);
    setEventsBySession({});
    setArtifactsBySession({});
    setDiffBySession({});

    setProbeResultsByHostId({});
    void refreshAll();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [useMock]);

  // Load session details when activeSessionId changes
  useEffect(() => {
    if (!activeSessionId) return;
    if (!eventsBySession[activeSessionId]) {
      void loadSessionDetails(activeSessionId);
    }
  }, [activeSessionId, eventsBySession, loadSessionDetails]);

  // Refetch project-scoped insights when activeProjectId changes
  useEffect(() => {
    let cancelled = false;
    void apiClient
      .getInsightsToday(activeProjectId)
      .then((res) => {
        if (!cancelled) setInsights(res);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [activeProjectId, useMock]);

  // Auto-open TerminalDrawer when switching to a native non-Claude agent session
  const lastAutoOpenedSessionIdRef = useRef<string | null>(null);
  useEffect(() => {
    if (!activeSessionId) {
      lastAutoOpenedSessionIdRef.current = null;
      return;
    }
    const sess = sessions.find((s) => s.id === activeSessionId);
    if (!sess) return;
    if (lastAutoOpenedSessionIdRef.current === sess.id) return;
    lastAutoOpenedSessionIdRef.current = sess.id;
    if (sess.runner_mode === 'native' && sess.agent_cli && sess.agent_cli !== 'claude') {
      setTerminalOpen(true);
    }
  }, [activeSessionId, sessions]);

  // Silent resync after SSE disconnect -> reconnect
  const prevSseStatusRef = useRef<SseConnectionState>(sseStatus);
  const hadSseDisconnectRef = useRef(false);
  useEffect(() => {
    const prev = prevSseStatusRef.current;
    prevSseStatusRef.current = sseStatus;
    if (sseStatus === 'disconnected') {
      hadSseDisconnectRef.current = true;
      return;
    }
    if (sseStatus === 'mock') {
      hadSseDisconnectRef.current = false;
      return;
    }
    if (sseStatus === 'connected' && (prev === 'disconnected' || hadSseDisconnectRef.current)) {
      hadSseDisconnectRef.current = false;
      void (async () => {
        try {
          const [sessionList, needsYouRes] = await Promise.all([
            apiClient.listSessions(),
            apiClient.listNeedsYou(),
          ]);
          setSessions(sessionList);
          setNeedsYou(needsYouRes.items);
          const curActiveId = activeSessionIdRef.current;
          if (curActiveId && sessionList.some((s) => s.id === curActiveId)) {
            await loadSessionDetails(curActiveId);
          }
        } catch {
          // Silent resync on reconnect
        }
      })();
    }
  }, [sseStatus, loadSessionDetails]);

  // Trigger desktop notification helper
  const fireDesktopNotification = useCallback(
    (item: NeedsYouItem) => {
      if (typeof window === 'undefined' || !('Notification' in window)) return;
      if (Notification.permission !== 'granted') return;
      const kindLabel: Record<NeedsYouItem['kind'], string> = {
        permission: '待授权',
        question: '待澄清',
        blocked: '阻塞',
        review: '待验收',
      };
      const n = new Notification(`Relay · ${kindLabel[item.kind]}`, {
        body: item.title,
        tag: item.id,
      });
      n.onclick = () => {
        window.focus();
        setActiveSessionId(item.session_id);
        setActivePage('work');
        n.close();
      };
    },
    [],
  );

  const leaveArchived = useCallback((session: Session) => {
    if (!session.archived) return;
    const next = sessionsRef.current.find(s =>
      s.id !== session.id && s.project_id === session.project_id && !s.archived);
    setActiveSessionId(id => id === session.id ? next?.id ?? null : id);
  }, []);

  // SSE stream subscription
  useEffect(() => {
    const disconnect = apiClient.connectStream(
      (env: SseEnvelope) => {
        switch (env.type) {
          case 'event': {
            const ev = env.data;
            setEventsBySession((prev) => {
              const list = prev[ev.session_id] ?? [];
              if (list.some((x) => x.id === ev.id)) return prev;
              return { ...prev, [ev.session_id]: [...list, ev] };
            });
            break;
          }
          case 'events_replaced': {
            const { sessionId, events } = env.data;
            setEventsBySession((prev) => ({ ...prev, [sessionId]: events }));
            break;
          }
          case 'session': {
            const s = env.data;
            const prevSession = sessionsRef.current.find((x) => x.id === s.id);
            if (!prevSession?.archived && s.archived) leaveArchived(s);
            const leftRunning = prevSession?.status === 'running' && s.status !== 'running';
            setSessions((prev) => {
              const idx = prev.findIndex((x) => x.id === s.id);
              if (idx < 0) return [s, ...prev];
              const next = [...prev];
              next[idx] = s;
              return next;
            });
            if (leftRunning) {
              scheduleDiffRefresh(s.id);
            }
            break;
          }
          case 'session_deleted': {
            const deletedId = env.data.id;
            const currentSessions = sessionsRef.current;
            const deletedSession = currentSessions.find((x) => x.id === deletedId);
            const remaining = currentSessions.filter((x) => x.id !== deletedId);
            setSessions((prev) => prev.filter((x) => x.id !== deletedId));
            setNeedsYou((prev) => prev.filter((n) => n.session_id !== deletedId));
            setEventsBySession((prev) => {
              if (!(deletedId in prev)) return prev;
              const next = { ...prev };
              delete next[deletedId];
              return next;
            });
            setArtifactsBySession((prev) => {
              if (!(deletedId in prev)) return prev;
              const next = { ...prev };
              delete next[deletedId];
              return next;
            });
            setDiffBySession((prev) => {
              if (!(deletedId in prev)) return prev;
              const next = { ...prev };
              delete next[deletedId];
              return next;
            });
            setActiveSessionId((prevActive) => {
              if (prevActive !== deletedId) return prevActive;
              const sameProject = deletedSession
                ? remaining.find((x) => x.project_id === deletedSession.project_id && !x.archived)
                : undefined;
              return sameProject?.id ?? null;
            });
            break;
          }
          case 'task': {
            sseNonceRef.current += 1;
            setLastTaskSse({ kind: 'task', task: env.data, nonce: sseNonceRef.current });
            break;
          }
          case 'task_deleted': {
            sseNonceRef.current += 1;
            setLastTaskSse({ kind: 'task_deleted', id: env.data.id, nonce: sseNonceRef.current });
            break;
          }
          case 'train': {
            sseNonceRef.current += 1;
            setLastTrainSse({ train: env.data, nonce: sseNonceRef.current });
            break;
          }
          case 'needs_you': {
            const item = env.data;
            let isBrandNewPending = false;
            setNeedsYou((prev) => {
              const idx = prev.findIndex((x) => x.id === item.id);
              if (idx < 0) {
                isBrandNewPending = item.status === 'pending';
                return [item, ...prev];
              }
              const next = [...prev];
              next[idx] = item;
              return next;
            });
            if (isBrandNewPending) {
              showToast(`新待办 · ${item.title}`);
              fireDesktopNotification(item);
            }
            break;
          }
          case 'artifact': {
            const art = env.data;
            setArtifactsBySession((prev) => {
              const list = prev[art.session_id] ?? [];
              const idx = list.findIndex((x) => x.id === art.id);
              if (idx >= 0) {
                const next = [...list];
                next[idx] = art;
                return { ...prev, [art.session_id]: next };
              }
              return { ...prev, [art.session_id]: [...list, art] };
            });
            if (art.kind === 'file_edit' || art.kind === 'file_create') {
              scheduleDiffRefresh(art.session_id);
            }
            break;
          }
          case 'artifact_deleted': {
            const { id, sessionId } = env.data;
            setArtifactsBySession((prev) => {
              const list = prev[sessionId];
              if (!list) return prev;
              return { ...prev, [sessionId]: list.filter((a) => a.id !== id) };
            });
            break;
          }
          case 'usage': {
            const currentProjId = activeProjectIdRef.current;
            const usageSession = sessionsRef.current.find((x) => x.id === env.data.sessionId);
            if (currentProjId) {
              if (usageSession && usageSession.project_id !== currentProjId) {
                break;
              }
              void apiClient
                .getInsightsToday(currentProjId)
                .then((res) => setInsights(res))
                .catch(() => {});
            } else if (env.data.today) {
              setInsights(env.data.today);
            } else {
              void apiClient
                .getInsightsToday()
                .then((res) => setInsights(res))
                .catch(() => {});
            }
            break;
          }
          case 'terminal':
            terminalListeners.current.forEach(listener => listener(env.data));
            break;
          default:
            break;
        }
      },
      (status) => setSseStatus(status),
    );
    return disconnect;
  }, [useMock, fireDesktopNotification, scheduleDiffRefresh, showToast, leaveArchived]);

  // Global keyboard shortcuts (Cmd/Ctrl+N, Escape)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'n') {
        if (projectModalOpen || budgetModalOpen || promptDialog !== null) return;
        e.preventDefault();
        openNewSessionModal(null);
      } else if (e.key === 'Escape') {
        setProjectModalOpen(false);
        setNewSessionModalOpen(false);
        setBudgetModalOpen(false);
        setFilePreview(null);
        setExpandedDiff(null);
        setPromptDialog(null);
        setMobileMenuOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [projectModalOpen, budgetModalOpen, promptDialog, openNewSessionModal]);

  const toggleMockMode = useCallback(
    (next?: boolean) => {
      setUseMock((prev) => {
        const target = typeof next === 'boolean' ? next : !prev;
        showToast(target ? '已切换至本地 Mock 演示模式' : '已切换至实时本地后端 (/api)');
        return target;
      });
    },
    [showToast],
  );

  const addRemoteHost = useCallback(
    async (req: CreateRemoteHostRequest): Promise<RemoteHost> => {
      const created = await apiClient.createRemoteHost(req);
      setRemoteHosts((prev) => [created, ...prev.filter((h) => h.id !== created.id)]);
      showToast(`已保存远程设备「${created.name}」`);
      return created;
    },
    [showToast],
  );

  const editRemoteHost = useCallback(
    async (id: string, req: UpdateRemoteHostRequest): Promise<RemoteHost> => {
      const updated = await apiClient.updateRemoteHost(id, req);
      setRemoteHosts((prev) => prev.map((h) => (h.id === updated.id ? updated : h)));
      showToast(`已更新远程设备「${updated.name}」`);
      return updated;
    },
    [showToast],
  );

  const removeRemoteHost = useCallback(
    async (id: string): Promise<void> => {
      const target = remoteHosts.find((h) => h.id === id);
      await apiClient.deleteRemoteHost(id);
      setRemoteHosts((prev) => prev.filter((h) => h.id !== id));
      setProbeResultsByHostId((prev) => {
        const next = { ...prev };
        delete next[id];
        return next;
      });
      setProjects((prev) =>
        prev.map((p) => (p.remote_host_id === id ? { ...p, remote_host_id: null } : p)),
      );
      setSessions((prev) =>
        prev.map((s) => (s.remote_host_id === id ? { ...s, remote_host_id: null } : s)),
      );
      showToast(`已删除远程设备「${target?.name ?? id}」`);
    },
    [remoteHosts, showToast],
  );

  const testRemoteHost = useCallback(
    async (id: string): Promise<RemoteHostProbeResult> => {
      const result = await apiClient.probeRemoteHost(id);
      setProbeResultsByHostId((prev) => ({ ...prev, [id]: result }));
      // Refresh host list so status, last_seen_at, lease_generation, last_error stay in sync
      const updatedList = await refreshRemoteHosts();
      if (!updatedList.some((h) => h.id === id)) {
        setRemoteHosts((prev) =>
          prev.map((h) =>
            h.id === id
              ? {
                  ...h,
                  status: result.reachable ? 'online' : 'offline',
                  last_seen_at: result.reachable ? result.checkedAt : h.last_seen_at,
                  last_error: result.reachable ? null : (result.error ?? '连接失败'),
                }
              : h,
          ),
        );
      }
      const hostName =
        updatedList.find((h) => h.id === id)?.name ??
        remoteHosts.find((h) => h.id === id)?.name ??
        id;
      if (result.reachable) {
        showToast(
          `${hostName} 连接成功 (${result.latencyMs}ms${result.claudeVersion ? ` · ${result.claudeVersion}` : ''})`,
        );
      } else {
        showToast(`${hostName} 连接失败：${result.error || '请检查 SSH 配置'}`);
      }
      return result;
    },
    [refreshRemoteHosts, remoteHosts, showToast],
  );

  const installRemoteHooks = useCallback(
    async (
      id: string,
      cwd?: string,
    ): Promise<{ ok: boolean; path?: string; message?: string }> => {
      const res = await apiClient.installRemoteHostHooks(id, cwd);
      const hostName = remoteHosts.find((h) => h.id === id)?.name ?? id;
      if (res.ok) {
        showToast(res.message || `已为 ${hostName} 安装远端 Hooks${res.path ? ` (${res.path})` : ''}`);
      } else {
        showToast(res.message || `安装 ${hostName} 远端 Hooks 失败`);
      }
      return res;
    },
    [remoteHosts, showToast],
  );

  const installProjectHooks = useCallback(
    async (projectId: string): Promise<{ ok: boolean; path?: string; message?: string }> => {
      try {
        const res = await apiClient.installProjectHooks(projectId);
        const resolvedPath = res.path ?? res.filePath;
        const projName = projectsRef.current.find((p) => p.id === projectId)?.name ?? projectId;
        if (res.ok) {
          showToast(
            res.message ||
              `已为项目「${projName}」安装本地 Hooks${resolvedPath ? ` (${resolvedPath})` : ''}`,
          );
        } else {
          showToast(res.message || `安装项目「${projName}」Hooks 失败`);
        }
        return { ok: res.ok, path: resolvedPath, message: res.message };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        showToast(`安装项目 Hooks 失败：${msg}`);
        return { ok: false, message: msg };
      }
    },
    [showToast],
  );

  const updateProjectInStore = useCallback((project: Project) => {
    setProjects((prev) => {
      const exists = prev.some((p) => p.id === project.id);
      if (!exists) return [project, ...prev];
      return prev.map((p) => (p.id === project.id ? project : p));
    });
  }, []);

  const selectProject = useCallback(
    (projectId: string) => {
      setActiveProjectId(projectId);
      const matching = sessions.filter((s) => s.project_id === projectId);
      setActiveSessionId(matching.find(s => !s.archived)?.id ?? null);
      setProjectModalOpen(false);
      setMobileMenuOpen(false);
    },
    [sessions],
  );

  const createProject = useCallback(
    async (req: CreateProjectRequest): Promise<Project> => {
      const created = await apiClient.createProject(req);
      setProjects((prev) => [created, ...prev.filter((p) => p.id !== created.id)]);
      setActiveProjectId(created.id);
      setActiveSessionId(null);
      setProjectModalOpen(false);
      showToast(`已添加项目「${created.name}」`);
      return created;
    },
    [showToast],
  );

  const updateProject = useCallback(
    async (projectId: string, req: UpdateProjectRequest): Promise<Project | null> => {
      try {
        const updated = await apiClient.updateProject(projectId, req);
        setProjects((prev) => prev.map((p) => (p.id === updated.id ? updated : p)));
        if (req.config?.dailyBudgetUsd !== undefined) {
          setInsights((prev) =>
            prev ? { ...prev, dailyBudgetUsd: req.config!.dailyBudgetUsd! } : prev,
          );
        }
        showToast(`已更新项目「${updated.name}」`);
        return updated;
      } catch (err) {
        showToast(`更新项目失败：${err instanceof Error ? err.message : String(err)}`);
        return null;
      }
    },
    [showToast],
  );

  const deleteProject = useCallback(
    async (projectId: string): Promise<boolean> => {
      try {
        const target = projectsRef.current.find((p) => p.id === projectId);
        const res = await apiClient.deleteProject(projectId);
        const removedSessionIds = new Set<string>(res.deletedSessionIds ?? []);
        for (const s of sessionsRef.current) {
          if (s.project_id === projectId) removedSessionIds.add(s.id);
        }

        const remainingProjects = projectsRef.current.filter((p) => p.id !== projectId);
        const remainingSessions = sessionsRef.current.filter((s) => !removedSessionIds.has(s.id));

        setProjects((prev) => prev.filter((p) => p.id !== projectId));
        setSessions((prev) => prev.filter((s) => !removedSessionIds.has(s.id)));
        if (removedSessionIds.size > 0) {
          setNeedsYou((prev) => prev.filter((n) => !removedSessionIds.has(n.session_id)));
        }

        if (removedSessionIds.size > 0) {
          setEventsBySession((prev) => {
            const next = { ...prev };
            for (const sid of removedSessionIds) delete next[sid];
            return next;
          });
          setArtifactsBySession((prev) => {
            const next = { ...prev };
            for (const sid of removedSessionIds) delete next[sid];
            return next;
          });
          setDiffBySession((prev) => {
            const next = { ...prev };
            for (const sid of removedSessionIds) delete next[sid];
            return next;
          });
        }

        if (activeProjectId === projectId) {
          const nextProj = remainingProjects[0] ?? null;
          setActiveProjectId(nextProj?.id ?? null);
          const nextSess = nextProj
            ? remainingSessions.find((s) => s.project_id === nextProj.id && !s.archived) ?? null
            : null;
          setActiveSessionId(nextSess?.id ?? null);
        } else {
          setActiveSessionId((prevActive) =>
            prevActive && removedSessionIds.has(prevActive) ? null : prevActive,
          );
        }

        showToast(`已删除项目「${target?.name ?? projectId}」`);
        return true;
      } catch (err) {
        showToast(`删除项目失败：${err instanceof Error ? err.message : String(err)}`);
        return false;
      }
    },
    [activeProjectId, showToast],
  );

  const updateDailyBudget = useCallback(
    async (budgetUsd: number) => {
      if (!activeProjectId) {
        setInsights((prev) => (prev ? { ...prev, dailyBudgetUsd: budgetUsd } : prev));
        setBudgetModalOpen(false);
        showToast(`每日预算已更新为 $${budgetUsd.toFixed(2)}`);
        return;
      }
      try {
        const updated = await apiClient.updateProject(activeProjectId, {
          config: { dailyBudgetUsd: budgetUsd },
        });
        setProjects((prev) => prev.map((p) => (p.id === updated.id ? updated : p)));
        setInsights((prev) => (prev ? { ...prev, dailyBudgetUsd: budgetUsd } : prev));
        setBudgetModalOpen(false);
        showToast(`每日预算上限已更新为 $${budgetUsd.toFixed(2)}`);
      } catch (err) {
        showToast(`更新预算失败：${err instanceof Error ? err.message : String(err)}`);
      }
    },
    [activeProjectId, showToast],
  );

  const selectSession = useCallback(
    (sessionId: string, goWork = true) => {
      setActiveSessionId(sessionId);
      const found = sessions.find((s) => s.id === sessionId);
      if (found) {
        setActiveProjectId(found.project_id);
      }
      if (goWork) setActivePage('work');
      setMobileMenuOpen(false);
      void loadSessionDetails(sessionId);
    },
    [sessions, loadSessionDetails],
  );

  const createSession = useCallback(
    async (req: CreateSessionRequest): Promise<Session | null> => {
      try {
        const res = await apiClient.createSession(req);
        if (res.cacheExpiredWarning) {
          showToast(res.message || '源会话缓存已冷却，建议使用干净新会话');
          return null;
        }
        if (res.session) {
          const created = res.session;
          setSessions((prev) => [created, ...prev.filter((s) => s.id !== created.id)]);
          setActiveProjectId(created.project_id);
          setActiveSessionId(created.id);
          setActivePage('work');
          setNewSessionModalOpen(false);
          showToast(`已创建对话「${created.title}」`);
          void loadSessionDetails(created.id);
          return created;
        }
        return null;
      } catch (err) {
        showToast(`创建对话失败：${err instanceof Error ? err.message : String(err)}`);
        return null;
      }
    },
    [loadSessionDetails, showToast],
  );

  const updateSession = useCallback(
    async (sessionId: string, req: UpdateSessionRequest): Promise<Session | null> => {
      try {
        const updated = await apiClient.updateSession(sessionId, req);
        if (req.archived !== undefined) {
          leaveArchived(updated);
          showToast(updated.archived ? '已移至「已归档」' : '已恢复对话');
        }
        setSessions((prev) => {
          const idx = prev.findIndex((s) => s.id === updated.id);
          if (idx < 0) return [updated, ...prev];
          const next = [...prev];
          next[idx] = updated;
          return next;
        });
        return updated;
      } catch (err) {
        showToast(`更新对话失败：${err instanceof Error ? err.message : String(err)}`);
        return null;
      }
    },
    [showToast, leaveArchived],
  );

  const deleteSession = useCallback(
    async (sessionId: string): Promise<boolean> => {
      try {
        const target = sessionsRef.current.find((s) => s.id === sessionId);
        const remaining = sessionsRef.current.filter((s) => s.id !== sessionId);
        await apiClient.deleteSession(sessionId);

        setSessions((prev) => prev.filter((s) => s.id !== sessionId));
        setNeedsYou((prev) => prev.filter((n) => n.session_id !== sessionId));
        setEventsBySession((prev) => {
          if (!(sessionId in prev)) return prev;
          const next = { ...prev };
          delete next[sessionId];
          return next;
        });
        setArtifactsBySession((prev) => {
          if (!(sessionId in prev)) return prev;
          const next = { ...prev };
          delete next[sessionId];
          return next;
        });
        setDiffBySession((prev) => {
          if (!(sessionId in prev)) return prev;
          const next = { ...prev };
          delete next[sessionId];
          return next;
        });
        setActiveSessionId((prevActive) => {
          if (prevActive !== sessionId) return prevActive;
          const sameProject = target
            ? remaining.find((x) => x.project_id === target.project_id && !x.archived)
            : undefined;
          return sameProject?.id ?? null;
        });

        showToast(`已删除对话「${target?.title ?? sessionId}」`);
        return true;
      } catch (err) {
        showToast(`删除对话失败：${err instanceof Error ? err.message : String(err)}`);
        return false;
      }
    },
    [showToast],
  );

  const forkSession = useCallback(
    async (sessionId: string, req?: ForkSessionRequest): Promise<CreateSessionResponse> => {
      try {
        const res = await apiClient.forkSession(sessionId, req);
        if (res.cacheExpiredWarning) {
          showToast(res.message || '源会话缓存已冷却，可确认冷分支继续');
          return res;
        }
        if (res.session) {
          const created = res.session;
          setSessions((prev) => [created, ...prev.filter((s) => s.id !== created.id)]);
          setActiveProjectId(created.project_id);
          setActiveSessionId(created.id);
          setActivePage('work');
          showToast(`已分支创建「${created.title}」`);
          void loadSessionDetails(created.id);
        }
        return res;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        showToast(`分支创建失败：${msg}`);
        return { message: msg };
      }
    },
    [loadSessionDetails, showToast],
  );

  const rollbackSession = useCallback(
    async (
      sessionId: string,
      req?: RollbackSessionRequest,
    ): Promise<RollbackSessionResponse | null> => {
      try {
        const res = await apiClient.rollbackSession(sessionId, req);
        if (res.session) {
          setSessions((prev) => prev.map((s) => (s.id === res.session.id ? res.session : s)));
        }
        setEventsBySession((prev) => ({ ...prev, [sessionId]: res.events }));
        setExpandedDiff(null);
        void apiClient
          .getSessionArtifacts(sessionId)
          .then((list) => setArtifactsBySession((prev) => ({ ...prev, [sessionId]: list })))
          .catch(() => {});
        if (res.revertedGit) {
          void apiClient
            .getSessionDiff(sessionId)
            .then((diff) => setDiffBySession((prev) => ({ ...prev, [sessionId]: diff })))
            .catch(() => {});
        }
        showToast(
          `已回滚 ${res.removedEventsCount} 条事件${res.revertedGit ? '并还原工作区修改' : ''}`,
        );
        return res;
      } catch (err) {
        showToast(`回滚失败：${err instanceof Error ? err.message : String(err)}`);
        return null;
      }
    },
    [showToast],
  );

  const renameSessionGroup = useCallback(
    async (projectId: string, oldGroup: string, newGroup: string | null): Promise<void> => {
      try {
        const res = await apiClient.renameSessionGroup({
          project_id: projectId,
          old_group: oldGroup,
          new_group: newGroup,
        });
        const updatedById = new Map((res.items ?? []).map((s) => [s.id, s]));
        const nextGroupName = newGroup?.trim() || null;
        setSessions((prev) =>
          prev.map((s) => {
            const fromServer = updatedById.get(s.id);
            if (fromServer) return fromServer;
            if (s.project_id === projectId && (s.group_name ?? '') === oldGroup) {
              return { ...s, group_name: nextGroupName };
            }
            return s;
          }),
        );
        showToast(
          nextGroupName
            ? `已将分组「${oldGroup}」重命名为「${nextGroupName}」`
            : `已解散分组「${oldGroup}」`,
        );
      } catch (err) {
        showToast(`分组操作失败：${err instanceof Error ? err.message : String(err)}`);
      }
    },
    [showToast],
  );

  const sendMessage = useCallback(
    async (sessionId: string, text: string, flow?: FlowMode): Promise<boolean> => {
      const trimmed = text.trim();
      if (!trimmed) return false;
      try {
        await apiClient.sendMessage(sessionId, trimmed, flow);
        return true;
      } catch (err) {
        showToast(`发送失败：${err instanceof Error ? err.message : String(err)}`);
        return false;
      }
    },
    [showToast],
  );

  const abortSession = useCallback(
    async (sessionId: string) => {
      try {
        await apiClient.abortSession(sessionId);
        showToast('已发送中断信号');
      } catch (err) {
        showToast(`中断失败：${err instanceof Error ? err.message : String(err)}`);
      }
    },
    [showToast],
  );

  const sendTerminalInput = useCallback(
    async (sessionId: string, data: string) => {
      try {
        await apiClient.sendTerminalInput(sessionId, data);
      } catch (err) {
        showToast(`终端写入失败：${err instanceof Error ? err.message : String(err)}`);
      }
    },
    [showToast],
  );

  const resizeTerminal = useCallback(async (sessionId: string, cols: number, rows: number) => {
    try {
      await apiClient.resizeTerminal(sessionId, cols, rows);
    } catch {
      // Non-critical if PTY not attached
    }
  }, []);

  const resolveNeedsYou = useCallback(
    async (
      id: string,
      resolution: NeedsYouResolution,
      status: 'resolved' | 'dismissed' = 'resolved',
    ) => {
      try {
        const updated = await apiClient.resolveNeedsYou(id, { resolution, status });
        setNeedsYou((prev) => prev.map((x) => (x.id === updated.id ? updated : x)));
        const labels: Record<NeedsYouResolution['decision'], string> = {
          approve: '已允许执行',
          deny: '已拒绝请求',
          answer: '已提交回答',
          accept: '已标记验收',
          retry: '已触发重试',
          dismiss: '已忽略',
        };
        showToast(labels[resolution.decision] || '已处理');
      } catch (err) {
        showToast(`处理失败：${err instanceof Error ? err.message : String(err)}`);
      }
    },
    [showToast],
  );

  const refreshDiff = useCallback(
    async (sessionId: string) => {
      try {
        const diff = await apiClient.getSessionDiff(sessionId);
        setDiffBySession((prev) => ({ ...prev, [sessionId]: diff }));
      } catch (err) {
        showToast(`拉取 Diff 失败：${err instanceof Error ? err.message : String(err)}`);
      }
    },
    [showToast],
  );

  const revertSessionFile = useCallback(
    async (sessionId: string, path: string): Promise<boolean> => {
      try {
        const res = await apiClient.revertSessionFile(sessionId, path);
        setDiffBySession((prev) => ({ ...prev, [sessionId]: res.diff }));
        showToast(`已还原文件 ${path}`);
        return true;
      } catch (err) {
        showToast(`还原文件失败：${err instanceof Error ? err.message : String(err)}`);
        return false;
      }
    },
    [showToast],
  );

  const refreshArtifacts = useCallback(
    async (sessionId: string) => {
      try {
        const list = await apiClient.getSessionArtifacts(sessionId);
        setArtifactsBySession((prev) => ({ ...prev, [sessionId]: list }));
      } catch (err) {
        showToast(`拉取产物失败：${err instanceof Error ? err.message : String(err)}`);
      }
    },
    [showToast],
  );

  const createArtifact = useCallback(
    async (sessionId: string, req: CreateArtifactRequest): Promise<Artifact | null> => {
      try {
        const created = await apiClient.createArtifact(sessionId, req);
        setArtifactsBySession((prev) => {
          const list = prev[sessionId] ?? [];
          if (list.some((a) => a.id === created.id)) return prev;
          return { ...prev, [sessionId]: [...list, created] };
        });
        showToast('已添加产物记录');
        return created;
      } catch (err) {
        showToast(`添加产物失败：${err instanceof Error ? err.message : String(err)}`);
        return null;
      }
    },
    [showToast],
  );

  const updateArtifact = useCallback(
    async (artifactId: number, req: UpdateArtifactRequest): Promise<Artifact | null> => {
      try {
        const updated = await apiClient.updateArtifact(artifactId, req);
        setArtifactsBySession((prev) => {
          const list = prev[updated.session_id] ?? [];
          const idx = list.findIndex((a) => a.id === updated.id);
          if (idx < 0) {
            return { ...prev, [updated.session_id]: [...list, updated] };
          }
          const next = [...list];
          next[idx] = updated;
          return { ...prev, [updated.session_id]: next };
        });
        showToast('已更新产物');
        return updated;
      } catch (err) {
        showToast(`更新产物失败：${err instanceof Error ? err.message : String(err)}`);
        return null;
      }
    },
    [showToast],
  );

  const deleteArtifact = useCallback(
    async (sessionId: string, artifactId: number): Promise<boolean> => {
      try {
        await apiClient.deleteArtifact(artifactId);
        setArtifactsBySession((prev) => {
          const list = prev[sessionId];
          if (!list) return prev;
          return { ...prev, [sessionId]: list.filter((a) => a.id !== artifactId) };
        });
        showToast('已删除产物');
        return true;
      } catch (err) {
        showToast(`删除产物失败：${err instanceof Error ? err.message : String(err)}`);
        return false;
      }
    },
    [showToast],
  );

  const openFilePreview = useCallback(
    async (sessionId: string, path: string) => {
      try {
        const res = await apiClient.readSessionFile(sessionId, path);
        setFilePreview({ path: res.path, content: res.content, truncated: res.truncated });
      } catch (err) {
        showToast(`读取文件失败：${err instanceof Error ? err.message : String(err)}`);
      }
    },
    [showToast],
  );

  const activeProject = useMemo(
    () => projects.find((p) => p.id === activeProjectId) ?? null,
    [projects, activeProjectId],
  );

  const activeSession = useMemo(
    () => sessions.find((s) => s.id === activeSessionId) ?? null,
    [sessions, activeSessionId],
  );

  const pendingNeedsYouCount = useMemo(
    () => needsYou.filter((n) => n.status === 'pending').length,
    [needsYou],
  );

  const value: RelayContextValue = {
    projects,
    activeProjectId,
    activeProject,
    remoteHosts,
    probeResultsByHostId,
    sessions,
    activeSessionId,
    activeSession,
    eventsBySession,
    needsYou,
    pendingNeedsYouCount,
    artifactsBySession,
    diffBySession,
    subscribeTerminal,
    insights,
    health,
    loading,
    loadError,
    sseStatus,
    lastTaskSse,
    lastTrainSse,
    useMock,
    toggleMockMode,
    activePage,
    setActivePage,
    sidebarFolded,
    setSidebarFolded,
    mobileMenuOpen,
    setMobileMenuOpen,
    inspectorHidden,
    setInspectorHidden,
    inspectorTab,
    setInspectorTab,
    terminalOpen,
    setTerminalOpen,
    projectModalOpen,
    setProjectModalOpen,
    newSessionModalOpen,
    setNewSessionModalOpen,
    newSessionPresetGroup,
    openNewSessionModal,
    budgetModalOpen,
    setBudgetModalOpen,
    filePreview,
    setFilePreview,
    expandedDiff,
    setExpandedDiff,
    composerDraftSeed,
    insertIntoComposer,
    promptDialog,
    setPromptDialog,
    openPromptDialog,
    toast,
    showToast,
    notifPermission,
    requestDesktopNotification,
    refreshAll,
    refreshRemoteHosts,
    addRemoteHost,
    editRemoteHost,
    removeRemoteHost,
    testRemoteHost,
    installRemoteHooks,
    installProjectHooks,
    updateProjectInStore,
    selectProject,
    createProject,
    updateProject,
    deleteProject,
    updateDailyBudget,
    selectSession,
    createSession,
    updateSession,
    deleteSession,
    forkSession,
    rollbackSession,
    renameSessionGroup,
    sendMessage,
    abortSession,
    sendTerminalInput,
    resizeTerminal,

    resolveNeedsYou,
    refreshDiff,
    revertSessionFile,
    refreshArtifacts,
    createArtifact,
    updateArtifact,
    deleteArtifact,
    openFilePreview,
  };

  return <RelayContext.Provider value={value}>{children}</RelayContext.Provider>;
}

export function useRelay(): RelayContextValue {
  const ctx = useContext(RelayContext);
  if (!ctx) throw new Error('useRelay must be used within RelayProvider');
  return ctx;
}
