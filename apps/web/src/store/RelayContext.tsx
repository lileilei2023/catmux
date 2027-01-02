import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type ReactNode,
  type SetStateAction,
} from 'react';
import { SOURCE_LABEL, rootOf, type Item } from '@relay/shared';
import type {
  Artifact,
  ChatTab,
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
  RollbackSessionRequest,
  RollbackSessionResponse,
  Session,
  SessionDiffResponse,
  SessionEvent,
  SseEnvelope,
  HomeEntry,
  Run,
  Train,
  UpdateArtifactRequest,
  UpdateProjectRequest,
  UpdateRemoteHostRequest,
  UpdateSessionRequest,
  FlowMode,
} from '@relay/shared';
import { readTerminalPreference, saveTerminalPreference } from '../utils/terminal-preference';
import { stepTo, type Detail } from '../utils/trail';
import { apiClient, type FileScope, type SseConnectionState } from '../api/client';
import { answerMenu as postMenuAnswer, getHome, getSuggestions, listSessionRuns } from '../api/flowApi';
import { errorText } from '../api/request';
import { addTab, listTabs, setTabUrl } from '../api/tabsApi';
import { showTab, split } from './tabView';
import { onceStore } from '../utils/attention';
import { fromDeletedSession, fromDeletedTask, homeSnapshots, withoutNeeds } from '../utils/home';
import type { AgentLimits, GitState } from '@relay/shared';
import { useAttention } from './useAttention';
import { useStatus } from './useStatus';
import { getHostStatus } from '../api/statusApi';

export type PageKey = 'work' | 'home' | 'schedule' | 'settings';
export type SettingsTab = 'project' | 'pipelines' | 'runners' | 'chat' | 'usage';
export type InspectorTab = 'progress' | 'files' | 'history' | 'diff' | 'tests' | 'art';

export interface PoolDraft {
  key: string;
  groups: { key: number; items: Pick<Item, 'id' | 'number'>[]; text: string }[];
}

export function poolDraftText(items: Item[]): string {
  return items.flatMap(item => [
    `- #${item.number} ${item.title}（${item.priority} · ${SOURCE_LABEL[item.source]}${item.issue_number ? ` #${item.issue_number}` : ''}）`,
    ...(item.issue_url ? [`  Issue: ${item.issue_url}`] : []),
    ...(item.session_id ? [`  来源对话: ${item.session_id}`] : []),
    ...item.accept.map(criterion => `  - 验收：${criterion}`),
  ]).join('\n');
}

/** The place in a chat to show: a tool call, or whatever was said around a moment. */
export interface ChatAnchor {
  sessionId: string;
  at: number;
  toolUseId?: string | null;
}

export interface FilePreviewModalData {
  path: string;
  content: string;
  truncated?: boolean;
  raw_url?: string;
  /** Where it was opened from; links inside it lead to files of the same place. */
  scope: FileScope;
  id: string;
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
  sessions: Session[];
  activeSessionId: string | null;
  activeSession: Session | null;
  eventsBySession: Record<string, SessionEvent[]>;
  needsYou: NeedsYouItem[];
  pendingNeedsYouCount: number;
  artifactsBySession: Record<string, Artifact[]>;
  diffBySession: Record<string, SessionDiffResponse>;
  subscribeTerminal: (fn: TerminalListener) => () => void;
  /** What Claude suggests to say next, by chat. */
  suggestions: Record<string, string>;
  /** Terminals and web pages beside a chat; undefined until they were read. */
  tabsBySession: Record<string, ChatTab[] | undefined>;
  insights: InsightsToday | null;
  health: HealthResponse | null;
  loading: boolean;
  loadError: string | null;

