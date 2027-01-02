// ============================================================================
// Relay Frozen Domain Types & Constants (Wave 0 Baseline — v2.0)
// ============================================================================

import type { LaneEffort, LaneModelChoice } from './lane-model.js';
export const RELAY_SERVER_HOST = '127.0.0.1';
export const RELAY_SERVER_PORT = 48740;
export const RELAY_WEB_PORT = 5173;

export const DEFAULT_DAILY_BUDGET_USD = 12;
export const DEFAULT_TASK_BUDGET_USD = 1.5;
export const DEFAULT_TASK_MAX_TURNS = 25;
export const MAX_STRIKE_RETRIES = 1;
export const MAX_PR_FIX_ATTEMPTS = 2;
export const DEFAULT_TOOL_TIMEOUT_MS = 180_000;

export const CACHE_TTL_5M_SEC = 300;
export const CACHE_TTL_1H_SEC = 3600;

// ---- Enumerations ----

export type WorkflowTemplate = 'train' | 'direct_pr' | 'custom';
export type RunnerMode = 'native' | 'api_sdk';

export type SessionStatus =
  | 'idle'
  | 'running'
  | 'needs_you'
  | 'done'
  | 'error'
  | 'interrupted';

export type EventKind =
  | 'user'
  | 'assistant'
  | 'thinking'
  | 'tool_use'
  | 'tool_result'
  | 'subagent'
  | 'usage'
  | 'gate'
  | 'system';

export type NeedsYouKind = 'permission' | 'question' | 'blocked' | 'review';
export type NeedsYouStatus = 'pending' | 'resolved' | 'dismissed';

export type ArtifactKind =
  | 'plan'
  | 'file_edit'
  | 'file_create'
  | 'diff'
  | 'gate_report'
  | 'doc'
  | 'pr';

export type TaskExecMode = 'subagent' | 'worktree';

export type TaskStatus =
  | 'backlog'
  | 'ready'
  | 'running'
  | 'verifying'
  | 'repairing'
  | 'needs_you'
  | 'frozen'
  | 'boarded'
  | 'pr_ready'
  | 'done'
  | 'interrupted'
  | 'blocked_by_dep';

export type TrainStatus = 'open' | 'verifying' | 'pr_open' | 'merged' | 'aborted';
export type TrainCiStatus = 'unknown' | 'pending' | 'pass' | 'fail';
export type MissedPolicy = 'skip' | 'run_once';

export type GateCheckId = 'scope' | 'static_anti_gaming' | 'typecheck' | 'test';
export type GateCheckStatus = 'pass' | 'fail' | 'skipped';
export type RemoteHostStatus = 'unknown' | 'online' | 'offline' | 'error';
export type AgentCli = 'claude' | 'codex' | 'agy' | 'custom';
export type EffortLevel = 'default' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
/** From least to most. */
export const EFFORT_ORDER: EffortLevel[] = ['low', 'medium', 'high', 'xhigh', 'max'];
export type PermissionMode = 'ask' | 'accept_edits' | 'auto' | 'full_access';

export interface AgentPermissionOption {
  mode: PermissionMode;
  label: string;
  description: string;
  cliHint: string;
  danger?: boolean;
}

