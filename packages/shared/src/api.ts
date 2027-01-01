// ============================================================================
// Relay Frozen REST API DTO Contracts (Wave 0 Baseline — v2.0)
// ============================================================================

import type {
  AgentCli,
  AgentLimits,
  Artifact,
  ArtifactKind,
  EffortLevel,
  GateReport,
  InsightsToday,
  MissedPolicy,
  NeedsYouItem,
  NeedsYouStatus,
  PermissionMode,
  Project,
  ProjectConfig,
  RemoteHost,
  RunnerMode,
  Schedule,
  Session,
  SessionEvent,
  Task,
  TaskExecMode,
  TaskStatus,
  Train,
  WorkflowTemplate,
} from './types.js';
import type { NeedsYouResolution } from './runner.js';
import type { FlowMode } from './flow.js';

/** Manually submitted pool requirements, not a request to register new ones. */
export interface PoolLaunchChoice {
  agent_cli: AgentCli;
  model: string | null;
  effort: EffortLevel;
  fast_mode: boolean;
  permission_mode: PermissionMode;
  /** For this launch only; otherwise the project's. */
  pipeline_id?: string | null;
}

export interface PoolLaunchRequest {
  groups: Array<{ ids: string[]; prompt: string }>;
  launch: PoolLaunchChoice;
}

export interface PoolLaunchResponse {
  tasks: Task[];
  sessions: Session[];
  failed: Array<{ ids: string[]; error: string; code?: string }>;
  problems?: string[];
}

// ---- Health & Runners ----

export interface RunnerInfo {
  mode: RunnerMode;
  name: string;
  available: boolean;
  supportsUnattended: boolean;
  complianceLabel: string;
  reason?: string;
}

export interface HealthResponse {
  ok: true;
  version: string;
  pid: number;
  startedAt: number;
  /** Name of the machine Relay runs on. */
  hostname: string;
  runners: RunnerInfo[];
  hookEndpoint: string;
}

// ---- Projects ----

export interface CreateProjectRequest {
  name: string;
  cwd: string;
  remote_host_id?: string | null;
  workflow_template?: WorkflowTemplate;
  default_base_branch?: string;
  pr_target_branch?: string;
  config?: ProjectConfig;
}

export interface UpdateProjectRequest {
  pipeline_id?: string | null;
  name?: string;
  remote_host_id?: string | null;
  workflow_template?: WorkflowTemplate;
  default_base_branch?: string;
  pr_target_branch?: string;
  config?: ProjectConfig;
}

// ---- Remote SSH Hosts (Wave 4) ----

export interface CreateRemoteHostRequest {
  name: string;
  host: string;
  port?: number;
  username: string;
  identity_file?: string | null;
  proxy_jump?: string | null;
  default_cwd?: string | null;
  claude_bin?: string;
  codex_bin?: string;
  agy_bin?: string;
  default_agent?: AgentCli;
}

export interface UpdateRemoteHostRequest {
  name?: string;
  host?: string;
  port?: number;
  username?: string;
  identity_file?: string | null;
  proxy_jump?: string | null;
  default_cwd?: string | null;
  claude_bin?: string;
  codex_bin?: string;
  agy_bin?: string;
  default_agent?: AgentCli;
}

export interface RemoteHostProbeResult {
  hostId: string;
  reachable: boolean;
  latencyMs: number;
  hostname?: string;
  os?: string;
  claudeVersion?: string | null;
  codexVersion?: string | null;
  agyVersion?: string | null;
  gitVersion?: string | null;
  defaultCwdExists?: boolean;
  error?: string;
  checkedAt: number;
}

// ---- Sessions ----

export interface CreateSessionRequest {
  project_id: string;
  task_id?: string | null;
  remote_host_id?: string | null;
  runner_mode?: RunnerMode;
  agent_cli?: AgentCli;
  model?: string | null;
  /** Don't start with a CLI's fallback if this model is no longer available. */
  require_selected_model?: boolean;
  effort?: EffortLevel;
  fast_mode?: boolean;
  permission_mode?: PermissionMode;
  group_name?: string | null;
  pinned?: boolean;
  title?: string;
  prompt?: string;
  cwd?: string;
  claude_session_id?: string;
  /** Let the agent split requirements in `prompt` and board them. */
  flow?: FlowMode;
  parent_session_id?: string;
  /** Sent out from this chat: listed under it in the side bar. */
  origin_session_id?: string;
  /** Open it as a tab next to origin_session_id, or next to the chat that one is a tab of. */
  side?: boolean;
  /** Must be true to override cold-cache Fork warning. */
  confirmColdFork?: boolean;
  cols?: number;
  rows?: number;
}

