// Records behind the home page: requirements, pull requests and executions.
// A `Task` is one lane. Field names follow the database columns.

import type { BlockKind, Caution, DefinitionContent, PipelineBlock, PlanStep } from './pipeline.js';
import type { ItemSource, Priority } from './pool.js';
import type { AgentCli, Artifact, MissedPolicy, NeedsYouItem, Task, Train } from './types.js';

/** ready: merged into the train, or its pull request waits for a person. */
export type ItemStatus = 'todo' | 'doing' | 'blocked' | 'ready' | 'done' | 'cancelled';

export interface Item {
  id: string;
  /** Counts up per project: #1, #2, ... */
  number: number;
  project_id: string;
  title: string;
  accept: string[];
  /** The chat it was dictated in. */
  session_id: string | null;
  /** The lane it is built in. */
  task_id: string | null;
  train_id: string | null;
  status: ItemStatus;
  /** Why it is blocked, or the latest one-line result. */
  note: string | null;
  verify: string | null;
  commit_sha: string | null;
  priority: Priority;
  /** Where the priority came from; one the user chose is never overwritten by labels. */
  priority_by: 'user' | 'label' | 'default';
  source: ItemSource;
  issue_number: number | null;
  issue_url: string | null;
  issue_author: string | null;
  labels: string[];
  /** Written by somebody who does not belong to the repository. */
  external: boolean;
  /** When the user said that an outsider's issue may be worked on. */
  confirmed_at: number | null;
  /** News after this moment is shown with a dot. */
  seen_at: number;
  created_at: number;
  updated_at: number;
  closed_at: number | null;
}

export interface PullRequest {
  id: string;
  number: number;
  project_id: string;
  kind: 'lane' | 'train';
  task_id: string | null;
  train_id: string | null;
  title: string;
  body: string;
  head_branch: string;
  base_branch: string;
  state: 'open' | 'merged' | 'closed';
  head_sha: string | null;
  merge_sha: string | null;
  /** What GitHub has. Differs from head_sha when a push is still owed. */
  pushed_sha: string | null;
  remote_url: string | null;
  remote_number: number | null;
  sync_error: string | null;
  created_at: number;
  updated_at: number;
  merged_at: number | null;
}

export type RunStatus =
  | 'running' | 'waiting' | 'passed' | 'failed' | 'skipped' | 'interrupted';

/** One execution: a pipeline block, a subagent of a chat, or another agent's CLI. */
export interface Run {
  id: string;
  project_id: string;
  session_id: string | null;
  task_id: string | null;
  train_id: string | null;
  kind: 'block' | 'subagent' | 'agent';
  block: BlockKind | null;
  /** Which custom step of the pipeline; null for every other block. */
  block_id?: string | null;
  agent: AgentCli | null;
  model: string | null;
  title: string;
  status: RunStatus;
  /** One line. The full process is read from log_ref on demand. */
  summary: string | null;
  /** Absolute path of the transcript or output file on the executor. */
  log_ref: string | null;
  tool_use_id: string | null;
  /** Claude's agent id or Codex's thread id. */
  external_id: string | null;
  input_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  output_tokens: number;
  requests: number;
  /** null when the model has no known price. */
  cost_usd: number | null;
  /** Cost before the first file change; null while nothing was changed. */
  before_edit_cost_usd?: number | null;
  first_edit_at?: number | null;
  /** Prompt size of its newest request, and how much fits; null for runs from before these were kept. */
  context_tokens?: number | null;
  context_window?: number | null;
  effort?: string | null;
  /** Bytes of log_ref already accounted for. */
  log_bytes?: number;
  started_at: number;
  ended_at: number | null;
}

export interface RunLogEntry {
  /** "task" is what the subagent was told, "note" something that happened around it, such as a compaction. */
  kind: 'text' | 'task' | 'note' | 'tool' | 'result' | 'output';
  text: string;
  /** Tool name for kind "tool". */
  name?: string;
  files?: string[];
  images?: import('./events.js').TranscriptImage[];
  at?: number;
  /** A "task" the person at the terminal sent: meant for the chat, it reached this subagent. */
  stray?: boolean;
}