export const AGENT_PERMISSION_CATALOG: Record<AgentCli, AgentPermissionOption[]> = {
  claude: [
    {
      mode: 'ask',
      label: '请求批准',
      description: '文件修改与命令执行均需人工确认',
      cliHint: '--permission-mode manual',
    },
    {
      mode: 'accept_edits',
      label: '接受编辑',
      description: '自动应用工作区文件编辑，Shell 命令仍询问',
      cliHint: '--permission-mode acceptEdits',
    },
    {
      mode: 'auto',
      label: '替我批准',
      description: '安全分类器自动审批常规操作，高风险仍拦截',
      cliHint: '--permission-mode auto',
    },
    {
      mode: 'full_access',
      label: '完全访问',
      description: '跳过所有权限确认与检查（仅建议在隔离环境使用）',
      cliHint: '--dangerously-skip-permissions',
      danger: true,
    },
  ],
  codex: [
    {
      mode: 'ask',
      label: '请求批准',
      description: '工作区沙箱，按需请求人工审批',
      cliHint: '-a on-request -s workspace-write',
    },
    {
      mode: 'accept_edits',
      label: '接受编辑',
      description: '工作区沙箱内自动写入文件与运行命令',
      cliHint: '-a never -s workspace-write',
    },
    {
      mode: 'auto',
      label: '替我批准',
      description: 'Codex 自动审核审批请求并保持工作区沙箱',
      cliHint: '--approve-for-me',
    },
    {
      mode: 'full_access',
      label: '完全访问',
      description: '跳过所有审批提示与沙箱隔离（高风险）',
      cliHint: '--dangerously-bypass-approvals-and-sandbox',
      danger: true,
    },
  ],
  agy: [
    {
      mode: 'ask',
      label: '请求批准',
      description: '启用终端沙箱限制，高风险操作需确认',
      cliHint: '--sandbox',
    },
    {
      mode: 'accept_edits',
      label: '接受编辑',
      description: '自动接受工作区文件修改',
      cliHint: '--mode accept-edits',
    },
    {
      mode: 'auto',
      label: '替我批准',
      description: 'Antigravity 自动审批执行模式',
      cliHint: '--mode auto',
    },
    {
      mode: 'full_access',
      label: '完全访问',
      description: '跳过所有工具权限提示直接执行（高风险）',
      cliHint: '--dangerously-skip-permissions',
      danger: true,
    },
  ],
  custom: [
    {
      mode: 'ask',
      label: '请求批准',
      description: '遵循自定义 CLI 默认权限策略',
      cliHint: '默认安全模式',
    },
    {
      mode: 'full_access',
      label: '完全访问',
      description: '标记完全访问（由自定义命令参数自行控制）',
      cliHint: '自定义完全访问',
      danger: true,
    },
  ],
};

export function getPermissionOptionsForAgent(agent: AgentCli = 'claude'): AgentPermissionOption[] {
  return AGENT_PERMISSION_CATALOG[agent] ?? AGENT_PERMISSION_CATALOG.claude;
}

export function normalizePermissionModeForAgent(
  agent: AgentCli = 'claude',
  mode?: PermissionMode | null,
): PermissionMode {
  const options = getPermissionOptionsForAgent(agent);
  if (mode && options.some((opt) => opt.mode === mode)) {
    return mode;
  }
  if (mode === 'full_access' && options.some((opt) => opt.mode === 'full_access')) {
    return 'full_access';
  }
  return options[0]?.mode ?? 'ask';
}

export interface AgentModelOption {
  id: string;
  label: string;
  agent: AgentCli;
  description?: string;
  /** Another name of the same model, for example what an alias stands for. */
  fullId?: string;
  /** Listed under "more models" instead of among the usual ones. */
  more?: boolean;
  /** What the device says this model takes; absent when it was not asked. */
  efforts?: EffortLevel[];
}

/** The models of one agent on one device. */
export interface AgentModels {
  agent: AgentCli;
  /** The device named them itself. Otherwise this is the built-in list and `note` says why. */
  detected: boolean;
  models: AgentModelOption[];
  /** The device's own settings, which apply when nothing is picked. */
  current: string | null;
  current_effort: EffortLevel | null;
  note: string | null;
}

export interface DeviceModels {
  agents: AgentModels[];
  checked_at: number;
}

const lastPart = (id: string) => id.slice(id.lastIndexOf('/') + 1);

/** The device's full name for a model, also when it goes by another prefix there; null when it is not there. */
export function deviceModel(list: AgentModels, name: string): string | null {
  const ids = [...new Set([...list.models.map((m) => m.id), ...(list.current ? [list.current] : [])])];
  if (ids.includes(name)) return name;
  const same = ids.filter((id) => lastPart(id) === lastPart(name));
  return same.length === 1 ? same[0] : null;
}

/** The nearest effort the model takes, rather less than more. */
export function fitEffort(effort: EffortLevel, efforts: EffortLevel[] | undefined): EffortLevel {
  if (effort === 'default' || !efforts?.length || efforts.includes(effort)) return effort;
  const known = EFFORT_ORDER.filter((x) => efforts.includes(x));
  return known.filter((x) => EFFORT_ORDER.indexOf(x) < EFFORT_ORDER.indexOf(effort)).at(-1) ?? known[0] ?? 'default';
}

/**
 * The first model of an agent is its default. Ids are checked against the vendors'
 * model pages: platform.claude.com/docs/en/models/overview (without retired ones),
 * learn.chatgpt.com/docs/models and antigravity.google/docs/models.
 */