  // Requirements, of all projects
  home: HomeEntry[];
  homeState: 'loading' | 'ready' | 'error';
  homeError: string | null;
  reloadHome: () => Promise<void>;
  /** Counts up whenever a lane, train, pull request, run or requirement changed. */
  flowVersion: number;
  pipelinesVersion: number;
  /** What the server sent back along with something else. */
  putProject: (project: Project) => void;
  /** Runs seen on the stream or loaded by a view. */
  runs: Record<string, Run>;
  mergeRuns: (list: Run[]) => void;
  loadSessionRuns: (sessionId: string) => Promise<void>;
  /** The requirement shown in place of the page, if any. */
  openItemId: string | null;
  openItem: (id: string) => void;
  /** The train shown in place of the page, if any. */
  openTrainId: string | null;
  openTrain: (id: string) => void;
  /** Goes back to the requirement or train this one was opened from, or to the page. */
  closeDetail: () => void;
  /** What closeDetail leads to; null for the page. */
  detailBehind: Detail['kind'] | null;
  /** The process of one run, shown on top of the page it was opened from. */
  openRunId: string | null;
  openRun: (id: string) => void;
  closeRun: () => void;
  /** Shows the process of a run beside the chat. */
  panelRunId: string | null;
  showRun: (id: string | null) => void;
  /** Requirements and trains opened beside the chat, the last one on top. */
  panelTrail: Detail[];
  setPanelTrail: Dispatch<SetStateAction<Detail[]>>;
  limits: AgentLimits[];
  gitBySession: Record<string, GitState>;
  gitByProject: Record<string, GitState>;
  refreshGit: (scope: 'sessions' | 'projects', id: string) => Promise<void>;
  /** An empty composer in a project; the first message makes the chat. */
  startChat: (projectId: string) => void;
  poolDraft: PoolDraft | null;
  draftPoolItems: (groups: string[][]) => boolean;
  dismissPoolDraft: (projectId: string, key: string) => void;
  retainPoolDraftGroups: (projectId: string, key: string, failedIds: string[]) => void;
  settingsTab: SettingsTab;
  openSettings: (tab: SettingsTab) => void;
  /** Chats with something new since they were last open. */
  sessionNews: Set<string>;
  chatAnchor: ChatAnchor | null;
  openChatAt: (anchor: ChatAnchor) => void;
  clearChatAnchor: () => void;

  sseStatus: SseConnectionState;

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
  /** Opens or closes the terminal of a chat: the active one unless sessionId names another. */
  setTerminalOpen: (v: boolean | ((p: boolean) => boolean), sessionId?: string) => void;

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
  addRemoteHost: (req: CreateRemoteHostRequest) => Promise<RemoteHost>;
  editRemoteHost: (id: string, req: UpdateRemoteHostRequest) => Promise<RemoteHost>;
  removeRemoteHost: (id: string) => Promise<void>;
  checkRemoteHost: (id: string) => Promise<RemoteHost>;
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
  answerMenu: (needId: string, index: number) => Promise<void>;
  refreshDiff: (sessionId: string) => Promise<void>;
  revertSessionFile: (sessionId: string, path: string) => Promise<boolean>;
  refreshArtifacts: (sessionId: string) => Promise<void>;
  createArtifact: (sessionId: string, req: CreateArtifactRequest) => Promise<Artifact | null>;
  updateArtifact: (artifactId: number, req: UpdateArtifactRequest) => Promise<Artifact | null>;
  deleteArtifact: (sessionId: string, artifactId: number) => Promise<boolean>;
  openFilePreview: (id: string, path: string, scope?: FileScope, root?: 'main', artifactId?: number) => Promise<void>;
  /** Opens a tab above a chat and brings it to the front; says so when that does not work. */
  openTab: (sessionId: string, kind: 'terminal' | 'browser', url?: string) => Promise<void>;
  /** The same for a file, by its path from the root of the workspace. One that is open already comes to the front. */
  openFileTab: (sessionId: string, path: string) => Promise<void>;
}

const RelayContext = createContext<RelayContextValue | null>(null);

type TerminalListener = (chunk: Extract<SseEnvelope, { type: 'terminal' }>['data']) => void;

function getNotifPermission(): NotificationPermission | 'unsupported' {
  if (typeof window === 'undefined' || !('Notification' in window)) return 'unsupported';
  return Notification.permission;
}