export interface RunLogResponse {
  entries: RunLogEntry[];
  /** Pass back as ?after= to read on. */
  next: number;
  done: boolean;
}

/** A message for the chat that went to one of its subagents, because the terminal showed that subagent. */
export interface StrayMessage {
  runId: string;
  text: string;
  at: number | null;
  /** Where it starts in the subagent's transcript: ?after= for its log from there on. */
  offset: number;
}

export interface StrayMessagesResponse {
  strays: StrayMessage[];
}

export type HomeGroup = 'needs_you' | 'active' | 'ready' | 'done';

/** Who builds a lane, and what that took so far. */
export interface LaneBuilder {
  agent: AgentCli;
  /** null until it is known: Codex says it once it runs. */
  model: string | null;
  tokens: number;
  cost_usd: number | null;
  /** The latest job of an agent without a chat, to read what it did. */
  run_id: string | null;
}

export interface HomeEntry {
  item: Item;
  group: HomeGroup;
  /** "正在检查", "等你确认发车", ... */
  step: string;
  unseen: boolean;
  needs_you: NeedsYouItem[];
  /** null while nothing was started. */
  builder?: Pick<LaneBuilder, 'agent' | 'model'> | null;
  /** Every block it passes, its lane's and then the train's. Only while it is under way. */
  stages?: Stage[];
  /** Ready to go on, but held back because of the agent's quota. */
  hold?: QuotaHold | null;
  /** Name of the pipeline its lane goes through; it may have been chosen for this lane alone. */
  pipeline?: { id: string; name: string };
  /** That pipeline was edited since, and the lane could go on by the new version. */
  newer?: NewerPipeline;
  /** An open pull request that is not Relay's own has its commits already. */
  carried?: CarriedBy;
}

export interface CarriedBy { number: number; url: string; title: string }
export interface NewerPipeline {
  id: string;
  name: string;
  /** The steps still ahead, by name. */
  next: string[];
  /** What it does without asking anybody first. */
  unasked: string[];
  /** It is finished by the old version and goes nowhere by itself. */
  waits: boolean;
}

export interface QuotaHold {
  agent: AgentCli;
  /** five_hour: goes on by itself once the window ends. seven_day: a person decides. */
  window: 'five_hour' | 'seven_day';
  used_pct: number;
  limit_pct: number;
  resets_at: number;
  text: string;
}

export const DEFAULT_QUOTA_FIVE_HOUR_PCT = 90;
export const DEFAULT_QUOTA_WEEK_PCT = 95;

export interface ItemUsage {
  cost_usd: number | null;
  tokens: number;
  /** 0..1, null when nothing has run yet. */
  cache_hit_rate: number | null;
  avg_context_tokens: number | null;
  /** Share of the cost spent before the first file change. */
  before_first_edit: number | null;
}

/** What a person can do to a requirement by hand, whatever its lane is doing. */
export type ItemAction = 'complete' | 'pool' | 'handover';

export interface ItemLog {
  id: number;
  item_id: string;
  at: number;
  action: ItemAction | 'pipeline';
  /** In the user's words. */
  note: string;
  /** What Relay did about it. */
  detail: string;
}

export interface ItemDetail {
  item: Item;
  entry: HomeEntry;
  /** Other requirements built in the same lane; they share its runs and cost. */
  lane_items: Item[];
  task: Task | null;
  train: Train | null;
  runs: Run[];
  pull_requests: PullRequest[];
  artifacts: Artifact[];
  usage: ItemUsage;
  /** Times its lane stopped for a person and was sent on again. */
  stops: NeedsYouItem[];
  /** Name of the pipeline its lane started with; null while nothing was started. */
  pipeline: string | null;
  /** What was done to it by hand, oldest first. */
  log: ItemLog[];
  /** Every block it passes, its lane's and then the train's. */
  stages: Stage[];
  /** Empty once it is over. `refused` says why one is not possible right now. */
  actions: Array<{ action: ItemAction; refused: string | null }>;
}

/** Who uses a pipeline, and how it went lately. */
export interface PipelineUsage {
  projects: Array<{ id: string; name: string }>;
  recent: Array<{
    kind: 'lane' | 'train';
    id: string;
    title: string;
    project_id: string;
    at: number;
    stages: Stage[];
    /** Set when the pipeline was changed after this one had started. */
    outdated: boolean;
    /** A requirement of the lane, to open it by. */
    item_id: string | null;
  }>;
}