export const AGENT_MODEL_CATALOG: AgentModelOption[] = [
  // Claude Code
  { id: 'opus', fullId: 'claude-opus-5-6', label: 'Opus 5.6', agent: 'claude', description: '深度架构与复杂推理' },
  { id: 'fable', fullId: 'claude-fable-5-2', label: 'Fable 5.2', agent: 'claude', description: '均衡推理与编码' },
  { id: 'sonnet', fullId: 'claude-sonnet-5-6', label: 'Sonnet 5.6', agent: 'claude', description: '日常高速全栈开发' },
  { id: 'haiku', fullId: 'claude-haiku-5-5', label: 'Haiku 5.5', agent: 'claude', description: '轻量快速问答与检索' },
  { id: 'claude-opus-5-5', label: 'Opus 5.5', agent: 'claude', more: true },
  { id: 'claude-opus-5', label: 'Opus 5', agent: 'claude', more: true },
  { id: 'claude-opus-4-8', label: 'Opus 4.8', agent: 'claude', more: true },
  { id: 'claude-opus-4-7', label: 'Opus 4.7', agent: 'claude', more: true },
  { id: 'claude-opus-4-6', label: 'Opus 4.6', agent: 'claude', more: true },
  { id: 'claude-fable-5-1', label: 'Fable 5.1', agent: 'claude', more: true },
  { id: 'claude-fable-5', label: 'Fable 5', agent: 'claude', more: true },
  { id: 'claude-sonnet-5-5', label: 'Sonnet 5.5', agent: 'claude', more: true },
  { id: 'claude-sonnet-5', label: 'Sonnet 5', agent: 'claude', more: true },
  { id: 'claude-sonnet-4-6', label: 'Sonnet 4.6', agent: 'claude', more: true },
  { id: 'claude-haiku-4-5', fullId: 'claude-haiku-4-5-20251001', label: 'Haiku 4.5', agent: 'claude', more: true },
  // Codex
  { id: 'gpt-6.3-astra', label: 'GPT-6.3 Astra', agent: 'codex', description: 'Codex 旗舰编码与代理' },
  { id: 'gpt-6.2-sol', label: 'GPT-6.2 Sol', agent: 'codex', description: '高性价比主力编码' },
  { id: 'gpt-6.2-astra', label: 'GPT-6.2 Astra', agent: 'codex', more: true },
  { id: 'gpt-6.1-terra', label: 'GPT-6.1 Terra', agent: 'codex', more: true },
  { id: 'gpt-6.1-sol', label: 'GPT-6.1 Sol', agent: 'codex', more: true },
  { id: 'gpt-6-astra', label: 'GPT-6 Astra', agent: 'codex', more: true },
  { id: 'gpt-6-luna', label: 'GPT-6 Luna', agent: 'codex', more: true },
  { id: 'gpt-5.5', label: 'GPT-5.5', agent: 'codex', description: '仅限 API Key 登录', more: true },
  { id: 'gpt-5.4', label: 'GPT-5.4', agent: 'codex', description: '仅限 API Key 登录', more: true },
  // Antigravity (agy)
  { id: 'gemini-4-neon', label: 'Gemini 4 Neon', agent: 'agy', description: 'Antigravity 旗舰多模态编码' },
  { id: 'gemini-4-carbon', label: 'Gemini 4 Carbon', agent: 'agy', description: '均衡高效工程执行' },
  { id: 'gemini-helium', label: 'Gemini Helium', agent: 'agy', description: '轻快高并发响应' },
  { id: 'gemini-4-hydrogen', label: 'Gemini 4 Hydrogen', agent: 'agy', description: '极速轻量任务' },
  { id: 'gemini-pro-orchestrator', label: 'Orchestrator', agent: 'agy', description: '规划与执行分用两个模型', more: true },
  // Custom CLI
  { id: 'custom-default', label: '自定义命令默认模型', agent: 'custom', description: '使用自定义远端/本地 CLI 默认配置' },
];

// ---- Core Domain Models ----

export interface RemoteHost {
  id: string;
  name: string;
  host: string;
  port: number;
  username: string;
  identity_file: string | null;
  proxy_jump: string | null;
  default_cwd: string | null;
  claude_bin: string;
  codex_bin?: string;
  agy_bin?: string;
  default_agent?: AgentCli;
  lease_generation: number;
  status: RemoteHostStatus;
  last_seen_at: number | null;
  last_error: string | null;
  created_at: number;
  updated_at: number;
}