export function RelayProvider({ children }: { children: ReactNode }) {
  const [sseStatus, setSseStatus] = useState<SseConnectionState>('connecting');

  const [home, setHome] = useState<HomeEntry[]>([]);
  const [homeState, setHomeState] = useState<'loading' | 'ready' | 'error'>('loading');
  const [homeError, setHomeError] = useState<string | null>(null);
  const [flowVersion, setFlowVersion] = useState(0);
  const homeRequests = useRef(homeSnapshots()).current;
  const sessionRequests = useRef(homeSnapshots()).current;
  const invalidateHome = useCallback(() => {
    homeRequests.invalidate();
    setFlowVersion(v => v + 1);
  }, [homeRequests]);
  const [pipelinesVersion, setPipelinesVersion] = useState(0);
  const [runs, setRuns] = useState<Record<string, Run>>({});
  const [trail, setTrail] = useState<Detail[]>([]);
  const shown = trail.at(-1);
  const openItemId = shown?.kind === 'item' ? shown.id : null;
  const openTrainId = shown?.kind === 'train' ? shown.id : null;
  const [openRunId, setOpenRunId] = useState<string | null>(null);
  const [panelRunId, setPanelRunId] = useState<string | null>(null);
  const [panelTrail, setPanelTrail] = useState<Detail[]>([]);
  const [suggestions, setSuggestions] = useState<Record<string, string>>({});
  useEffect(() => {
    if (sseStatus === 'connected') getSuggestions().then(setSuggestions, () => {});
  }, [sseStatus]);
  const [settingsTab, setSettingsTab] = useState<SettingsTab>('project');
  const [chatAnchor, setChatAnchor] = useState<ChatAnchor | null>(null);

  const [projects, setProjects] = useState<Project[]>([]);
  const [activeProjectId, setActiveProjectId] = useState<string | null>(null);
  const [remoteHosts, setRemoteHosts] = useState<RemoteHost[]>([]);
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
  const [activePage, setPage] = useState<PageKey>('work');
  const setActivePage = useCallback((page: PageKey) => {
    setTrail([]);
    setOpenRunId(null);
    setPage(page);
  }, []);
  const [sidebarFolded, setSidebarFolded] = useState(false);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [inspectorHidden, setInspectorHidden] = useState<boolean>(
    () => typeof window !== 'undefined' && window.innerWidth <= 1060,
  );
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>('files');
  const [, renderTerminalPreference] = useState(0);
  const terminalChoices = useRef(new Map<string, boolean>());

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
  // The stream is opened once; it reaches the current handlers through these.
  const announceRef = useRef<(need: NeedsYouItem) => void>(() => {});
  const trainRef = useRef<(train: Train) => void>(() => {});
  const onceRef = useRef(onceStore('relay_announced', typeof window === 'undefined' ? null : window.localStorage));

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
        showToast('桌面通知已开启');
        new Notification('Saidone 桌面通知已就绪', {
          body: '需要你、卡住、发布结束时会提醒。',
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
        // An SSE update may finish materializing an image while this history request is in flight.
        const ready = new Map((prev[sessionId] ?? []).filter(e => e.kind === 'tool_result' && Array.isArray(e.payload.images)
          && e.payload.images.some(image => image?.url)).map(e => [e.id, e]));
        return { ...prev, [sessionId]: [...events.map(e => ready.get(e.id) ?? e), ...newer] };
      });
      setArtifactsBySession((prev) => ({ ...prev, [sessionId]: artifacts }));
      setDiffBySession((prev) => ({ ...prev, [sessionId]: diff }));
    } catch (err) {
      showToast(`加载会话详情失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }, [showToast]);

  const mergeRuns = useCallback((list: Run[]) => {
    if (list.length) setRuns(prev => ({ ...prev, ...Object.fromEntries(list.map(run => [run.id, run])) }));
  }, []);
  const runPushVersion = useRef(0);
  const lastRunPush = useRef(new Map<string, number>());
  const loadSessionRuns = useCallback(async (sessionId: string) => {
    const version = runPushVersion.current;
    const list = await listSessionRuns(sessionId);
    // An SSE update received while this request was in flight is newer.
    mergeRuns(list.filter(run => (lastRunPush.current.get(run.id) ?? 0) <= version));
  }, [mergeRuns]);
  useEffect(() => {
    if (activeSessionId) void loadSessionRuns(activeSessionId).catch(() => {});
  }, [activeSessionId, loadSessionRuns]);

  const refreshAll = useCallback(async () => {
    const sessionsCurrent = sessionRequests.request();
    const needsCurrent = homeRequests.snapshot();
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
      if (sessionsCurrent()) setSessions(sessionList);
      if (needsCurrent()) setNeedsYou(needsYouRes.items);
      setInsights(insightsRes);

      const nextProjectId =
        activeProjectId && projectList.some((p) => p.id === activeProjectId)
          ? activeProjectId
          : projectList[0]?.id ?? null;
      setActiveProjectId(nextProjectId);

      const knownSessions = sessionsCurrent() ? sessionList : sessionsRef.current;
      const projectSessions = nextProjectId
        ? knownSessions.filter((s) => s.project_id === nextProjectId)
        : knownSessions;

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
  }, [activeProjectId, activeSessionId, loadSessionDetails, homeRequests, sessionRequests]);

  useEffect(() => {
    void refreshAll();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const reloadHome = useCallback(async () => {
    const current = homeRequests.request();
    try {
      const [entries, needs] = await Promise.all([getHome(), apiClient.listNeedsYou()]);
      if (!current()) return;
      setNeedsYou(needs.items);
      for (const item of needs.items) if (item.status === 'pending') announceRef.current(item);
      setHome(entries);
      setHomeState('ready');
      setHomeError(null);
    } catch (err) {
      if (!current()) return;
      // Keep showing what is known; the next change tries again.
      setHomeState(prev => (prev === 'ready' ? prev : 'error'));
      setHomeError(errorText(err));
    }
  }, [homeRequests]);

  // One change often comes as several messages, so the list is read once they have settled.
  useEffect(() => {
    const timer = window.setTimeout(() => void reloadHome(), flowVersion ? 300 : 0);
    return () => window.clearTimeout(timer);
  }, [flowVersion, reloadHome]);

  const openDetail = useCallback((next: Detail) => {
    setTrail(prev => stepTo(prev, next));
    setOpenRunId(null);
    setMobileMenuOpen(false);
  }, []);
  const openItem = useCallback((id: string) => openDetail({ kind: 'item', id }), [openDetail]);
  const openTrain = useCallback((id: string) => openDetail({ kind: 'train', id }), [openDetail]);
  const closeDetail = useCallback(() => setTrail(prev => prev.slice(0, -1)), []);
  const openRun = useCallback((id: string) => setOpenRunId(id), []);
  const closeRun = useCallback(() => setOpenRunId(null), []);
  const showRun = useCallback((id: string | null) => {
    setPanelRunId(id);
    if (!id) return;
    setInspectorTab('progress');
    setInspectorHidden(false);
  }, []);
  useEffect(() => { setPanelRunId(null); setPanelTrail([]); }, [activeSessionId]);
  const startChat = useCallback((projectId: string) => {
    setActiveProjectId(projectId);
    setActiveSessionId(null);
    setActivePage('work');
    setMobileMenuOpen(false);
  }, [setActivePage]);
  // A pool draft is separate from any handwritten first message for this project.
  const [poolDrafts, setPoolDrafts] = useState<Record<string, PoolDraft>>({});
  const poolDraftSerial = useRef(0);
  const draftPoolItems = (groups: string[][]): boolean => {
    const byId = new Map(home.map(({ item }) => [item.id, item]));
    const selected = groups.map(group => group.map(id => byId.get(id)));
    const projectId = selected[0]?.[0]?.project_id;
    if (!projectId || selected.some(group => !group.length || group.some(item => item?.project_id !== projectId || item.status !== 'todo'))) {
      showToast('部分需求已不在需求池，请刷新后重选');
      return false;
    }
    if (poolDrafts[projectId]) {
      showToast('已有一份需求池草稿，已为你打开原草稿');
      startChat(projectId);
      return false;
    }
    const items = selected as Item[][];
    const draft = {
      key: `pool:${projectId}:${++poolDraftSerial.current}`,
      groups: items.map((group, key) => ({ key, items: group.map(({ id, number }) => ({ id, number })), text: poolDraftText(group) })),
    };
    setPoolDrafts(prev => ({ ...prev, [projectId]: prev[projectId] ?? draft }));
    startChat(projectId);
    return true;
  };
  const dismissPoolDraft = (projectId: string, key: string) => {
    setPoolDrafts(prev => {
      if (prev[projectId]?.key !== key) return prev;
      const next = { ...prev };
      delete next[projectId];
      return next;
    });
  };
  const retainPoolDraftGroups = (projectId: string, key: string, failedIds: string[]) => {
    setPoolDrafts(prev => {
      const current = prev[projectId];
      if (!current || current.key !== key) return prev;
      return { ...prev, [projectId]: { ...current, groups: current.groups.filter(g => g.items.some(item => failedIds.includes(item.id))) } };
    });
  };
  const { limits, gitBySession, gitByProject, refreshGit, onLimits, onGit } = useStatus({
    connected: sseStatus === 'connected', projects, activeProjectId, session: sessions.find(s => s.id === activeSessionId) ?? null,
  });

  const openSettings = useCallback((tab: SettingsTab) => {
    setSettingsTab(tab);
    setActivePage('settings');
  }, [setActivePage]);

  const [tabsBySession, setTabs] = useState<Record<string, ChatTab[] | undefined>>({});
  /** Tabs belong to the chat a side chat was opened next to. */
  const tabsOwner = useCallback((id: string) => { const list = sessionsRef.current; const chat = list.find(s => s.id === id); return chat ? rootOf(list, chat).id : id; }, []);
  const ownerId = activeSessionId && (() => { const chat = sessions.find(s => s.id === activeSessionId); return chat ? rootOf(sessions, chat).id : activeSessionId; })();
  useEffect(() => {
    if (!ownerId || sseStatus !== 'connected') return;
    let stale = false;
    listTabs(ownerId).then(list => { if (!stale) setTabs(prev => ({ ...prev, [ownerId]: list })); }, () => {});
    return () => { stale = true; };
  }, [ownerId, sseStatus]);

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
  }, [activeProjectId]);

  const terminalChoice = useCallback((id: string) => terminalChoices.current.get(id) ??
    readTerminalPreference(window.localStorage, id), []);
  const terminalOpen = !!activeSessionId && terminalChoice(activeSessionId);
  const setTerminalOpen = useCallback((v: boolean | ((p: boolean) => boolean), sessionId?: string) => {
    const id = sessionId ?? activeSessionIdRef.current;
    if (!id) return;
    const open = typeof v === 'function' ? v(terminalChoice(id)) : v;
    terminalChoices.current.set(id, open);
    saveTerminalPreference(window.localStorage, id, open);
    renderTerminalPreference(n => n + 1);
  }, [terminalChoice]);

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
    if (sseStatus === 'connected' && (prev === 'disconnected' || hadSseDisconnectRef.current)) {
      hadSseDisconnectRef.current = false;
      void (async () => {
        try {
          const current = sessionRequests.request();
          let sessionList = await apiClient.listSessions();
          if (!current()) {
            const retry = sessionRequests.request();
            sessionList = await apiClient.listSessions();
            if (!retry()) return;
          }
          setSessions(sessionList);
          const curActiveId = activeSessionIdRef.current;
          if (curActiveId && sessionList.some((s) => s.id === curActiveId)) {
            await Promise.all([loadSessionDetails(curActiveId), loadSessionRuns(curActiveId)]);
          }
        } catch {
          // Silent resync on reconnect
        }
      })();
    }
  }, [sseStatus, loadSessionDetails, loadSessionRuns, sessionRequests]);

  const forgetHomeSession = useCallback((id: string) => {
    const removed = (need: NeedsYouItem) => fromDeletedSession(need, id);
    setNeedsYou(prev => prev.filter(need => !removed(need)));
    setHome(prev => withoutNeeds(prev, removed));
  }, []);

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
        const { type, data } = env as { type: string; data: unknown };
        if (type === 'limits') return onLimits(data as AgentLimits);
        if (type === 'git') return onGit(data as Parameters<typeof onGit>[0]);
        switch (env.type) {
          case 'event': {
            const ev = env.data;
            setEventsBySession((prev) => {
              const list = prev[ev.session_id] ?? [];
              if (list.some((x) => x.id === ev.id)) {
                if (ev.kind !== 'tool_result' || !Array.isArray(ev.payload.images)) return prev;
                return { ...prev, [ev.session_id]: list.map(x => x.id === ev.id ? ev : x) };
              }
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
            sessionRequests.invalidate();
            const prevSession = sessionsRef.current.find((x) => x.id === s.id);
            if (!prevSession || prevSession.status !== s.status || prevSession.archived !== s.archived ||
                prevSession.active_subagents !== s.active_subagents || prevSession.task_id !== s.task_id ||
                prevSession.agent_cli !== s.agent_cli || prevSession.model !== s.model) invalidateHome();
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
            sessionRequests.invalidate();
            invalidateHome();
            const currentSessions = sessionsRef.current;
            const deletedSession = currentSessions.find((x) => x.id === deletedId);
            const remaining = currentSessions.filter((x) => x.id !== deletedId);
            setSessions((prev) => prev.filter((x) => x.id !== deletedId));
            forgetHomeSession(deletedId);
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
          case 'host_link': {
            const { hostId, online } = env.data;
            setRemoteHosts(prev => prev.map(h => h.id !== hostId ? h : online
              ? { ...h, status: 'online', last_seen_at: Date.now(), last_error: null }
              : { ...h, status: 'offline', last_error: '正在自动重连。对话仍在这台设备上继续，新消息会在连上后送达。' }));
            break;
          }
          case 'run':
            lastRunPush.current.set(env.data.id, ++runPushVersion.current);
            mergeRuns([env.data]);
            invalidateHome();
            break;
          case 'train':
            trainRef.current(env.data);
            invalidateHome();
            break;
          case 'task_deleted': {
            const taskId = env.data.id;
            const removed = (need: NeedsYouItem) => fromDeletedTask(need, taskId);
            setNeedsYou(prev => prev.filter(need => !removed(need)));
            setHome(prev => withoutNeeds(prev.filter(entry => entry.item.task_id !== taskId ||
              ['done', 'cancelled', 'ready'].includes(entry.item.status)), removed));
            invalidateHome();
            break;
          }
          case 'task':
          case 'item':
          case 'pull_request':
          // What shows a batch reads it again whenever this counts up.
          case 'batch':
            invalidateHome();
            break;
          case 'tab': {
            const tab = env.data;
            // A list that was not read yet comes whole.
            setTabs(({ [tab.session_id]: list, ...rest }) => ({ ...rest, [tab.session_id]: list
              && (list.some(t => t.id === tab.id) ? list.map(t => (t.id === tab.id ? tab : t)) : [...list, tab]) }));
            break;
          }
          case 'tab_closed': {
            const { id, sessionId } = env.data;
            setTabs(({ [sessionId]: list, ...rest }) => ({ ...rest, [sessionId]: list?.filter(t => t.id !== id) }));
            break;
          }
          case 'suggestion': {
            const { sessionId, text } = env.data;
            setSuggestions(({ [sessionId]: _, ...rest }) => (text === null ? rest : { ...rest, [sessionId]: text }));
            break;
          }
          case 'pipelines':
            setPipelinesVersion(v => v + 1);
            // Which one a project uses is on the project: a change made elsewhere shows without a reload.
            void apiClient.listProjects().then(setProjects, () => {});
            invalidateHome();
            break;
          case 'needs_you': {
            const item = env.data;
            setNeedsYou((prev) => {
              const idx = prev.findIndex((x) => x.id === item.id);
              if (idx < 0) return [item, ...prev];
              const next = [...prev];
              next[idx] = item;
              return next;
            });
            invalidateHome();
            if (item.status === 'pending') announceRef.current(item);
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
      (status) => {
        setSseStatus(status);
        if (status === 'connected') invalidateHome();
        else if (status === 'disconnected') {
          homeRequests.invalidate();
          sessionRequests.invalidate();
        }
      },
    );
    return disconnect;
  }, [scheduleDiffRefresh, leaveArchived, mergeRuns, onLimits, onGit, forgetHomeSession, invalidateHome, homeRequests, sessionRequests]);

  // The other keys are in utils/shortcuts.ts.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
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
  }, []);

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

  /** Whether a device answers now; the list then shows it everywhere. */
  const checkRemoteHost = useCallback(async (id: string): Promise<RemoteHost> => {
    const now = await getHostStatus(id);
    setRemoteHosts((prev) => prev.map((h) => (h.id === now.id ? now : h)));
    return now;
  }, []);

  const removeRemoteHost = useCallback(
    async (id: string): Promise<void> => {
      const target = remoteHosts.find((h) => h.id === id);
      await apiClient.deleteRemoteHost(id);
      setRemoteHosts((prev) => prev.filter((h) => h.id !== id));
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

  const putProject = useCallback((project: Project) => setProjects(prev => prev.map(p => (p.id === project.id ? project : p))), []);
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
    [sessions, loadSessionDetails, setActivePage],
  );

  const openChatAt = useCallback((anchor: ChatAnchor) => {
    selectSession(anchor.sessionId, true);
    setChatAnchor(anchor);
  }, [selectSession]);
  const clearChatAnchor = useCallback(() => setChatAnchor(null), []);

  const { news: sessionNews, announce, trainChanged } = useAttention({
    sessions, needsYou, activeSessionId: activePage === 'work' && !shown && !openRunId ? activeSessionId : null,
    openSession: selectSession, openHome: () => setActivePage('home'), openTrain, showToast, once: onceRef.current,
  });
  announceRef.current = announce;
  trainRef.current = trainChanged;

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

        sessionRequests.invalidate();
        invalidateHome();
        setSessions((prev) => prev.filter((s) => s.id !== sessionId));
        forgetHomeSession(sessionId);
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
    [showToast, forgetHomeSession, invalidateHome, sessionRequests],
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
        invalidateHome();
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
    [showToast, invalidateHome],
  );

  const answerMenu = useCallback(async (needId: string, index: number) => {
    const updated = await postMenuAnswer(needId, index);
    if (updated?.id) {
      setNeedsYou(prev => prev.map(x => (x.id === updated.id ? updated : x)));
      invalidateHome();
    }
  }, [invalidateHome]);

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

  const addTabTo = useCallback(async (from: string, kind: ChatTab['kind'], path?: string) => {
    const sessionId = tabsOwner(from);
    const tab = await addTab(sessionId, { kind, path });
    // The stream may be behind, and the tab is to be seen at once.
    setTabs(({ [sessionId]: list, ...rest }) => ({ ...rest, [sessionId]: list && (list.some(t => t.id === tab.id) ? list : [...list, tab]) }));
    showTab(sessionId, tab.id);
    return tab;
  }, [tabsOwner]);
  const openTab = useCallback(async (sessionId: string, kind: 'terminal' | 'browser', url?: string) => {
    try {
      const tab = await addTabTo(sessionId, kind);
      if (url) await setTabUrl(tab.id, url);
    } catch (err) { showToast(errorText(err)); }
  }, [addTabTo, showToast]);

  /** A chat is next to a tab right now, so a file has its place there. */
  const besideRef = useRef<(id: string) => boolean>(() => false);
  besideRef.current = id => split.shown === tabsOwner(id) && activeSessionId === id && activePage === 'work' && !trail.length && !openRunId;
  const openFilePreview = useCallback(
    async (id: string, path: string, scope: FileScope = 'sessions', root?: 'main', artifactId?: number) => {
      try {
        const file = artifactId === undefined ? await apiClient.readFile(scope, id, path, root) : await apiClient.readArtifactFile(id, artifactId);
        // One from the main checkout or outside the workspace has no tab.
        if (scope === 'sessions' && !root && artifactId === undefined && besideRef.current(id) && !file.raw_url?.includes('/raw/main/')
          && await addTabTo(id, 'file', path.startsWith('/') ? path : file.path).then(() => true, () => false)) return;
        setFilePreview({ ...file, scope, id });
      } catch (err) {
        showToast(`读取文件失败：${err instanceof Error ? err.message : String(err)}`);
      }
    },
    [showToast, addTabTo],
  );
  const openFileTab = useCallback(async (sessionId: string, path: string) => {
    // Nothing can be opened above an archived chat, but its files can still be read.
    if (sessionsRef.current.find(s => s.id === sessionId)?.archived) return openFilePreview(sessionId, path);
    try { await addTabTo(sessionId, 'file', path); } catch (err) { showToast(errorText(err)); }
  }, [addTabTo, openFilePreview, showToast]);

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
    sessions,
    activeSessionId,
    activeSession,
    eventsBySession,
    needsYou,
    pendingNeedsYouCount,
    artifactsBySession,
    diffBySession,
    subscribeTerminal,
    suggestions,
    tabsBySession,
    insights,
    health,
    loading,
    loadError,
    sseStatus,
    home,
    homeState,
    homeError,
    reloadHome,
    flowVersion,
    pipelinesVersion,
    putProject,
    runs,
    mergeRuns,
    loadSessionRuns,
    openItemId,
    openItem,
    openTrainId,
    openTrain,
    closeDetail,
    detailBehind: trail.at(-2)?.kind ?? null,
    openRunId,
    openRun,
    closeRun,
    panelRunId,
    showRun,
    panelTrail,
    setPanelTrail,
    limits,
    gitBySession,
    gitByProject,
    refreshGit,
    startChat,
    poolDraft: !activeSessionId && activeProjectId ? poolDrafts[activeProjectId] ?? null : null,
    draftPoolItems,
    dismissPoolDraft,
    retainPoolDraftGroups,
    settingsTab,
    openSettings,
    sessionNews,
    chatAnchor,
    openChatAt,
    clearChatAnchor,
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
    addRemoteHost,
    editRemoteHost,
    removeRemoteHost,
    checkRemoteHost,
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
    answerMenu,
    refreshDiff,
    revertSessionFile,
    refreshArtifacts,
    createArtifact,
    updateArtifact,
    deleteArtifact,
    openFilePreview,
    openTab,
    openFileTab,
  };

  return <RelayContext.Provider value={value}>{children}</RelayContext.Provider>;
}

/** Requirements, trains and runs opened from inside show up beside the chat instead of replacing the page. */
export function BesideChat({ children }: { children: ReactNode }) {
  const relay = useRelay();
  const { panelTrail, setPanelTrail, showRun } = relay;
  const open = (next: Detail) => { showRun(null); setPanelTrail(prev => stepTo(prev, next)); };
  return <RelayContext.Provider value={{
    ...relay,
    openItem: id => open({ kind: 'item', id }),
    openTrain: id => open({ kind: 'train', id }),
    closeDetail: () => setPanelTrail(prev => prev.slice(0, -1)),
    detailBehind: panelTrail.at(-2)?.kind ?? null,
    openRun: showRun,
  }}>{children}</RelayContext.Provider>;
}

export function useRelay(): RelayContextValue {
  const ctx = useContext(RelayContext);
  if (!ctx) throw new Error('useRelay must be used within RelayProvider');
  return ctx;
}