export interface CreateSessionResponse {
  session?: Session;
  cacheExpiredWarning?: boolean;
  message?: string;
  /** Forked from a user message: its text, which the new chat does not contain. */
  restoredPrompt?: string;
}

export interface UpdateSessionRequest {
  title?: string;
  group_name?: string | null;
  pinned?: boolean;
  archived?: boolean;
  permission_mode?: PermissionMode;
  agent_cli?: AgentCli;
  model?: string | null;
  effort?: EffortLevel;
  fast_mode?: boolean;
  /** Put under this chat in the side bar; null takes it back to the top. */
  origin_session_id?: string | null;
}

export interface ForkSessionRequest {
  title?: string;
  from_event_id?: number;
  group_name?: string | null;
  confirmColdFork?: boolean;
  agent_cli?: AgentCli;
  model?: string | null;
  effort?: EffortLevel;
  fast_mode?: boolean;
  permission_mode?: PermissionMode;
}

export interface RollbackSessionRequest {
  /** Roll back to (and keeping) this event id, or if pointing at a user event, roll back to right before it so user can re-edit. */
  to_event_id?: number;
  /** Roll back the last N user turns when to_event_id is omitted (default 1). */
  steps?: number;
  /** Also put away uncommitted changes in a git stash. Only for a lane's own worktree, never the main checkout. */
  revert_git?: boolean;
}

export interface RollbackSessionResponse {
  ok: true;
  session: Session;
  removedEventsCount: number;
  revertedGit: boolean;
  /** Commit of the git stash that holds the changes put away. */
  stash?: string | null;
  restoredPrompt?: string | null;
  events: SessionEvent[];
}

export interface RenameSessionGroupRequest {
  project_id: string;
  old_group: string;
  /** Pass null or empty string to ungroup all sessions in old_group. */
  new_group: string | null;
}

export interface RevertFileRequest {
  path: string;
}

export interface RevertFileResponse {
  ok: true;
  path: string;
  diff: SessionDiffResponse;
}

export interface CreateArtifactRequest {
  kind: ArtifactKind;
  path_or_ref: string;
  summary?: string | null;
  meta?: Record<string, unknown>;
}

export interface UpdateArtifactRequest {
  path_or_ref?: string;
  summary?: string | null;
  meta?: Record<string, unknown>;
}

export interface SendMessageRequest {
  flow?: FlowMode;
  text: string;
}

export interface TerminalInputRequest {
  data: string;
}

export interface TerminalResizeRequest {
  cols: number;
  rows: number;
}

export interface EventsQueryResponse {
  sessionId: string;
  events: SessionEvent[];
}

// ---- Needs You ----

export interface NeedsYouListResponse {
  items: NeedsYouItem[];
  pendingCount: number;
}

export interface ResolveNeedsYouRequest {
  /** Short for a resolution that picks a menu option: its index. */
  answer?: string;
  resolution: NeedsYouResolution;
  status?: Extract<NeedsYouStatus, 'resolved' | 'dismissed'>;
}

// ---- Artifacts & Git ----

export interface DiffFile {
  path: string;
  status: 'added' | 'modified' | 'deleted' | 'renamed';
  additions: number;
  deletions: number;
  patch: string;
}

export interface SessionDiffResponse {
  sessionId: string;
  branch?: string;
  baseRef?: string;
  files: DiffFile[];
  totalAdditions: number;
  totalDeletions: number;
}

export interface ReadFileResponse {
  path: string;
  /** Empty for pictures, which are shown from raw_url. */
  content: string;
  truncated?: boolean;
  /** Where a page, a picture or a Markdown file is served as it is, for the preview. */
  raw_url?: string;
}

export interface ArtifactsListResponse {
  sessionId: string;
  artifacts: Artifact[];
}

// ---- Tasks (Wave 2/3 frozen DTOs) ----