export interface ProjectConfig {
  /** Runs in every new worktree, for example `npm ci`. */
  setupCmd?: string;
  /** Publishes the merged code. A pipeline block's own command wins. */
  releaseCmd?: string;
  /** Set once the user has looked at the suggested commands. */
  commandsReviewed?: boolean;
  maxLanes?: number;
  /** Who builds the lanes of Claude chats; see lane-model.ts. */
  laneModel?: LaneModelChoice;
  laneEffort?: LaneEffort;
  lintCmd?: string;
  typecheckCmd?: string;
  testCmd?: string;
  allowedBashPrefixes?: string[];
  trustedPrReviewers?: string[];
  /** Look at the open GitHub issues every issueSyncMinutes and keep the pool in step. */
  issueSync?: boolean;
  issueSyncMinutes?: number;
  /** Beside members of the repository: whose issues may set rules in motion. */
  trustedIssueAuthors?: string[];
  /** What happens once enough requirements of a priority have come together. */
  rules?: 'off' | 'remind' | 'auto';
  p1Batch?: number;
  p2Batch?: number;
  /** How many chats a batch may open, and how many requirements each takes at most. */
  maxChats?: number;
  itemsPerChat?: number;
  /** No new AI step begins once this much of the 5 hour or weekly quota is used; 0 never waits. */
  quotaFiveHourPct?: number;
  quotaWeekPct?: number;
  dailyBudgetUsd?: number;
  forbiddenPaths?: string[];
  maxBinaryBytes?: number;
}

export interface Project {
  /** Chosen pipeline; null follows workflow_template. */
  pipeline_id?: string | null;
  id: string;
  name: string;
  cwd: string;
  remote_host_id?: string | null;
  workflow_template: WorkflowTemplate;
  default_base_branch: string;
  pr_target_branch: string;
  config: ProjectConfig;
  created_at: number;
}

export interface Train {
  block_index?: number | null;
  merged_sha?: string | null;
  released_at?: number | null;
  /** Carries one P00 lane and nothing else. */
  express?: boolean;
  /** Set while a timetable is sending it off: nobody is there, so no agent is asked to repair anything. */
  due_at?: number | null;
  id: string;
  project_id: string;
  name: string;
  base_branch: string;
  branch_name: string;
  status: TrainStatus;
  pr_url: string | null;
  ci_status: TrainCiStatus;
  fix_attempts: number;
  created_at: number;
  updated_at: number;
}

export interface Session {
  id: string;
  project_id: string;
  task_id: string | null;
  remote_host_id?: string | null;
  runner_mode: RunnerMode;
  agent_cli?: AgentCli;
  model?: string | null;
  effort?: EffortLevel;
  fast_mode?: boolean;
  permission_mode?: PermissionMode;
  group_name?: string | null;
  pinned?: boolean;
  archived?: boolean;
  claude_session_id: string | null;
  parent_session_id: string | null;
  /** The chat this one was sent out from as a lane; the side bar shows it under that one. */
  origin_session_id?: string | null;
  /** Opened next to the chat in origin_session_id: a tab of it, not a row of its own in the side bar. */
  side?: boolean;
  title: string;
  cwd: string;
  status: SessionStatus;
  active_subagents: number;
  /** 0..100. Means nothing while context_window is null, except for runners that report it themselves. */
  context_pct: number;
  /** Size of the model's context window in tokens; null while it is not known. */
  context_window?: number | null;
  /** Prompt size of the main chat's latest request; missing until one is seen. */
  context_tokens?: number;
  cache_ttl_sec: number;
  last_active_at: number | null;
  last_cache_hit_rate: number;
  /** A measured rate for the main chat's latest request; null when not known. */
  last_request_cache_hit_rate?: number | null;
  total_input_tokens: number;
  total_cache_read: number;
  total_cache_create: number;
  total_output_tokens: number;
  total_cost_usd: number;
  /** Prompt tokens of the chat's lanes, already counted in the totals above; missing when it has none. */
  lane_usage?: { input: number; cache_read: number; cache_create: number };
  created_at: number;
  updated_at: number;
}

export interface SessionEvent<TPayload = Record<string, unknown>> {
  id: number;
  session_id: string;
  kind: EventKind;
  parent_tool_use_id: string | null;
  payload: TPayload;
  created_at: number;
}

export interface NeedsYouItem<
  TPayload = Record<string, unknown>,
  TResolution = Record<string, unknown>,