/** One block of a pipeline as it went for a lane or a train. */
export interface Stage {
  /** In a requirement's whole way: this one is walked by the train it is on. */
  train?: boolean;
  kind: BlockKind;
  label: string;
  /** todo: not reached yet, or to be done again after a repair. */
  state: RunStatus | 'todo';
  summary: string | null;
  /** How often it failed on the way. */
  failures: number;
  started_at: number | null;
  ended_at: number | null;
  /** Only when there is a log to read. */
  run_id: string | null;
}

export type TrainPhase =
  /** Lanes are still being built. */
  | 'boarding'
  /** Waits for "go". */
  | 'asking'
  /** Stopped, and somebody has to decide. */
  | 'stuck'
  | 'moving'
  | 'done'
  | 'cancelled';

export interface TrainLane {
  task_id: string;
  key: string;
  title: string;
  session_id: string | null;
  /** aboard: its work is on the train. left: the train went without it. */
  state: 'aboard' | 'building' | 'stopped' | 'left';
  items: Item[];
  stages: Stage[];
  pull_request: PullRequest | null;
  builder?: LaneBuilder;
}

/** A train as the home page shows it: where it is, what it carries, what to watch out for. */
export interface TrainView {
  train: Train;
  phase: TrainPhase;
  /** "等你确认发车", "正在合进主干", ... */
  step: string;
  /** The pipeline it left with; later edits do not change it. */
  pipeline: string;
  stages: Stage[];
  lanes: TrainLane[];
  cautions: Caution[];
  /** Since when it has been waiting for a person. */
  waiting_since: number | null;
  /** All aboard, and held until the project's next departure time. */
  timed?: boolean;
  /** Lanes the ones aboard are waiting for; letting the train go leaves these for the next. */
  held_by?: string[];
}

export interface TrainDetail extends TrainView {
  /** Blocks of the train itself; those of a lane are in its stages. */
  runs: Run[];
  pull_request: PullRequest | null;
  /** Every question it raised, answered ones too. */
  needs: NeedsYouItem[];
  checks: Array<{ label: string; status: 'pass' | 'fail' | 'skipped' }>;
  release_command: string | null;
  ended_at: number | null;
  usage: { cost_usd: number | null; tokens: number };
}

/** Something that is over: a train, a lane that went its own way, or a requirement that was dropped. */
export interface HistoryEntry {
  kind: 'train' | 'lane' | 'item';
  id: string;
  project_id: string;
  title: string;
  outcome: 'released' | 'merged' | 'cancelled';
  /** One line about how it ended. */
  note: string | null;
  items: Item[];
  started_at: number;
  ended_at: number;
  /** The commit that brought it into the main branch. */
  sha: string | null;
  branch: string | null;
  pull_request: Pick<PullRequest, 'number' | 'remote_number' | 'remote_url'> | null;
  cautions: Caution[];
  cost_usd: number | null;
  tokens: number;
}

export interface HistoryResponse {
  entries: HistoryEntry[];
  /** How many match, also beyond the ones returned. */
  total: number;
}

/** When the trains of a project leave by themselves. */
export interface DepartureTime {
  id: string;
  project_id: string;
  cron_expr: string;
  timezone: string;
  /** What to do about a time at which Relay was not running. */
  missed_policy: MissedPolicy;
  enabled: boolean;
  next_run_at: number | null;
  created_at: number;
}

/** What became of one departure time. */
export interface DepartureRun {
  id: number;
  departure_id: string;
  project_id: string;
  due_at: number;
  at: number;
  /** left: sent off. reminded: it waits for the user. skipped: nothing to take. missed: Relay was not running. */
  outcome: 'left' | 'reminded' | 'skipped' | 'missed';
  train_id: string | null;
  note: string | null;
}

export interface DeparturesResponse {
  times: DepartureTime[];
  /** Newest first; `now` is where its train is by now. */
  runs: Array<DepartureRun & { train_name: string | null; now: { phase: TrainPhase; step: string } | null }>;
}