export interface CreateTaskRequest {
  context?: Task['context'];
  status?: TaskStatus;
  project_id: string;
  train_id?: string | null;
  parent_task_id?: string | null;
  github_issue_num?: number | null;
  title: string;
  description: string;
  acceptance?: string[];
  depends_on?: string[];
  priority?: 1 | 2 | 3;
  exec_mode?: TaskExecMode;
  runner_mode?: RunnerMode;
  budget_usd?: number;
  max_turns?: number;
}

export interface BatchCreateTasksRequest {
  project_id: string;
  train_id?: string | null;
  tasks: Array<Omit<CreateTaskRequest, 'project_id' | 'train_id'> & { temp_id?: string }>;
}

export interface ImportIssuesRequest {
  project_id: string;
  train_id?: string | null;
  label?: string;
  limit?: number;
}

export interface DecomposeTasksRequest {
  project_id: string;
  session_id?: string;
  brief: string;
}

export interface UpdateTaskRequest {
  title?: string;
  description?: string;
  acceptance?: string[];
  depends_on?: string[];
  priority?: 1 | 2 | 3;
  exec_mode?: TaskExecMode;
  runner_mode?: RunnerMode;
  status?: TaskStatus;
  train_id?: string | null;
  budget_usd?: number;
  max_turns?: number;
}

export interface DecomposeDraftTask {
  tempId: string;
  title: string;
  description: string;
  acceptance: string[];
  dependsOnTempIds: string[];
  priority: 1 | 2 | 3;
  exec_mode: TaskExecMode;
  needsClarification?: boolean;
  clarificationQuestion?: string;
}

export interface DecomposeTasksResponse {
  drafts: DecomposeDraftTask[];
  hasCycle: boolean;
  clarificationsCreated: number;
}

// ---- Trains (Wave 2 frozen DTOs) ----

export interface CreateTrainRequest {
  project_id: string;
  name?: string;
  base_branch?: string;
}

export interface BoardTrainResult {
  ok: boolean;
  ejected: boolean;
  train: Train;
  task: Task;
  gateReport?: GateReport;
  reason?: string;
}

export interface PublishTrainPrResult {
  train: Train;
  prUrl: string;
  alreadyExisted: boolean;
  boardedTaskIds: string[];
  closedIssues: number[];
}

export interface SyncTrainPrResult {
  train: Train;
  ciStatus: Train['ci_status'];
  trustedComments: Array<{
    author: string;
    body: string;
    createdAt: string;
    url?: string;
  }>;
  ignoredUntrustedCount: number;
}

// ---- Schedules (Wave 3 frozen DTOs) ----

export interface ScheduleDryRunResult {
  scheduleId: string;
  wouldRunTaskIds: string[];
  blockedReason?: string;
  dailySpentUsd: number;
  dailyBudgetUsd: number;
  checkedAt: number;
}

export interface CreateScheduleRequest {
  project_id: string;
  name: string;
  cron_expr: string;
  timezone?: string;
  missed_policy?: MissedPolicy;
  max_tasks_run?: number;
  auto_draft_pr?: boolean;
  enabled?: boolean;
}

export interface UpdateScheduleRequest {
  name?: string;
  cron_expr?: string;
  timezone?: string;
  missed_policy?: MissedPolicy;
  max_tasks_run?: number;
  auto_draft_pr?: boolean;
  enabled?: boolean;
}

// ---- Common Responses ----

export interface ListResponse<T> {
  items: T[];
}

export type ProjectsListResponse = ListResponse<Project>;
export type RemoteHostsListResponse = ListResponse<RemoteHost>;
export type SessionsListResponse = ListResponse<Session>;
export type TasksListResponse = ListResponse<Task>;
export type TrainsListResponse = ListResponse<Train>;
export type SchedulesListResponse = ListResponse<Schedule>;
export type InsightsResponse = InsightsToday;
export interface LimitsResponse { limits: AgentLimits[] }

/** For all projects and chats. */
export interface RelaySettings {
  /** Let Claude Code suggest the next message after each turn. */
  prompt_suggestions: boolean;
  /** Compact a large chat by itself once a batch is finished, or before its cache expires. */
  auto_compact: boolean;
}
/** By session id. */
export interface SuggestionsResponse { suggestions: Record<string, string> }