> {
  id: string;
  session_id: string;
  task_id: string | null;
  kind: NeedsYouKind;
  title: string;
  payload: TPayload;
  status: NeedsYouStatus;
  resolution: TResolution | null;
  created_at: number;
  resolved_at: number | null;
}

export interface Artifact<TMeta = Record<string, unknown>> {
  id: number;
  session_id: string;
  task_id: string | null;
  kind: ArtifactKind;
  path_or_ref: string;
  summary: string | null;
  meta: TMeta;
  created_at: number;
}

export interface GateCheckResult {
  checkId: GateCheckId;
  label: string;
  status: GateCheckStatus;
  durationMs: number;
  summary: string;
  file?: string;
  line?: number;
  tailError?: string;
  violations?: string[];
}

export interface GateReport {
  passed: boolean;
  checkedAt: number;
  checks: GateCheckResult[];
  compactFailureJson?: string;
}

/** One requirement split out of a conversation and tracked to verification. */
export interface FlowItem {
  id: number;
  title: string;
  accept: string[];
  lane?: string;
  status: 'todo' | 'done' | 'blocked';
  verify?: string;
}

export interface TaskContext {
  /** Requirements taken from a conversation; Relay boards once all are verified. */
  items?: FlowItem[];
  issueNumbers?: number[];
  /** Files the lane said it would change. */
  files?: string[];
  template?: WorkflowTemplate;
  sourceSessionId?: string;
  remoteHostId: string | null;
  cwd: string;
  agent: AgentCli;
  model?: string | null;
  effort?: EffortLevel;
  fast?: boolean;
  permission?: PermissionMode;
  /** Who builds this lane, when the plan said so; otherwise its pipeline decides. */
  builder?: 'claude' | 'codex';
  /** P00: a train of its own, which leaves by itself once its checks have passed. */
  express?: boolean;
  /** Sent back for repair: the worktree's head when that went out. Only what comes after it is the repair. */
  repairFrom?: string;
  /** A subagent type the chat did not know, asked for once more: the type, and the calls that were refused. */
  typeRetry?: { type: string; calls: string[] };
  /** For a chat that goes on with somebody else's lane: what is there already. */
  handover?: string;
  /** Commits for these requirements that an earlier lane left on its branch. */
  earlier?: string;
  /** Started by a rule while nobody was there; needs an API key. */
  auto?: boolean;
  /** Taken off a train: its work waits on `branch_name`, made anew at this commit, until it is sent on again. */
  returned?: { head: string };
  /** Takes back what these lanes of a merged train did; `head` is the commit Relay made for it. */
  revert?: { train_id: string; task_ids: string[]; head: string };
}

export interface Task {
  /** Lanes planned together from one message. */
  batch_id?: string | null;
  lane_key?: string | null;
  /** Next block of the lane list; null before the engine has taken it. */
  block_index?: number | null;
  context?: TaskContext;
  id: string;
  project_id: string;
  train_id: string | null;
  parent_task_id: string | null;
  github_issue_num: number | null;
  title: string;
  description: string;
  acceptance: string[];
  depends_on: string[];
  priority: 1 | 2 | 3;
  exec_mode: TaskExecMode;
  runner_mode: RunnerMode;
  status: TaskStatus;
  session_id: string | null;
  worktree_path: string | null;
  branch_name: string | null;
  base_sha: string | null;
  candidate_sha: string | null;
  pr_url: string | null;
  gate_report: GateReport | null;
  retry_count: number;
  budget_usd: number;
  max_turns: number;
  created_at: number;
  updated_at: number;
}

export interface Schedule {
  id: string;
  project_id: string;
  name: string;
  cron_expr: string;
  timezone: string;
  missed_policy: MissedPolicy;
  max_tasks_run: number;
  auto_draft_pr: boolean;
  enabled: boolean;
  last_run_at: number | null;
  next_run_at: number | null;
  created_at: number;
}

// ---- Limits of a subscription, and the state of a checkout ----

export interface LimitWindow {
  /** 0..100. */
  used_pct: number;
  resets_at: number;
  /** The window ended after the last report: used_pct is 0 until the next one. */
  stale?: boolean;
}

/** What an executor's account has used up. A window is null when the account has none or nobody said. */
export interface AgentLimits {
  agent: AgentCli;
  /** null for this machine. */
  host_id: string | null;
  plan: string | null;
  five_hour: LimitWindow | null;
  seven_day: LimitWindow | null;
  updated_at: number;
}