/** Shown before a train leaves, so that one click is an informed one. */
export interface Departure {
  train: Train;
  items: Item[];
  pull_requests: PullRequest[];
  /** Open pull requests with the same label that Relay did not make. */
  others: Array<{ number: number; title: string; url: string }>;
  checks: Array<{ label: string; status: 'pass' | 'fail' | 'skipped' }>;
  release_command: string | null;
  target_branch: string;
  /** False when there is no GitHub remote: everything stays local. */
  github: boolean;
  /** Reasons it cannot leave now. */
  problems: string[];
  /** Why a P00 train asks although it would normally leave by itself. */
  asks_because?: string[];
  /** Lanes that are not done yet; they take the next train if this one leaves now. */
  later: Array<{ task_id: string; title: string }>;
}

export interface ToolStatus {
  name: 'claude' | 'codex' | 'git' | 'gh' | 'tmux' | 'node';
  found: boolean;
  version: string | null;
  /** null when signing in does not apply or could not be read. */
  signed_in: boolean | null;
  note: string | null;
}

export interface CommandSuggestions {
  setupCmd?: string;
  lintCmd?: string;
  typecheckCmd?: string;
  testCmd?: string;
  releaseCmd?: string;
}

/** A saved definition, as its newest version has it. null project_id: a template for every project. */
export interface Definition extends DefinitionContent {
  id: string;
  project_id: string | null;
  name: string;
  description: string;
  version: number;
  created_at: number;
  updated_at: number;
}

/** A block the user set up once and can place again. */
export interface MyBlock {
  id: string;
  project_id: string | null;
  name: string;
  block: PlanStep | PipelineBlock;
  created_at: number;
  updated_at: number;
}

/** One go at a definition. Its content does not change when the definition does. */
export interface Batch {
  id: string;
  project_id: string;
  session_id: string | null;
  definition_id: string;
  definition_version: number;
  content: DefinitionContent;
  status: 'running' | 'waiting' | 'done' | 'cancelled';
  created_at: number;
  updated_at: number;
}

/** One try at a step of a batch. */
export interface Attempt {
  id: string;
  batch_id: string;
  step_id: string;
  attempt: number;
  agent: AgentCli | null;
  status: RunStatus;
  started_at: number;
  ended_at: number | null;
}

export interface StepOutput {
  id: string;
  attempt_id: string;
  kind: string;
  content: string;
  created_at: number;
}

/** A handoff that was seen to arrive. */
export interface Receipt {
  id: string;
  attempt_id: string;
  handoff: string;
  session_id: string | null;
  detail: string | null;
  created_at: number;
}

/** retry: the same again. switch: the other of Claude and Codex does it. skip: go on with what there is. */
export type BatchChoice = 'retry' | 'switch' | 'skip';

export interface BatchAttemptView {
  id: string;
  attempt: number;
  agent: AgentCli | null;
  status: RunStatus;
  started_at: number;
  ended_at: number | null;
  /** The whole of what it handed in; each stays readable after the gathering. */
  result: string | null;
  /** Where that is on the executor. */
  file: string | null;
  error: string | null;
}

export interface BatchStepView {
  id: string;
  kind: 'ask' | 'wait' | 'split' | 'gather';
  /** The group it is done side by side in, or whose results it brings together. */
  group: string | null;
  label: string;
  /** todo: nothing of it has been tried yet. skipped: you went on without it. */
  state: RunStatus | 'todo';
  attempts: BatchAttemptView[];
  /** What the gathering found the results to differ on. */
  differences: string | null;
  /** What it is waiting for, when it is not at work; nobody else takes it over meanwhile. */
  waiting: string | null;
  /** What a person can do about the newest try. */
  choices: BatchChoice[];
}

export interface BatchView {
  id: string;
  project_id: string;
  session_id: string | null;
  status: Batch['status'];
  request: string;
  brief: string | null;
  steps: BatchStepView[];
  created_at: number;
  updated_at: number;
}

/** Saving by a name: kept once per owner. `choose`: several have the name already, and the user says which. */
export type SaveResult<T> = { status: 'created' | 'updated'; saved: T } | { status: 'choose'; choices: T[] } | { status: 'gone' };