export interface GitState {
  /** null when HEAD is detached or the state could not be read. */
  branch: string | null;
  /** null before the first commit. */
  sha: string | null;
  detached: boolean;
  upstream: string | null;
  /** The upstream is configured, but no such branch is known here; ahead and behind say nothing. */
  upstream_gone?: boolean;
  /** Against the upstream as last fetched. */
  ahead: number;
  behind: number;
  /** Tracked files with changes, conflicted ones not included. */
  changed: number;
  untracked: number;
  conflicted: number;
  /** The chat works in a lane's worktree, not in the project's own checkout. */
  lane_worktree: boolean;
  path: string;
  checked_at: number;
  /** Why there is nothing to show; all other fields are empty then. */
  error: string | null;
}

// ---- Usage, Cache & Insights ----

/** Monotonic counters in one Codex transcript, before Relay takes the difference. */
export interface CodexUsageSnapshot {
  recordId: string;
  inputTokens: number;
  cacheReadTokens: number;
  cacheCreateTokens: number;
  outputTokens: number;
}

export interface UsageDelta {
  inputTokens: number;
  cacheReadTokens: number;
  cacheCreateTokens: number;
  outputTokens: number;
  ephemeral5mTokens?: number;
  ephemeral1hTokens?: number;
  /** null when the model has no known price. */
  costUsd?: number | null;
  contextPct?: number;
  /** Prompt size of the request this belongs to, not a delta. */
  contextTokens?: number;
  /** Cache read share of the full request, which may be emitted in several deltas. */
  requestCacheHitRate?: number | null;
  model?: string;
  /** Claude's message id; one request is written over several transcript lines. */
  messageId?: string;
  codexSnapshot?: CodexUsageSnapshot;
  /** When the request was made, by the transcript's clock. */
  at?: number;
  isSubagent?: boolean;
  isRepair?: boolean;
}

export interface CacheWarmth {
  ttlSec: number;
  remainingSec: number;
  isWarm: boolean;
  tier: '1h' | '5m' | 'cold';
  hitRate: number;
}

export interface InsightsBreakdown {
  mainSessionTokens: number;
  subagentTokens: number;
  repairTokens: number;
  workbenchDispatchTokens: 0; // Guaranteed 0-Token scheduling invariant
}

export interface InsightsToday {
  date: string;
  estimatedCostUsd: number;
  dailyBudgetUsd: number;
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreateTokens: number;
  cacheHitRate: number;
  sessionCount: number;
  activeSubagents: number;
  breakdown: InsightsBreakdown;
}

// ---- Pure 0-Token Deterministic Helpers ----

/**
 * Derive a concise session title from the first prompt line without any LLM call.
 */
export function deriveSessionTitle(prompt: string, maxLen = 48): string {
  const firstLine = prompt
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (!firstLine) return '新建对话';
  if (firstLine.length <= maxLen) return firstLine;
  return `${firstLine.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

/**
 * Compute Prompt Cache warmth status purely from timestamps and TTL.
 */
export function computeCacheWarmth(
  lastActiveAt: number | null,
  cacheTtlSec: number,
  lastCacheHitRate = 0,
  nowMs = Date.now(),
): CacheWarmth {
  const safeTtl = cacheTtlSec > 0 ? cacheTtlSec : CACHE_TTL_5M_SEC;
  if (!lastActiveAt) {
    return {
      ttlSec: safeTtl,
      remainingSec: 0,
      isWarm: false,
      tier: 'cold',
      hitRate: lastCacheHitRate,
    };
  }
  const elapsedSec = Math.max(0, Math.floor((nowMs - lastActiveAt) / 1000));
  const remainingSec = Math.max(0, safeTtl - elapsedSec);
  const isWarm = remainingSec > 0;
  const tier: '1h' | '5m' | 'cold' = !isWarm
    ? 'cold'
    : safeTtl >= CACHE_TTL_1H_SEC
      ? '1h'
      : '5m';
  return {
    ttlSec: safeTtl,
    remainingSec,
    isWarm,
    tier,
    hitRate: lastCacheHitRate,
  };
}

/**
 * Encode a filesystem cwd to Claude Code's ~/.claude/projects/<encoded> directory name.
 * Claude Code replaces path separators and non-alphanumeric chars (other than '-') with '-'.
 */
export function encodeClaudeProjectDir(cwd: string): string {
  const normalized = cwd.replace(/\/+$/, '') || '/';
  return normalized.replace(/[^a-zA-Z0-9-]/g, '-');
}
