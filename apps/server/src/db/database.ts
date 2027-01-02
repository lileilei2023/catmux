import { internalNotice, readInternalText } from '../runners/internal-text.js';
import { taskNotice } from '../runners/task-notification.js';
import { randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import path from 'node:path';
import type { DatabaseSync as DatabaseSyncType, SQLInputValue } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite');
import { FlowStore } from './flow-store.js';
import { deltaCostUsd } from '../usage/meter.js';
import { contextWindow } from '../usage/pricing.js';
import {
  CACHE_TTL_1H_SEC,
  CACHE_TTL_5M_SEC,
  DEFAULT_DAILY_BUDGET_USD,
  DEFAULT_TASK_BUDGET_USD,
  DEFAULT_TASK_MAX_TURNS,
  messageKey,
  type AgentCli,
  type Artifact,
  type ArtifactKind,
  type CreateProjectRequest,
  type CreateRemoteHostRequest,
  type CreateScheduleRequest,
  type CreateTaskRequest,
  type EffortLevel,
  type EventKind,
  type GateReport,
  type InsightsToday,
  type MissedPolicy,
  type MessageOutbox,
  type Item,
  type NeedsYouItem,
  type NeedsYouKind,
  type NeedsYouResolution,
  type NeedsYouStatus,
  type PermissionMode,
  type Project,
  type ProjectConfig,
  type RemoteHost,
  type RemoteHostStatus,
  type Run,
  type RunnerMode,
  type RunnerCallbacks,
  type Schedule,
  type Session,
  type SessionEvent,
  type SessionStatus,
  type Task,
  type TaskExecMode,
  type TaskStatus,
  type Train,
  type TrainCiStatus,
  type TrainStatus,
  type UpdateProjectRequest,
  type UpdateRemoteHostRequest,
  type UpdateScheduleRequest,
  type UsageDelta,
  type UsageEventPayload,
  type WorkflowTemplate,
  type DiscussBrief,
} from '@relay/shared';

export const DEFAULT_RELAY_DB_PATH = path.join(homedir(), '.saidone', 'saidone.sqlite');

export interface ReconcileResult {
  interruptedSessions: Session[];
  interruptedTasks: Task[];
}

export interface CreateSessionRecordInput {
  id?: string;
  project_id: string;
  task_id?: string | null;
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
  claude_session_id?: string | null;
  parent_session_id?: string | null;
  origin_session_id?: string | null;
  side?: boolean;
  title: string;
  cwd: string;
  status?: SessionStatus;
  cache_ttl_sec?: number;
}

export interface CreateTrainRecordInput {
  id?: string;
  project_id: string;
  name: string;
  base_branch: string;
  branch_name: string;
  status?: TrainStatus;
}

type RawRow = Record<string, unknown>;

function safeJsonParse<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string' || raw.length === 0) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function asString(v: unknown, fallback = ''): string {
  return typeof v === 'string' ? v : fallback;
}

function asNullableString(v: unknown): string | null {
  return typeof v === 'string' ? v : null;
}

function asNumber(v: unknown, fallback = 0): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

function asNullableNumber(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function resolveSchemaSqlPath(): string {
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(currentDir, 'schema.sql'),
    path.resolve(currentDir, '../../src/db/schema.sql'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  throw new Error(`Unable to locate schema.sql in: ${candidates.join(', ')}`);
}

function mapRemoteHost(row: RawRow): RemoteHost {
  return {
    id: asString(row.id),
    name: asString(row.name),
    host: asString(row.host),
    port: asNumber(row.port, 22),
    username: asString(row.username),
    identity_file: asNullableString(row.identity_file),
    proxy_jump: asNullableString(row.proxy_jump),
    default_cwd: asNullableString(row.default_cwd),
    claude_bin: asString(row.claude_bin, 'claude'),
    codex_bin: asString(row.codex_bin, 'codex'),
    agy_bin: asString(row.agy_bin, 'agy'),
    default_agent: asString(row.default_agent, 'claude') as AgentCli,
    lease_generation: asNumber(row.lease_generation, 1),
    status: asString(row.status, 'unknown') as RemoteHostStatus,
    last_seen_at: asNullableNumber(row.last_seen_at),
    last_error: asNullableString(row.last_error),
    created_at: asNumber(row.created_at),
    updated_at: asNumber(row.updated_at),
  };
}

function mapProject(row: RawRow): Project {
  return {
    pipeline_id: asNullableString(row.pipeline_id),
    id: asString(row.id),
    name: asString(row.name),
    cwd: asString(row.cwd),
    remote_host_id: asNullableString(row.remote_host_id),
    workflow_template: asString(row.workflow_template, 'train') as WorkflowTemplate,
    default_base_branch: asString(row.default_base_branch, 'main'),
    pr_target_branch: asString(row.pr_target_branch, 'main'),
    config: safeJsonParse<ProjectConfig>(row.config_json, {}),
    created_at: asNumber(row.created_at),
  };
}

function mapTrain(row: RawRow): Train {
  return {
    block_index: asNullableNumber(row.block_index),
    merged_sha: asNullableString(row.merged_sha),
    released_at: asNullableNumber(row.released_at),
    express: Boolean(row.express),
    due_at: asNullableNumber(row.due_at),
    id: asString(row.id),
    project_id: asString(row.project_id),
    name: asString(row.name),
    base_branch: asString(row.base_branch, 'main'),
    branch_name: asString(row.branch_name),
    status: asString(row.status, 'open') as TrainStatus,
    pr_url: asNullableString(row.pr_url),
    ci_status: asString(row.ci_status, 'unknown') as TrainCiStatus,
    fix_attempts: asNumber(row.fix_attempts),
    created_at: asNumber(row.created_at),
    updated_at: asNumber(row.updated_at),
  };
}

/** What the chat's lanes used; already part of its totals. NULL when it has none. */
const laneSum = (column: string) => `(SELECT SUM(${column}) FROM runs WHERE runs.session_id = sessions.id
  AND runs.kind = 'subagent' AND runs.task_id IS NOT NULL)`;
const SESSION_COLUMNS = `sessions.*, ${laneSum('input_tokens')} AS lane_input, ${laneSum('cache_read_tokens')} AS lane_cache_read,
  ${laneSum('cache_write_tokens')} AS lane_cache_create FROM sessions`;

function mapSession(row: RawRow): Session {
  return {
    id: asString(row.id),
    project_id: asString(row.project_id),
    task_id: asNullableString(row.task_id),
    remote_host_id: asNullableString(row.remote_host_id),
    runner_mode: asString(row.runner_mode, 'native') as RunnerMode,
    agent_cli: asString(row.agent_cli, 'claude') as AgentCli,
    model: asNullableString(row.model),
    effort: asString(row.effort, 'default') as EffortLevel,
    fast_mode: asNumber(row.fast_mode, 0) === 1,
    permission_mode: asString(row.permission_mode, 'ask') as PermissionMode,
    group_name: asNullableString(row.group_name),
    pinned: asNumber(row.pinned, 0) === 1,
    archived: asNumber(row.archived, 0) === 1,
    claude_session_id: asNullableString(row.claude_session_id),
    parent_session_id: asNullableString(row.parent_session_id),
    origin_session_id: asNullableString(row.origin_session_id),
    side: asNumber(row.side, 0) === 1,
    title: asString(row.title),
    cwd: asString(row.cwd),
    status: asString(row.status, 'idle') as SessionStatus,
    active_subagents: asNumber(row.active_subagents),
    context_pct: asNumber(row.context_pct),
    context_window: asNullableNumber(row.context_window),
    context_tokens: asNullableNumber(row.context_tokens) ?? undefined,
    cache_ttl_sec: asNumber(row.cache_ttl_sec, CACHE_TTL_5M_SEC),
    last_active_at: asNullableNumber(row.last_active_at),
    last_cache_hit_rate: asNumber(row.last_cache_hit_rate),
    last_request_cache_hit_rate: asNullableNumber(row.last_request_cache_hit_rate),
    total_input_tokens: asNumber(row.total_input_tokens),
    total_cache_read: asNumber(row.total_cache_read),
    total_cache_create: asNumber(row.total_cache_create),
    total_output_tokens: asNumber(row.total_output_tokens),
    total_cost_usd: asNumber(row.total_cost_usd),
    ...(row.lane_input !== undefined && row.lane_input !== null ? { lane_usage: {
      input: asNumber(row.lane_input), cache_read: asNumber(row.lane_cache_read), cache_create: asNumber(row.lane_cache_create),
    } } : {}),
    created_at: asNumber(row.created_at),
    updated_at: asNumber(row.updated_at),
  };
}

function mapEvent<TPayload = Record<string, unknown>>(row: RawRow): SessionEvent<TPayload> {
  return {
    id: asNumber(row.id),
    session_id: asString(row.session_id),
    kind: asString(row.kind) as EventKind,
    parent_tool_use_id: asNullableString(row.parent_tool_use_id),
    payload: safeJsonParse<TPayload>(row.payload_json, {} as TPayload),
    created_at: asNumber(row.created_at),
  };
}

// Pre-filter builds persisted Claude API snapshots as ordinary messages.
// Suppress their recognizable envelope on read without modifying saved data.
function visibleEvents(rows: RawRow[]): SessionEvent[] {
  const result: SessionEvent[] = [];
  let sawReminder = false;
  // Messages as sent, and which of them a later command in tags has turned out to repeat.
  const sent: Array<{ key: string; repeated: boolean }> = [];
  let afterCommand = false;
  for (const row of rows) {
    const event = mapEvent(row);
    const text = event.payload.text;
    if (typeof text === 'string') {
      if (event.kind === 'user' && /^<task-notification>\s*<task-id>[^<]+<\/task-id>[\s\S]+<\/task-notification>\s*$/.test(text)) {
        result.push({ ...event, kind: 'system', payload: taskNotice(text) });
        continue;
      }
      if (event.kind === 'user' && /^<system-reminder>\s*(Codebase and user instructions|Auto-memory is shown|As you answer the user's questions|Attribution for git commits)/.test(text)) {
        sawReminder = true;
        continue;
      }
      if (event.kind === 'assistant' && !event.payload.messageId &&
          text.startsWith('# Environment\nYou have been invoked in the following environment:')) continue;
      // Older builds saved Claude Code's own bookkeeping as messages of the user.
      const internal = event.kind === 'user' && !event.payload.verbatim && !event.payload.relay && !event.payload.flow ? readInternalText(text) : null;
      if (internal) sawReminder = false;
      if (internal?.kind === 'command') {
        afterCommand = true;
        const key = messageKey(internal.text);
        const original = sent.filter((x) => x.key === key && !x.repeated).at(-1);
        if (original) original.repeated = true;
        else result.push({ ...event, payload: { ...event.payload, text: internal.text } });
        continue;
      }
      // Output always follows its command; on its own it is something the user pasted.
      if (internal && (internal.kind !== 'output' || afterCommand)) {
        const payload = internalNotice(internal);
        if (payload) result.push({ ...event, kind: 'system', payload });
        continue;
      }
      if (event.kind === 'user' || event.kind === 'assistant') afterCommand = false;
      const last = result.at(-1);
      if (sawReminder && event.kind === 'user' && last?.kind === 'user' && last.payload.text === text) {
        sawReminder = false;
        continue;
      }
      // Older builds saved the transcript's copy of a long paste as a second message.
      if (event.kind === 'user' && last?.kind === 'user' && text.includes('<pasted_content') &&
          typeof last.payload.text === 'string' && messageKey(last.payload.text) === messageKey(text)) continue;
      if (event.kind === 'user') sent.push({ key: messageKey(text), repeated: false });
    }
    sawReminder = false;
    result.push(event);
  }
  return result;
}

function mapNeedsYou(row: RawRow): NeedsYouItem {
  return {
    id: asString(row.id),
    session_id: asString(row.session_id),
    task_id: asNullableString(row.task_id),
    kind: asString(row.kind) as NeedsYouKind,
    title: asString(row.title),
    payload: safeJsonParse<Record<string, unknown>>(row.payload_json, {}),
    status: asString(row.status, 'pending') as NeedsYouStatus,
    resolution:
      row.resolution_json != null
        ? safeJsonParse<Record<string, unknown>>(row.resolution_json, {})
        : null,
    created_at: asNumber(row.created_at),
    resolved_at: asNullableNumber(row.resolved_at),
  };
}

function mapArtifact(row: RawRow): Artifact {
  return {
    id: asNumber(row.id),
    session_id: asString(row.session_id),
    task_id: asNullableString(row.task_id),
    kind: asString(row.kind) as ArtifactKind,
    path_or_ref: asString(row.path_or_ref),
    summary: asNullableString(row.summary),
    meta: safeJsonParse<Record<string, unknown>>(row.meta_json, {}),
    created_at: asNumber(row.created_at),
  };
}

function mapTask(row: RawRow): Task {
  const priorityNum = asNumber(row.priority, 2);
  const priority: 1 | 2 | 3 = priorityNum === 1 ? 1 : priorityNum === 3 ? 3 : 2;
  return {
    batch_id: asNullableString(row.batch_id),
    lane_key: asNullableString(row.lane_key),
    block_index: asNullableNumber(row.block_index),
    id: asString(row.id),
    project_id: asString(row.project_id),
    train_id: asNullableString(row.train_id),
    parent_task_id: asNullableString(row.parent_task_id),
    github_issue_num: asNullableNumber(row.github_issue_num),
    title: asString(row.title),
    description: asString(row.description),
    acceptance: safeJsonParse<string[]>(row.acceptance_json, []),
    depends_on: safeJsonParse<string[]>(row.depends_on_json, []),
    priority,
    context: safeJsonParse<Task['context']>(row.context_json, undefined),
    exec_mode: asString(row.exec_mode, 'worktree') as TaskExecMode,
    runner_mode: asString(row.runner_mode, 'native') as RunnerMode,
    status: asString(row.status, 'backlog') as TaskStatus,
    session_id: asNullableString(row.session_id),
    worktree_path: asNullableString(row.worktree_path),
    branch_name: asNullableString(row.branch_name),
    base_sha: asNullableString(row.base_sha),
    candidate_sha: asNullableString(row.candidate_sha),
    pr_url: asNullableString(row.pr_url),
    gate_report:
      row.gate_report_json != null
        ? safeJsonParse<GateReport | null>(row.gate_report_json, null)
        : null,
    retry_count: asNumber(row.retry_count),
    budget_usd: asNumber(row.budget_usd, DEFAULT_TASK_BUDGET_USD),
    max_turns: asNumber(row.max_turns, DEFAULT_TASK_MAX_TURNS),
    created_at: asNumber(row.created_at),
    updated_at: asNumber(row.updated_at),
  };
}

function mapSchedule(row: RawRow): Schedule {
  return {
    id: asString(row.id),
    project_id: asString(row.project_id),
    name: asString(row.name),
    cron_expr: asString(row.cron_expr),
    timezone: asString(row.timezone, 'Asia/Shanghai'),
    missed_policy: asString(row.missed_policy, 'skip') as MissedPolicy,
    max_tasks_run: asNumber(row.max_tasks_run, 3),
    auto_draft_pr: asNumber(row.auto_draft_pr) === 1,
    enabled: asNumber(row.enabled, 1) === 1,
    last_run_at: asNullableNumber(row.last_run_at),
    next_run_at: asNullableNumber(row.next_run_at),
    created_at: asNumber(row.created_at),
  };
}

/** What builds before the price table charged: one price for every model. */
function legacyCostUsd(u: UsageDelta): number {
  const oneHour = u.ephemeral1hTokens ?? 0;
  return (u.inputTokens * 3 + u.outputTokens * 15 + u.cacheReadTokens * 0.3 +
    Math.max(0, u.cacheCreateTokens - oneHour) * 3.75 + oneHour * 6) / 1_000_000;
}

function formatLocalDate(tsMs: number): { dateStr: string; dayStartMs: number } {
  const d = new Date(tsMs);
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  const dayStart = new Date(year, d.getMonth(), d.getDate(), 0, 0, 0, 0).getTime();
  return { dateStr: `${year}-${month}-${day}`, dayStartMs: dayStart };
}

export class RelayDatabase {
  public readonly dbPath: string;
  public readonly db: DatabaseSyncType;
  /** Pipelines, requirements, pull requests and runs. */
  public readonly flow: FlowStore;
  private closed = false;
  private readonly outboxTasks = new AsyncLocalStorage<string[]>();

  constructor(dbPath?: string) {
    this.dbPath = dbPath ?? process.env.RELAY_DB_PATH ?? DEFAULT_RELAY_DB_PATH;
    if (this.dbPath !== ':memory:' && !this.dbPath.startsWith('file::memory:')) {
      fs.mkdirSync(path.dirname(path.resolve(this.dbPath)), { recursive: true });
    }
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec('PRAGMA busy_timeout = 5000;');
    const schemaSql = fs.readFileSync(resolveSchemaSqlPath(), 'utf8');
    this.db.exec(schemaSql);
    // SQLite cannot drop an inline UNIQUE constraint. Rebuild only the legacy
    // table, retaining train IDs, PR links and task associations.
    const legacy = this.db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='trains'").get() as {sql: string};
    if (/branch_name\s+TEXT\s+NOT NULL\s+UNIQUE/i.test(legacy.sql)) {
      const definition = schemaSql.match(/CREATE TABLE IF NOT EXISTS trains\s*\([\s\S]*?\);/)?.[0];
      if (!definition) throw new Error('Missing trains schema');
      this.db.exec('BEGIN IMMEDIATE');
      try {
        this.db.exec(`ALTER TABLE trains RENAME TO legacy_trains;
          ${definition}
          INSERT INTO trains SELECT * FROM legacy_trains;
          DROP TABLE legacy_trains;`);
        this.db.exec('COMMIT');
      } catch (err) {
        this.db.exec('ROLLBACK');
        throw err;
      }
    }
    this.flow = new FlowStore(this.db);
    this.ensureColumnExists('projects', 'pipeline_id', 'TEXT');
    this.ensureColumnExists('tasks', 'batch_id', 'TEXT');
    this.ensureColumnExists('tasks', 'lane_key', 'TEXT');
    this.ensureColumnExists('tasks', 'block_index', 'INTEGER');
    this.ensureColumnExists('tasks', 'pipeline_json', 'TEXT');
    this.ensureColumnExists('tasks', 'outbox_json', 'TEXT');
    this.ensureColumnExists('outbox', 'task_ids_json', 'TEXT');
    this.ensureColumnExists('trains', 'pipeline_json', 'TEXT');
    this.ensureColumnExists('trains', 'block_index', 'INTEGER');
    this.ensureColumnExists('trains', 'merged_sha', 'TEXT');
    this.ensureColumnExists('trains', 'released_at', 'INTEGER');
    this.ensureColumnExists('trains', 'express', 'INTEGER');
    this.ensureColumnExists('trains', 'due_at', 'INTEGER');
    this.ensureColumnExists('projects', 'remote_host_id', 'TEXT');
    this.ensureColumnExists('sessions', 'remote_host_id', 'TEXT');
    this.ensureColumnExists('sessions', 'agent_cli', "TEXT NOT NULL DEFAULT 'claude'");
    this.ensureColumnExists('sessions', 'model', 'TEXT');
    this.ensureColumnExists('sessions', 'effort', "TEXT NOT NULL DEFAULT 'default'");
    this.ensureColumnExists('sessions', 'fast_mode', 'INTEGER NOT NULL DEFAULT 0');
    this.ensureColumnExists('sessions', 'permission_mode', "TEXT NOT NULL DEFAULT 'ask'");
    this.ensureColumnExists('sessions', 'group_name', 'TEXT');
    this.ensureColumnExists('sessions', 'pinned', 'INTEGER NOT NULL DEFAULT 0');
    this.ensureColumnExists('tasks', 'context_json', 'TEXT');
    this.ensureColumnExists('sessions', 'transcript_offset', 'INTEGER NOT NULL DEFAULT 0');
    this.ensureColumnExists('sessions', 'archived', 'INTEGER NOT NULL DEFAULT 0');
    this.db.exec(`CREATE TRIGGER IF NOT EXISTS reset_transcript_offset AFTER UPDATE OF claude_session_id ON sessions
      WHEN OLD.claude_session_id IS NOT NEW.claude_session_id
      BEGIN UPDATE sessions SET transcript_offset = 0 WHERE id = NEW.id; END`);
    this.ensureColumnExists('remote_hosts', 'codex_bin', "TEXT NOT NULL DEFAULT 'codex'");
    this.ensureColumnExists('remote_hosts', 'agy_bin', "TEXT NOT NULL DEFAULT 'agy'");
    this.ensureColumnExists('remote_hosts', 'default_agent', "TEXT NOT NULL DEFAULT 'claude'");
    this.ensureColumnExists('sessions', 'context_tokens', 'INTEGER');
    this.ensureColumnExists('sessions', 'origin_session_id', 'TEXT');
    this.ensureColumnExists('sessions', 'side', 'INTEGER NOT NULL DEFAULT 0');
    this.ensureColumnExists('sessions', 'context_window', 'INTEGER');
    this.ensureColumnExists('sessions', 'context_model', 'TEXT');
    this.ensureColumnExists('sessions', 'usage_priced', 'INTEGER NOT NULL DEFAULT 0');
    if (this.ensureColumnExists('sessions', 'last_request_cache_hit_rate', 'REAL')) {
      // Before measured rates were nullable, only a positive value was unambiguous.
      this.db.exec('UPDATE sessions SET last_request_cache_hit_rate = last_cache_hit_rate WHERE last_cache_hit_rate > 0');
    }
    this.ensureColumnExists('runs', 'before_edit_cost_usd', 'REAL');
    this.ensureColumnExists('runs', 'first_edit_at', 'INTEGER');
    this.ensureColumnExists('runs', 'block_id', 'TEXT');
    this.ensureColumnExists('runs', 'context_tokens', 'INTEGER');
    this.ensureColumnExists('runs', 'context_window', 'INTEGER');
    this.ensureColumnExists('runs', 'effort', 'TEXT');
    for (const [column, type] of [['priority', 'TEXT'], ['priority_by', 'TEXT'], ['source', 'TEXT'], ['issue_number', 'INTEGER'], ['issue_url', 'TEXT'],
      ['issue_author', 'TEXT'], ['labels_json', 'TEXT'], ['external', 'INTEGER'], ['confirmed_at', 'INTEGER']]) this.ensureColumnExists('items', column, type);
    this.ensureColumnExists('runs', 'log_bytes', 'INTEGER NOT NULL DEFAULT 0');
    this.repriceOldUsage();
    this.fillContextWindows();
    this.flow.adoptDefinitions(this.listProjects());
    // After that: a choice kept apart is held against what the project had chosen before.
    this.flow.replaceShipped();
  }

  /** Chats from before the window was kept: take it from the model of their newest request. */
  private fillContextWindows(): void {
    const rows = this.db.prepare(`SELECT id, (SELECT json_extract(payload_json, '$.usage.model') FROM events
        WHERE session_id = sessions.id AND kind = 'usage' AND COALESCE(json_extract(payload_json, '$.usage.isSubagent'), 0) = 0
        ORDER BY id DESC LIMIT 1) AS model
      FROM sessions WHERE context_tokens IS NOT NULL AND context_model IS NULL AND runner_mode = 'native'`).all() as Array<{ id: string; model: string | null }>;
    for (const row of rows) if (row.model) this.saveContext(row.id, { model: row.model, window: contextWindow(row.model) });
  }

  /**
   * Older builds stored tokens and charged one price for all models. Correct
   * each chat once; requests whose model has no price keep the old figure.
   */
  private repriceOldUsage(): void {
    const sessions = this.db.prepare('SELECT id, model FROM sessions WHERE usage_priced = 0').all() as Array<{ id: string; model: string | null }>;
    if (sessions.length === 0) return;
    const events = this.db.prepare("SELECT id, payload_json FROM events WHERE session_id = ? AND kind = 'usage'");
    const save = this.db.prepare('UPDATE events SET payload_json = ? WHERE id = ?');
    const done = this.db.prepare('UPDATE sessions SET usage_priced = 1, total_cost_usd = MAX(0, total_cost_usd + ?) WHERE id = ?');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const session of sessions) {
        let change = 0;
        for (const row of events.all(session.id) as Array<{ id: number; payload_json: string }>) {
          const payload = safeJsonParse<Partial<UsageEventPayload>>(row.payload_json, {});
          if (!payload.usage || payload.usage.costUsd !== undefined) continue;
          const cost = deltaCostUsd(payload.usage, session.model);
          if (cost === null) continue;
          change += cost - legacyCostUsd(payload.usage);
          const usage = { ...payload.usage, model: payload.usage.model ?? session.model ?? undefined, costUsd: cost };
          save.run(JSON.stringify({ ...payload, usage }), row.id);
        }
        done.run(change, session.id);
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  private ensureColumnExists(table: string, column: string, definition: string): boolean {
    const cols = this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === column)) {
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
      return true;
    }
    return false;
  }

  // ---- Remote Hosts ----

  public listRemoteHosts(): RemoteHost[] {
    const rows = this.db
      .prepare('SELECT * FROM remote_hosts ORDER BY created_at ASC')
      .all() as RawRow[];
    return rows.map(mapRemoteHost);
  }

  public getRemoteHost(id: string): RemoteHost | null {
    const row = this.db.prepare('SELECT * FROM remote_hosts WHERE id = ?').get(id) as
      | RawRow
      | undefined;
    return row ? mapRemoteHost(row) : null;
  }

  public createRemoteHost(input: CreateRemoteHostRequest & { id?: string }): RemoteHost {
    const id = input.id ?? `host_${randomUUID().slice(0, 8)}`;
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO remote_hosts (
          id, name, host, port, username, identity_file, proxy_jump, default_cwd,
          claude_bin, codex_bin, agy_bin, default_agent, lease_generation, status,
          last_seen_at, last_error, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 'unknown', NULL, NULL, ?, ?)`,
      )
      .run(
        id,
        input.name.trim(),
        input.host.trim(),
        input.port ?? 22,
        input.username.trim(),
        input.identity_file ?? null,
        input.proxy_jump ?? null,
        input.default_cwd ?? null,
        input.claude_bin?.trim() || 'claude',
        input.codex_bin?.trim() || 'codex',
        input.agy_bin?.trim() || 'agy',
        input.default_agent ?? 'claude',
        now,
        now,
      );
    return this.getRemoteHost(id)!;
  }

  public updateRemoteHost(
    id: string,
    patch: UpdateRemoteHostRequest & {
      status?: RemoteHostStatus;
      last_seen_at?: number | null;
      last_error?: string | null;
      lease_generation?: number;
    },
  ): RemoteHost | null {
    const existing = this.getRemoteHost(id);
    if (!existing) return null;
    const now = Date.now();
    this.db
      .prepare(
        `UPDATE remote_hosts
         SET name = ?, host = ?, port = ?, username = ?, identity_file = ?, proxy_jump = ?,
             default_cwd = ?, claude_bin = ?, codex_bin = ?, agy_bin = ?, default_agent = ?,
             lease_generation = ?, status = ?, last_seen_at = ?, last_error = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        patch.name !== undefined ? patch.name.trim() : existing.name,
        patch.host !== undefined ? patch.host.trim() : existing.host,
        patch.port !== undefined ? patch.port : existing.port,
        patch.username !== undefined ? patch.username.trim() : existing.username,
        patch.identity_file !== undefined ? patch.identity_file : existing.identity_file,
        patch.proxy_jump !== undefined ? patch.proxy_jump : existing.proxy_jump,
        patch.default_cwd !== undefined ? patch.default_cwd : existing.default_cwd,
        patch.claude_bin !== undefined ? patch.claude_bin.trim() || 'claude' : existing.claude_bin,
        patch.codex_bin !== undefined
          ? patch.codex_bin.trim() || 'codex'
          : (existing.codex_bin ?? 'codex'),
        patch.agy_bin !== undefined
          ? patch.agy_bin.trim() || 'agy'
          : (existing.agy_bin ?? 'agy'),
        patch.default_agent !== undefined
          ? patch.default_agent
          : (existing.default_agent ?? 'claude'),
        patch.lease_generation !== undefined ? patch.lease_generation : existing.lease_generation,
        patch.status !== undefined ? patch.status : existing.status,
        patch.last_seen_at !== undefined ? patch.last_seen_at : existing.last_seen_at,
        patch.last_error !== undefined ? patch.last_error : existing.last_error,
        now,
        id,
      );
    return this.getRemoteHost(id);
  }

  public deleteRemoteHost(id: string): boolean {
    const res = this.db.prepare('DELETE FROM remote_hosts WHERE id = ?').run(id);
    return Number(res.changes) > 0;
  }

  public close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }

  // ---- Projects ----

  public listProjects(): Project[] {
    const rows = this.db
      .prepare('SELECT * FROM projects ORDER BY created_at ASC')
      .all() as RawRow[];
    return rows.map(mapProject);
  }

  public getProject(id: string): Project | null {
    const row = this.db.prepare('SELECT * FROM projects WHERE id = ?').get(id) as
      | RawRow
      | undefined;
    return row ? mapProject(row) : null;
  }

  public getProjectByCwd(cwd: string): Project | null {
    const row = this.db.prepare('SELECT * FROM projects WHERE cwd = ?').get(cwd) as
      | RawRow
      | undefined;
    return row ? mapProject(row) : null;
  }

  public getProjectByHostAndCwd(remoteHostId: string | null, cwd: string): Project | null {
    const row = (
      remoteHostId
        ? this.db
            .prepare('SELECT * FROM projects WHERE remote_host_id = ? AND cwd = ?')
            .get(remoteHostId, cwd)
        : this.db
            .prepare('SELECT * FROM projects WHERE remote_host_id IS NULL AND cwd = ?')
            .get(cwd)
    ) as RawRow | undefined;
    return row ? mapProject(row) : null;
  }

  public createProject(input: CreateProjectRequest & { id?: string }): Project {
    const id = input.id ?? `proj_${randomUUID().slice(0, 8)}`;
    const now = Date.now();
    const workflowTemplate: WorkflowTemplate = input.workflow_template ?? 'train';
    const defaultBaseBranch = input.default_base_branch ?? 'main';
    const prTargetBranch = input.pr_target_branch ?? defaultBaseBranch;
    const configJson = JSON.stringify(input.config ?? {});
    this.db
      .prepare(
        `INSERT INTO projects (id, name, cwd, remote_host_id, workflow_template, default_base_branch, pr_target_branch, config_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.name,
        input.cwd,
        input.remote_host_id ?? null,
        workflowTemplate,
        defaultBaseBranch,
        prTargetBranch,
        configJson,
        now,
      );
    return this.getProject(id)!;
  }

  public updateProject(id: string, patch: UpdateProjectRequest): Project | null {
    const existing = this.getProject(id);
    if (!existing) return null;
    const nextName = patch.name ?? existing.name;
    const nextRemoteHostId =
      patch.remote_host_id !== undefined ? patch.remote_host_id : (existing.remote_host_id ?? null);
    if (patch.pipeline_id !== undefined) this.flow.setProjectPipeline(id, patch.pipeline_id);
    const nextTemplate = patch.workflow_template ?? existing.workflow_template;
    const nextBase = patch.default_base_branch ?? existing.default_base_branch;
    const nextPrTarget = patch.pr_target_branch ?? existing.pr_target_branch;
    const nextConfig: ProjectConfig = patch.config
      ? { ...existing.config, ...patch.config }
      : existing.config;
    this.db
      .prepare(
        `UPDATE projects
         SET name = ?, remote_host_id = ?, workflow_template = ?, default_base_branch = ?, pr_target_branch = ?, config_json = ?
         WHERE id = ?`,
      )
      .run(nextName, nextRemoteHostId, nextTemplate, nextBase, nextPrTarget, JSON.stringify(nextConfig), id);
    return this.getProject(id);
  }

  public deleteProject(id: string): boolean {
    const res = this.db.prepare('DELETE FROM projects WHERE id = ?').run(id);
    return Number(res.changes) > 0;
  }

  public deleteProjectCascade(id: string): { deleted: boolean; deletedSessionIds: string[] } {
    const existing = this.getProject(id);
    if (!existing) return { deleted: false, deletedSessionIds: [] };
    const sessions = this.listSessions({ projectId: id });
    const deletedSessionIds = sessions.map((s) => s.id);
    for (const sid of deletedSessionIds) {
      this.deleteSessionCascade(sid, { strand: false });
    }
    this.db.prepare('DELETE FROM tasks WHERE project_id = ?').run(id);
    this.db.prepare('DELETE FROM trains WHERE project_id = ?').run(id);
    this.db.prepare('DELETE FROM schedules WHERE project_id = ?').run(id);
    this.flow.deleteProject(id);
    const deleted = this.deleteProject(id);
    return { deleted, deletedSessionIds };
  }

  public ensureDefaultProject(cwd: string): Project {
    const existing = this.listProjects();
    if (existing.length > 0) return existing[0]!;
    const resolvedCwd = path.resolve(cwd);
    const name = path.basename(resolvedCwd) || 'relay';
    return this.createProject({
      name,
      cwd: resolvedCwd,
      workflow_template: 'train',
      default_base_branch: 'main',
      pr_target_branch: 'main',
      config: { dailyBudgetUsd: DEFAULT_DAILY_BUDGET_USD },
    });
  }

  // ---- Trains ----

  public listTrains(projectId?: string): Train[] {
    if (projectId) {
      const rows = this.db
        .prepare('SELECT * FROM trains WHERE project_id = ? ORDER BY created_at DESC')
        .all(projectId) as RawRow[];
      return rows.map(mapTrain);
    }
    const rows = this.db
      .prepare('SELECT * FROM trains ORDER BY created_at DESC')
      .all() as RawRow[];
    return rows.map(mapTrain);
  }

  public getTrain(id: string): Train | null {
    const row = this.db.prepare('SELECT * FROM trains WHERE id = ?').get(id) as
      | RawRow
      | undefined;
    return row ? mapTrain(row) : null;
  }

  public createTrain(input: CreateTrainRecordInput): Train {
    const id = input.id ?? `trn_${randomUUID().slice(0, 8)}`;
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO trains (id, project_id, name, base_branch, branch_name, status, pr_url, ci_status, fix_attempts, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, NULL, 'unknown', 0, ?, ?)`,
      )
      .run(
        id,
        input.project_id,
        input.name,
        input.base_branch,
        input.branch_name,
        input.status ?? 'open',
        now,
        now,
      );
    return this.getTrain(id)!;
  }

  public updateTrain(
    id: string,
    patch: Partial<Pick<Train, 'name' | 'status' | 'pr_url' | 'ci_status' | 'fix_attempts'>>,
  ): Train | null {
    const existing = this.getTrain(id);
    if (!existing) return null;
    const now = Date.now();
    this.db
      .prepare(
        `UPDATE trains
         SET name = ?, status = ?, pr_url = ?, ci_status = ?, fix_attempts = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        patch.name ?? existing.name,
        patch.status ?? existing.status,
        patch.pr_url !== undefined ? patch.pr_url : existing.pr_url,
        patch.ci_status ?? existing.ci_status,
        patch.fix_attempts ?? existing.fix_attempts,
        now,
        id,
      );
    return this.getTrain(id);
  }

  public deleteTrain(id: string): boolean {
    const res = this.db.prepare('DELETE FROM trains WHERE id = ?').run(id);
    return Number(res.changes) > 0;
  }

  // ---- Sessions ----

  public listSessions(filters?: { projectId?: string; status?: SessionStatus }): Session[] {
    const clauses: string[] = [];
    const params: SQLInputValue[] = [];
    if (filters?.projectId) {
      clauses.push('project_id = ?');
      params.push(filters.projectId);
    }
    if (filters?.status) {
      clauses.push('status = ?');
      params.push(filters.status);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db
      .prepare(`SELECT ${SESSION_COLUMNS} ${where} ORDER BY pinned DESC, updated_at DESC, created_at DESC`)
      .all(...params) as RawRow[];
    return rows.map(mapSession);
  }

  public getSession(id: string): Session | null {
    const row = this.db.prepare(`SELECT ${SESSION_COLUMNS} WHERE sessions.id = ?`).get(id) as
      | RawRow
      | undefined;
    return row ? mapSession(row) : null;
  }

  public getSessionByClaudeSessionId(claudeSessionId: string): Session | null {
    const row = this.db
      .prepare(`SELECT ${SESSION_COLUMNS} WHERE sessions.claude_session_id = ? ORDER BY sessions.updated_at DESC LIMIT 1`)
      .get(claudeSessionId) as RawRow | undefined;
    return row ? mapSession(row) : null;
  }

  public createSession(input: CreateSessionRecordInput): Session {
    const id = input.id ?? `ses_${randomUUID().slice(0, 8)}`;
    const now = Date.now();
    const defaultTtl =
      input.cache_ttl_sec ??
      (input.runner_mode === 'native' ? CACHE_TTL_1H_SEC : CACHE_TTL_5M_SEC);
    this.db
      .prepare(
        `INSERT INTO sessions (
          id, project_id, task_id, remote_host_id, runner_mode, agent_cli, model, effort, fast_mode,
          permission_mode, group_name, pinned, archived,
          claude_session_id, parent_session_id, origin_session_id, side,
          title, cwd, status, active_subagents, context_pct, cache_ttl_sec,
          last_active_at, last_cache_hit_rate, total_input_tokens, total_cache_read,
          total_cache_create, total_output_tokens, total_cost_usd, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, NULL, 0, 0, 0, 0, 0, 0, ?, ?)`,
      )
      .run(
        id,
        input.project_id,
        input.task_id ?? null,
        input.remote_host_id ?? null,
        input.runner_mode,
        input.agent_cli ?? 'claude',
        input.model ?? null,
        input.effort ?? 'default',
        input.fast_mode ? 1 : 0,
        input.permission_mode ?? 'ask',
        input.group_name?.trim() || null,
        input.pinned ? 1 : 0,
        input.archived ? 1 : 0,
        input.claude_session_id ?? null,
        input.parent_session_id ?? null,
        input.origin_session_id ?? null,
        input.side && input.origin_session_id ? 1 : 0,
        input.title,
        input.cwd,
        input.status ?? 'idle',
        defaultTtl,
        now,
        now,
      );
    return this.getSession(id)!;
  }

  public updateSession(
    id: string,
    patch: Partial<
      Pick<
        Session,
        | 'claude_session_id'
        | 'title'
        | 'status'
        | 'active_subagents'
        | 'context_pct'
        | 'cache_ttl_sec'
        | 'last_active_at'
        | 'last_cache_hit_rate'
        | 'group_name'
        | 'pinned'
        | 'archived'
        | 'permission_mode'
        | 'agent_cli'
        | 'model'
        | 'effort'
        | 'fast_mode'
      >
    >,
  ): Session | null {
    const existing = this.getSession(id);
    if (!existing) return null;
    const now = Date.now();
    const nextGroupName =
      patch.group_name !== undefined
        ? patch.group_name && patch.group_name.trim().length > 0
          ? patch.group_name.trim()
          : null
        : (existing.group_name ?? null);
    this.db
      .prepare(
        `UPDATE sessions
         SET claude_session_id = ?, title = ?, status = ?, active_subagents = ?,
             context_pct = ?, cache_ttl_sec = ?, last_active_at = ?, last_cache_hit_rate = ?,
             group_name = ?, pinned = ?, archived = ?, permission_mode = ?,
             agent_cli = ?, model = ?, effort = ?, fast_mode = ?,
             updated_at = ?
         WHERE id = ?`,
      )
      .run(
        patch.claude_session_id !== undefined
          ? patch.claude_session_id
          : existing.claude_session_id,
        patch.title !== undefined ? patch.title : existing.title,
        patch.status ?? existing.status,
        patch.active_subagents ?? existing.active_subagents,
        patch.context_pct ?? existing.context_pct,
        patch.cache_ttl_sec ?? existing.cache_ttl_sec,
        patch.last_active_at !== undefined ? patch.last_active_at : existing.last_active_at,
        patch.last_cache_hit_rate ?? existing.last_cache_hit_rate,
        nextGroupName,
        patch.pinned !== undefined ? (patch.pinned ? 1 : 0) : existing.pinned ? 1 : 0,
        patch.archived !== undefined ? (patch.archived ? 1 : 0) : existing.archived ? 1 : 0,
        patch.permission_mode ?? existing.permission_mode ?? 'ask',
        patch.agent_cli ?? existing.agent_cli ?? 'claude',
        patch.model !== undefined ? patch.model : (existing.model ?? null),
        patch.effort ?? existing.effort ?? 'default',
        patch.fast_mode !== undefined ? (patch.fast_mode ? 1 : 0) : existing.fast_mode ? 1 : 0,
        now,
        id,
      );
    return this.getSession(id);
  }

  public renameSessionGroup(
    projectId: string,
    oldGroup: string,
    newGroup: string | null,
  ): Session[] {
    const trimmedOld = oldGroup.trim();
    if (!trimmedOld) return [];
    const normalizedNew =
      typeof newGroup === 'string' && newGroup.trim().length > 0 ? newGroup.trim() : null;
    const now = Date.now();
    const affectedRows = this.db
      .prepare('SELECT id FROM sessions WHERE project_id = ? AND group_name = ?')
      .all(projectId, trimmedOld) as Array<{ id: string }>;
    if (affectedRows.length === 0) return [];
    this.db
      .prepare(
        'UPDATE sessions SET group_name = ?, updated_at = ? WHERE project_id = ? AND group_name = ?',
      )
      .run(normalizedNew, now, projectId, trimmedOld);
    return affectedRows
      .map((r) => this.getSession(r.id))
      .filter((s): s is Session => s !== null);
  }

  public applySessionUsage(
    id: string,
    usage: UsageDelta,
    nowMs = Date.now(),
  ): { session: Session; cacheTtlSec: number; cacheHitRate: number; costUsd: number | null } | null {
    const existing = this.getSession(id);
    if (!existing) return null;
    // A subagent has a prompt and a cache of its own; only its spending counts here.
    if (usage.isSubagent) {
      const costUsd = deltaCostUsd(usage);
      this.addToTotals(id, usage, costUsd, nowMs);
      return {
        session: this.getSession(id)!, cacheTtlSec: existing.cache_ttl_sec,
        cacheHitRate: existing.last_cache_hit_rate, costUsd,
      };
    }

    let cacheTtlSec = existing.cache_ttl_sec;
    if (usage.ephemeral1hTokens && usage.ephemeral1hTokens > 0) {
      cacheTtlSec = CACHE_TTL_1H_SEC;
    } else if (usage.ephemeral5mTokens && usage.ephemeral5mTokens > 0) {
      cacheTtlSec = CACHE_TTL_5M_SEC;
    }

    const cacheableTotal =
      usage.inputTokens + usage.cacheReadTokens + usage.cacheCreateTokens;
    const requestRate = usage.requestCacheHitRate !== undefined ? usage.requestCacheHitRate
      : cacheableTotal > 0 ? usage.cacheReadTokens / cacheableTotal : null;
    const cacheHitRate = requestRate === null ? existing.last_cache_hit_rate : Number(requestRate.toFixed(4));
    const costUsd = deltaCostUsd(usage, existing.model);
    if (usage.contextTokens) {
      const { context_model } = this.db.prepare('SELECT context_model FROM sessions WHERE id = ?').get(id) as { context_model: string | null };
      // What the CLI itself said about this model is better than the table.
      // Codex reports its real context window via the limits reader, not the Claude pricing table.
      const same = usage.codexSnapshot || !usage.model || context_model === usage.model;
      this.saveContext(id, { tokens: usage.contextTokens, ...(same ? {} : { model: usage.model, window: contextWindow(usage.model) }) });
    }
    this.db
      .prepare(
        `UPDATE sessions
         SET cache_ttl_sec = ?, last_active_at = ?, last_cache_hit_rate = ?, last_request_cache_hit_rate = ?,
             context_pct = COALESCE(?, context_pct)
         WHERE id = ?`,
      )
      .run(
        cacheTtlSec, nowMs, cacheHitRate, requestRate, usage.contextPct ?? null, id,
      );
    this.addToTotals(id, usage, costUsd, nowMs);
    return { session: this.getSession(id)!, cacheTtlSec, cacheHitRate, costUsd };
  }

  /** Keep the usage ledger and its totals atomic; the byte cursor may lag this checkpoint. */
  public recordSessionUsage(id: string, usage: UsageDelta): { session: Session; event: SessionEvent } | null {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const snapshot = usage.codexSnapshot;
      const previous = snapshot && this.codexUsageSnapshot(id, snapshot.recordId);
      // The persisted checkpoint wins if an observer is replaying after a stale byte cursor.
      if (snapshot && previous) {
        const delta = {
          inputTokens: snapshot.inputTokens - previous.inputTokens,
          cacheReadTokens: snapshot.cacheReadTokens - previous.cacheReadTokens,
          cacheCreateTokens: snapshot.cacheCreateTokens - previous.cacheCreateTokens,
          outputTokens: snapshot.outputTokens - previous.outputTokens,
        };
        const counts = Object.values(delta);
        if (counts.some((n) => n < 0) || counts.every((n) => n === 0)) {
          this.db.exec('COMMIT');
          return null;
        }
        usage = { ...usage, ...delta };
      }
      const result = this.applySessionUsage(id, usage);
      const event = result && this.appendEvent({
        session_id: id, kind: 'usage', created_at: usage.at,
        payload: { usage, cacheTtlSec: result.cacheTtlSec, cacheHitRate: result.cacheHitRate },
      });
      this.db.exec('COMMIT');
      return result && event ? { session: result.session, event } : null;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  /** Keeps the percentage in step with its two numbers. Returns the chat when something changed. */
  public saveContext(id: string, patch: { tokens?: number; window?: number | null; model?: string }): Session | null {
    const before = this.getSession(id);
    if (!before) return null;
    const tokens = patch.tokens ?? before.context_tokens;
    const window = patch.window !== undefined ? patch.window : before.context_window;
    const pct = tokens && window ? Math.min(100, Number(((tokens / window) * 100).toFixed(1))) : 0;
    // Transcripts leave out the "[1m]" that the status line reports.
    this.db.prepare('UPDATE sessions SET context_tokens = ?, context_window = ?, context_pct = ?, context_model = COALESCE(?, context_model) WHERE id = ?')
      .run(tokens ?? null, window ?? null, pct, patch.model?.replace(/\[.*\]$/, '') ?? null, id);
    return before.context_tokens === tokens && before.context_window === window && before.context_pct === pct ? null : this.getSession(id);
  }

  public listAgentLimits(): Array<{ host_id: string; agent: string; data_json: string }> {
    return this.db.prepare('SELECT * FROM agent_limits').all() as Array<{ host_id: string; agent: string; data_json: string }>;
  }

  public saveAgentLimits(hostId: string, agent: string, data: object): void {
    this.db.prepare('INSERT OR REPLACE INTO agent_limits (host_id, agent, data_json) VALUES (?, ?, ?)').run(hostId, agent, JSON.stringify(data));
  }

  private addToTotals(id: string, usage: UsageDelta, costUsd: number | null, nowMs: number): void {
    this.db
      .prepare(
        `UPDATE sessions
         SET total_input_tokens = total_input_tokens + ?,
             total_cache_read = total_cache_read + ?,
             total_cache_create = total_cache_create + ?,
             total_output_tokens = total_output_tokens + ?,
             total_cost_usd = total_cost_usd + ?,
             updated_at = ?
         WHERE id = ?`,
      )
      .run(usage.inputTokens, usage.cacheReadTokens, usage.cacheCreateTokens, usage.outputTokens, costUsd ?? 0, nowMs, id);
  }

  /**
   * Bring a subagent's run up to its transcript, and its chat by the difference.
   * The run is the ledger: reading the transcript again adds nothing. Its usage
   * event is one per day and grows, so that long runs do not flood the chat.
   */
  public recordRunUsage(id: string, totals: Partial<Run>, at: number): { run: Run; delta: UsageDelta | null } | null {
    const before = this.flow.getRun(id);
    if (!before) return null;
    const grown = (key: 'input_tokens' | 'cache_read_tokens' | 'cache_write_tokens' | 'output_tokens') =>
      (totals[key] ?? before[key]) - before[key];
    const cost = totals.cost_usd ?? null;
    const delta: UsageDelta = {
      inputTokens: grown('input_tokens'), cacheReadTokens: grown('cache_read_tokens'),
      cacheCreateTokens: grown('cache_write_tokens'), outputTokens: grown('output_tokens'),
      costUsd: cost === null ? null : cost - (before.cost_usd ?? 0),
      model: totals.model ?? before.model ?? undefined, isSubagent: true, at,
    };
    const changed = delta.inputTokens || delta.cacheReadTokens || delta.cacheCreateTokens || delta.outputTokens;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const run = this.flow.updateRun(id, totals)!;
      const session = run.session_id && changed ? this.applySessionUsage(run.session_id, delta) : null;
      if (session) {
        const { dayStartMs } = formatLocalDate(at);
        const row = this.db.prepare(`SELECT id, payload_json FROM events WHERE session_id = ? AND kind = 'usage'
          AND created_at >= ? AND created_at < ? AND json_extract(payload_json, '$.runId') = ?`)
          .get(run.session_id, dayStartMs, dayStartMs + 86_400_000, id) as { id: number; payload_json: string } | undefined;
        const old = row && safeJsonParse<UsageEventPayload | null>(row.payload_json, null)?.usage;
        const sum = old ? {
          ...delta,
          inputTokens: old.inputTokens + delta.inputTokens, cacheReadTokens: old.cacheReadTokens + delta.cacheReadTokens,
          cacheCreateTokens: old.cacheCreateTokens + delta.cacheCreateTokens, outputTokens: old.outputTokens + delta.outputTokens,
          costUsd: delta.costUsd == null && old.costUsd == null ? null : (old.costUsd ?? 0) + (delta.costUsd ?? 0),
        } : delta;
        const payload = { usage: sum, cacheTtlSec: session.cacheTtlSec, cacheHitRate: session.cacheHitRate, runId: id };
        if (row) this.db.prepare('UPDATE events SET payload_json = ? WHERE id = ?').run(JSON.stringify(payload), row.id);
        else this.appendEvent({ session_id: run.session_id!, kind: 'usage', parent_tool_use_id: run.tool_use_id, payload, created_at: at });
      }
      this.db.exec('COMMIT');
      return { run, delta: changed ? delta : null };
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  public deleteSession(id: string): boolean {
    const res = this.db.prepare('DELETE FROM sessions WHERE id = ?').run(id);
    return Number(res.changes) > 0;
  }

  /** Puts a chat under another one in the side bar, or back on top with null. Checks nothing: see originProblem. */
  public setSessionOrigin(id: string, origin: string | null): Session | null {
    this.db.prepare('UPDATE sessions SET origin_session_id = ?, side = 0, updated_at = ? WHERE id = ?').run(origin, Date.now(), id);
    return this.getSession(id);
  }

  /** The chats directly under this one. */
  public listSessionChildren(id: string): Session[] {
    return (this.db.prepare(`SELECT ${SESSION_COLUMNS} WHERE sessions.origin_session_id = ? ORDER BY sessions.created_at`).all(id) as RawRow[]).map(mapSession);
  }

  public deleteSessionCascade(id: string, options: { strand?: boolean } = {}): boolean {
    return this.flow.atomic(() => {
      const session = this.getSession(id);
      const { tasks, items } = options.strand === false ? { tasks: [], items: [] } : this.unfinishedOf(id);
      const deleted = this.deleteSessionRows(id);
      this.strand(tasks, items, `来源对话${session ? `「${session.title}」` : ''}已删除，还没做完；工作树和分支都还在`);
      return deleted;
    });
  }

  /** What stops when this chat goes away. A lane that is just being handed in finishes without it. */
  public unfinishedOf(sessionId: string): { tasks: Task[]; items: Item[] } {
    const tasks = (this.db.prepare(`SELECT * FROM tasks WHERE session_id = ?
      AND status IN ('ready','running','verifying','repairing','interrupted','frozen') ORDER BY created_at, lane_key`).all(sessionId) as RawRow[]).map(mapTask)
      .filter((x) => {
        const blocks = x.status === 'verifying' ? this.flow.pinnedPipeline('tasks', x.id)?.lane.filter((b) => b.on && b.kind !== 'discuss') : undefined;
        return !blocks || !['open_pr', 'merge', undefined].includes(blocks[x.block_index ?? 0]?.kind);
      });
    const ids = new Set(tasks.map((x) => x.id));
    return { tasks, items: [...tasks.flatMap((x) => this.flow.listItems({ taskId: x.id })), ...this.flow.listItems({ sessionId }).filter((x) => !x.task_id && x.status === 'doing')]
      .filter((x) => (x.task_id === null || ids.has(x.task_id)) && ['todo', 'doing', 'blocked'].includes(x.status)) };
  }

  /**
   * Nobody goes on with these by themselves: the lanes stop where they are, and their requirements ask for the user.
   * Only records change; worktrees and branches stay.
   */
  public strand(tasks: Task[], items: Item[], reason: string): NeedsYouItem[] {
    return this.flow.atomic(() => {
      const cards: NeedsYouItem[] = [];
      const pending = this.listNeedsYou({ status: 'pending' });
      for (const task of tasks) {
        const mine = items.filter((x) => x.task_id === task.id);
        if (task.status !== 'frozen' && task.status !== 'interrupted') this.updateTask(task.id, { status: 'interrupted' });
        for (const run of this.flow.listRuns({ taskId: task.id })) {
          if (run.kind !== 'agent' && (run.status === 'running' || run.status === 'waiting')) this.flow.updateRun(run.id, { status: 'interrupted', ended_at: Date.now() });
        }
        if (!mine.length || pending.some((x) => x.kind === 'blocked' && (x.task_id === task.id || (Array.isArray(x.payload.taskIds) && x.payload.taskIds.includes(task.id))))) continue;
        const before = mine.find((x) => x.status === 'blocked')?.note;
        cards.push(this.createNeedsYou({
          session_id: `task:${task.id}`, task_id: task.id, kind: 'blocked', title: `需要你处理：${task.title}`,
          payload: { reason: 'lane_blocked', taskId: task.id, detail: before ? `${reason}。之前停下是因为：${before}` : reason, worktreePath: task.worktree_path, branchName: task.branch_name },
        }));
      }
      for (const x of items) if (x.status !== 'blocked') this.flow.updateItem(x.id, { status: 'blocked', note: reason });
      return cards;
    });
  }

  private deleteSessionRows(id: string): boolean {
    // Its lane chats stay where it was: under its own origin, or on top.
    this.db.prepare('UPDATE sessions SET side = 0, origin_session_id = (SELECT origin_session_id FROM sessions WHERE id = ?) WHERE origin_session_id = ?').run(id, id);
    this.db.prepare('DELETE FROM events WHERE session_id = ?').run(id);
    this.db.prepare('DELETE FROM artifact_files WHERE artifact_id IN (SELECT id FROM artifacts WHERE session_id = ?)').run(id);
    this.db.prepare('DELETE FROM artifacts WHERE session_id = ?').run(id);
    this.db.prepare('DELETE FROM needs_you WHERE session_id = ?').run(id);
    this.db.prepare('DELETE FROM outbox WHERE session_id = ?').run(id);
    // Runs that belong to a lane stay: they are part of what it cost.
    this.db.prepare('DELETE FROM runs WHERE session_id = ? AND task_id IS NULL').run(id);
    this.db.prepare("UPDATE tasks SET session_id = NULL, status = CASE WHEN status IN ('running','repairing') THEN 'interrupted' ELSE status END WHERE session_id = ?").run(id);
    return this.deleteSession(id);
  }

  /** Usage stays: a turn taken back was still paid for. */
  public deleteEventsAfter(sessionId: string, maxKeepEventId: number): number {
    const res = this.db
      .prepare("DELETE FROM events WHERE session_id = ? AND id > ? AND kind <> 'usage'")
      .run(sessionId, maxKeepEventId);
    return Number(res.changes);
  }

  public deleteEventsFrom(sessionId: string, fromEventId: number): number {
    const res = this.db
      .prepare("DELETE FROM events WHERE session_id = ? AND id >= ? AND kind <> 'usage'")
      .run(sessionId, fromEventId);
    return Number(res.changes);
  }

  /** Usage stays behind: the copy did not spend it. */
  public cloneSessionEvents(
    sourceSessionId: string,
    targetSessionId: string,
    upToEventId?: number,
  ): number {
    const rows =
      typeof upToEventId === 'number' && Number.isFinite(upToEventId)
        ? (this.db
            .prepare(
              "SELECT kind, parent_tool_use_id, payload_json, created_at FROM events WHERE session_id = ? AND id <= ? AND kind <> 'usage' ORDER BY id ASC",
            )
            .all(sourceSessionId, upToEventId) as RawRow[])
        : (this.db
            .prepare(
              "SELECT kind, parent_tool_use_id, payload_json, created_at FROM events WHERE session_id = ? AND kind <> 'usage' ORDER BY id ASC",
            )
            .all(sourceSessionId) as RawRow[]);
    const insertStmt = this.db.prepare(
      'INSERT INTO events (session_id, kind, parent_tool_use_id, payload_json, created_at) VALUES (?, ?, ?, ?, ?)',
    );
    for (const row of rows) {
      insertStmt.run(
        targetSessionId,
        asString(row.kind),
        asNullableString(row.parent_tool_use_id),
        asString(row.payload_json, '{}'),
        asNumber(row.created_at, Date.now()),
      );
    }
    return rows.length;
  }

  // ---- Events ----

  public appendEvent<TPayload = Record<string, unknown>>(input: {
    session_id: string;
    kind: EventKind;
    parent_tool_use_id?: string | null;
    payload: TPayload;
    created_at?: number;
  }): SessionEvent<TPayload> {
    const createdAt = input.created_at ?? Date.now();
    // Bookkeeping no longer gets here as a message, so this one is the user's own words: see visibleEvents.
    const { text } = input.payload as { text?: unknown };
    if (input.kind === 'user' && typeof text === 'string' && readInternalText(text)) {
      input = { ...input, payload: { ...input.payload, verbatim: true } };
    }
    const res = this.db
      .prepare(
        `INSERT INTO events (session_id, kind, parent_tool_use_id, payload_json, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(
        input.session_id,
        input.kind,
        input.parent_tool_use_id ?? null,
        JSON.stringify(input.payload),
        createdAt,
      );
    const id = Number(res.lastInsertRowid);
    return {
      id,
      session_id: input.session_id,
      kind: input.kind,
      parent_tool_use_id: input.parent_tool_use_id ?? null,
      payload: input.payload,
      created_at: createdAt,
    };
  }

  public transcriptCursor(sessionId: string): NonNullable<RunnerCallbacks['transcriptCursor']> {
    const row = this.db.prepare('SELECT transcript_offset, agent_cli, claude_session_id FROM sessions WHERE id = ?')
      .get(sessionId) as { transcript_offset: number; agent_cli: AgentCli; claude_session_id: string | null } | undefined;
    if (row?.agent_cli === 'codex' && row.claude_session_id) {
      return { offset: row.transcript_offset, through: 0, codexSnapshot: this.codexUsageSnapshot(sessionId, row.claude_session_id) };
    }
    if (row?.transcript_offset) return { offset: row.transcript_offset, through: 0, lastUsage: this.lastRequest(sessionId) };
    // Older databases have no byte cursor. Use timestamps from the transcript,
    // not local wall time (the SSH host's clock may differ).
    const last = this.db.prepare(`SELECT created_at FROM events WHERE session_id = ?
      AND kind = 'assistant' AND json_extract(payload_json, '$.messageId') IS NOT NULL
      ORDER BY id DESC LIMIT 1`).get(sessionId) as { created_at: number } | undefined;
    return { offset: 0, through: last?.created_at ?? 0 };
  }

  private codexUsageSnapshot(sessionId: string, recordId: string): UsageDelta['codexSnapshot'] {
    const row = this.db.prepare(`SELECT json_extract(payload_json, '$.usage.codexSnapshot') AS snapshot
      FROM events WHERE session_id = ? AND kind = 'usage'
        AND json_extract(payload_json, '$.usage.codexSnapshot.recordId') = ? ORDER BY id DESC LIMIT 1`)
      .get(sessionId, recordId) as { snapshot: string } | undefined;
    return row && JSON.parse(row.snapshot) as UsageDelta['codexSnapshot'];
  }

  /** What the newest request has been charged so far; its last lines may still be unread. */
  private lastRequest(sessionId: string): UsageDelta | undefined {
    const rows = this.db.prepare(`SELECT payload_json FROM events WHERE session_id = ? AND kind = 'usage'
      AND json_extract(payload_json, '$.usage.messageId') = (SELECT json_extract(payload_json, '$.usage.messageId') FROM events
        WHERE session_id = ? AND kind = 'usage' AND json_extract(payload_json, '$.usage.messageId') IS NOT NULL ORDER BY id DESC LIMIT 1)`)
      .all(sessionId, sessionId) as Array<{ payload_json: string }>;
    const deltas = rows.map((r) => (JSON.parse(r.payload_json) as UsageEventPayload).usage);
    if (deltas.length === 0) return undefined;
    const sum = (key: 'inputTokens' | 'cacheReadTokens' | 'cacheCreateTokens' | 'outputTokens' | 'ephemeral1hTokens') =>
      deltas.reduce((n, d) => n + (d[key] ?? 0), 0);
    return {
      messageId: deltas[0].messageId, inputTokens: sum('inputTokens'), cacheReadTokens: sum('cacheReadTokens'),
      cacheCreateTokens: sum('cacheCreateTokens'), outputTokens: sum('outputTokens'), ephemeral1hTokens: sum('ephemeral1hTokens'),
      costUsd: deltas.some((d) => d.costUsd == null) ? null : deltas.reduce((n, d) => n + d.costUsd!, 0),
    };
  }

  public saveTranscriptOffset(sessionId: string, offset: number): void {
    this.db.prepare('UPDATE sessions SET transcript_offset = ? WHERE id = ?').run(offset, sessionId);
  }

  public outbox(sessionId: string): MessageOutbox {
    return {
      list: () => this.db.prepare('SELECT id, text FROM outbox WHERE session_id = ? ORDER BY seq').all(sessionId)
        .map((row) => ({ id: String((row as RawRow).id), text: String((row as RawRow).text) })),
      add: (text) => {
        const id = randomUUID();
        const tasks = this.outboxTasks.getStore();
        this.db.prepare('INSERT INTO outbox (id, session_id, text, created_at, task_ids_json) VALUES (?, ?, ?, ?, ?)')
          .run(id, sessionId, text, Date.now(), tasks ? JSON.stringify(tasks) : null);
        return id;
      },
      remove: (id) => { this.db.prepare('DELETE FROM outbox WHERE id = ?').run(id); },
      clear: () => { this.db.prepare('DELETE FROM outbox WHERE session_id = ?').run(sessionId); },
    };
  }

  public sendingForTasks<T>(taskIds: string[], send: () => T): T {
    return this.outboxTasks.run(taskIds, send);
  }

  public removeTaskMessages(taskId: string): string[] {
    const rows = this.db.prepare(`DELETE FROM outbox WHERE EXISTS (
      SELECT 1 FROM json_each(outbox.task_ids_json) WHERE value = ?
    ) RETURNING task_ids_json`).all(taskId) as Array<{ task_ids_json: string }>;
    return [...new Set(rows.flatMap((row) => safeJsonParse<string[]>(row.task_ids_json, [])).filter((id) => id !== taskId))];
  }

  public unlinkDeletedTask(taskId: string): Session[] {
    const rows = this.db.prepare(`UPDATE sessions SET task_id = NULL, updated_at = ?
      WHERE task_id = ? RETURNING id`).all(Date.now(), taskId) as Array<{ id: string }>;
    return rows.map((row) => this.getSession(row.id)!);
  }

  /** When the newest system event with one of these codes was written. */
  public lastEventAt(sessionId: string, codes: string[]): number | null {
    const row = this.db.prepare(`SELECT MAX(created_at) AS at FROM events WHERE session_id = ? AND kind = 'system'
      AND json_extract(payload_json, '$.code') IN (${codes.map(() => '?').join(', ')})`).get(sessionId, ...codes) as RawRow | undefined;
    return row?.at == null ? null : Number(row.at);
  }

  public hasEventCode(sessionId: string, code: string): boolean {
    return Boolean(this.db.prepare(`SELECT 1 FROM events WHERE session_id = ? AND kind = 'system'
      AND json_extract(payload_json, '$.code') = ? LIMIT 1`).get(sessionId, code));
  }

  /** `standing`: the one that holds for later messages too, not one that came with a single message. */
  public hasFlowNote(sessionId: string, standing = true): boolean {
    return Boolean(this.db.prepare(`SELECT 1 FROM events WHERE session_id = ? AND kind = 'user'
      AND json_extract(payload_json, '$.flow') IN (${standing ? "'auto'" : "'auto', 'train'"}) LIMIT 1`).get(sessionId));
  }

  /** How the plan was to be talked over, as the chat was last told together with the rules for splitting. */
  public lastDiscuss(sessionId: string): DiscussBrief | undefined {
    const row = this.db.prepare(`SELECT json_extract(payload_json, '$.discuss') AS discuss FROM events WHERE session_id = ? AND kind = 'user'
      AND json_extract(payload_json, '$.flow') IN ('auto', 'train') ORDER BY id DESC LIMIT 1`).get(sessionId) as { discuss: string | null } | undefined;
    return row?.discuss ? JSON.parse(row.discuss) as DiscussBrief : undefined;
  }

  /** A chat that boards requirements repeatedly points at its latest task. */
  public linkSessionTask(sessionId: string, taskId: string): Session | null {
    this.db.prepare('UPDATE sessions SET task_id = ?, updated_at = ? WHERE id = ?').run(taskId, Date.now(), sessionId);
    return this.getSession(sessionId);
  }

  public listEvents(
    sessionId: string,
    options?: { afterId?: number; limit?: number },
  ): SessionEvent[] {
    const afterId = options?.afterId ?? 0;
    const limit = options?.limit ?? 1000;
    if (afterId > 0) {
      const rows = this.db
        .prepare(
          `SELECT * FROM events
           WHERE session_id = ? AND id > ?
           ORDER BY id ASC
           LIMIT ?`,
        )
        .all(sessionId, afterId, limit) as RawRow[];
      return this.visibleInContext(sessionId, rows);
    }
    const rows = this.db
      .prepare(
        `SELECT * FROM (
           SELECT * FROM events
           WHERE session_id = ?
           ORDER BY id DESC
           LIMIT ?
         )
         ORDER BY id ASC`,
      )
      .all(sessionId, limit) as RawRow[];
    return this.visibleInContext(sessionId, rows);
  }

  /** Whether a row is shown can depend on the ones before it, which a partial read leaves out. */
  private visibleInContext(sessionId: string, rows: RawRow[]): SessionEvent[] {
    if (rows.length === 0) return [];
    const first = asNumber(rows[0].id);
    const before = this.db
      .prepare('SELECT * FROM events WHERE session_id = ? AND id < ? ORDER BY id DESC LIMIT 100')
      .all(sessionId, first) as RawRow[];
    return visibleEvents([...before.reverse(), ...rows]).filter((e) => e.id >= first);
  }

  public getEvent(id: number): SessionEvent | null {
    const row = this.db.prepare('SELECT * FROM events WHERE id = ?').get(id) as
      | RawRow
      | undefined;
    return row ? mapEvent(row) : null;
  }

  // ---- Needs You ----

  public listNeedsYou(filters?: {
    status?: NeedsYouStatus;
    kind?: NeedsYouKind;
    sessionId?: string;
  }): NeedsYouItem[] {
    const clauses: string[] = [];
    const params: SQLInputValue[] = [];
    if (filters?.status) {
      clauses.push('status = ?');
      params.push(filters.status);
    }
    if (filters?.kind) {
      clauses.push('kind = ?');
      params.push(filters.kind);
    }
    if (filters?.sessionId) {
      clauses.push('session_id = ?');
      params.push(filters.sessionId);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db
      .prepare(`SELECT * FROM needs_you ${where} ORDER BY created_at DESC`)
      .all(...params) as RawRow[];
    return rows.map(mapNeedsYou);
  }

  public countPendingNeedsYou(sessionId?: string): number {
    if (sessionId) {
      const row = this.db
        .prepare(
          "SELECT COUNT(*) AS cnt FROM needs_you WHERE status = 'pending' AND session_id = ?",
        )
        .get(sessionId) as RawRow | undefined;
      return asNumber(row?.cnt);
    }
    const row = this.db
      .prepare("SELECT COUNT(*) AS cnt FROM needs_you WHERE status = 'pending'")
      .get() as RawRow | undefined;
    return asNumber(row?.cnt);
  }

  public getNeedsYou(id: string): NeedsYouItem | null {
    const row = this.db.prepare('SELECT * FROM needs_you WHERE id = ?').get(id) as
      | RawRow
      | undefined;
    return row ? mapNeedsYou(row) : null;
  }

  public createNeedsYou(input: {
    id?: string;
    session_id: string;
    task_id?: string | null;
    kind: NeedsYouKind;
    title: string;
    payload: Record<string, unknown>;
    status?: NeedsYouStatus;
  }): NeedsYouItem {
    const id = input.id ?? `ny_${randomUUID().slice(0, 8)}`;
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO needs_you (id, session_id, task_id, kind, title, payload_json, status, resolution_json, created_at, resolved_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, NULL)`,
      )
      .run(
        id,
        input.session_id,
        input.task_id ?? null,
        input.kind,
        input.title,
        JSON.stringify(input.payload),
        input.status ?? 'pending',
        now,
      );
    return this.getNeedsYou(id)!;
  }

  public updateNeedsYouPayload(id: string, payload: Record<string, unknown>): NeedsYouItem | null {
    this.db.prepare('UPDATE needs_you SET payload_json = ? WHERE id = ?').run(JSON.stringify(payload), id);
    return this.getNeedsYou(id);
  }

  public moveNeedsYou(id: string, taskId: string, payload: Record<string, unknown>): NeedsYouItem | null {
    this.db.prepare('UPDATE needs_you SET task_id = ?, payload_json = ? WHERE id = ? AND status = ?')
      .run(taskId, JSON.stringify(payload), id, 'pending');
    return this.getNeedsYou(id);
  }

  public resolveNeedsYou(
    id: string,
    resolution: NeedsYouResolution,
    status: Extract<NeedsYouStatus, 'resolved' | 'dismissed'> = 'resolved',
  ): NeedsYouItem | null {
    const existing = this.getNeedsYou(id);
    if (!existing) return null;
    const now = Date.now();
    this.db
      .prepare(
        `UPDATE needs_you
         SET status = ?, resolution_json = ?, resolved_at = ?
         WHERE id = ?`,
      )
      .run(status, JSON.stringify(resolution), now, id);
    return this.getNeedsYou(id);
  }

  // ---- Artifacts ----

  public listArtifacts(sessionId: string): Artifact[] {
    const rows = this.db
      .prepare('SELECT * FROM artifacts WHERE session_id = ? ORDER BY id ASC')
      .all(sessionId) as RawRow[];
    return rows.map(mapArtifact);
  }

  public listArtifactsByTask(taskId: string): Artifact[] {
    const rows = this.db
      .prepare('SELECT * FROM artifacts WHERE task_id = ? ORDER BY id ASC')
      .all(taskId) as RawRow[];
    return rows.map(mapArtifact);
  }

  public getArtifact(id: number): Artifact | null {
    const row = this.db.prepare('SELECT * FROM artifacts WHERE id = ?').get(id) as
      | RawRow
      | undefined;
    return row ? mapArtifact(row) : null;
  }

  /** Automatic file notices retain their identity across turns (and SSE updates). */
  public recordFileArtifact(session: Session, ref: string, kind: 'file_create' | 'file_edit', meta: Record<string, unknown> = {}): Artifact {
    const row = this.db.prepare(
      "SELECT * FROM artifacts WHERE session_id = ? AND path_or_ref = ? AND kind IN ('doc','file_create','file_edit') ORDER BY id LIMIT 1",
    ).get(session.id, ref) as RawRow | undefined;
    if (!row) return this.createArtifact({ session_id: session.id, task_id: session.task_id, kind, path_or_ref: ref, meta });
    const existing = mapArtifact(row);
    this.db.prepare('UPDATE artifacts SET meta_json = ? WHERE id = ?')
      .run(JSON.stringify({ ...existing.meta, ...meta, updated_at: Date.now() }), existing.id);
    return this.getArtifact(existing.id)!;
  }

  public bindArtifactFile(artifact: Artifact, root: string, file: string): void {
    this.db.prepare('INSERT OR REPLACE INTO artifact_files (artifact_id, ref, root, file) VALUES (?, ?, ?, ?)')
      .run(artifact.id, artifact.path_or_ref, root, file);
  }

  public artifactFile(sessionId: string, id: number): { root: string; file: string } | null {
    return (this.db.prepare(
      'SELECT f.root, f.file FROM artifact_files f JOIN artifacts a ON a.id = f.artifact_id AND a.path_or_ref = f.ref WHERE a.session_id = ? AND a.id = ?',
    ).get(sessionId, id) as { root: string; file: string } | undefined) ?? null;
  }

  public updateArtifact(
    id: number,
    patch: {
      path_or_ref?: string;
      summary?: string | null;
      meta?: Record<string, unknown>;
    },
  ): Artifact | null {
    const existing = this.getArtifact(id);
    if (!existing) return null;
    const nextPath = patch.path_or_ref !== undefined ? patch.path_or_ref : existing.path_or_ref;
    if (nextPath !== existing.path_or_ref) this.db.prepare('DELETE FROM artifact_files WHERE artifact_id = ?').run(id);
    const nextSummary = patch.summary !== undefined ? patch.summary : existing.summary;
    const nextMeta = patch.meta !== undefined ? { ...existing.meta, ...patch.meta } : existing.meta;
    this.db
      .prepare('UPDATE artifacts SET path_or_ref = ?, summary = ?, meta_json = ? WHERE id = ?')
      .run(nextPath, nextSummary, JSON.stringify(nextMeta), id);
    return this.getArtifact(id);
  }

  public deleteArtifact(id: number): boolean {
    this.db.prepare('DELETE FROM artifact_files WHERE artifact_id = ?').run(id);
    const res = this.db.prepare('DELETE FROM artifacts WHERE id = ?').run(id);
    return Number(res.changes) > 0;
  }

  public createArtifact(input: {
    session_id: string;
    task_id?: string | null;
    kind: ArtifactKind;
    path_or_ref: string;
    summary?: string | null;
    meta?: Record<string, unknown>;
  }): Artifact {
    const now = Date.now();
    const res = this.db
      .prepare(
        `INSERT INTO artifacts (session_id, task_id, kind, path_or_ref, summary, meta_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.session_id,
        input.task_id ?? null,
        input.kind,
        input.path_or_ref,
        input.summary ?? null,
        JSON.stringify(input.meta ?? {}),
        now,
      );
    const id = Number(res.lastInsertRowid);
    return {
      id,
      session_id: input.session_id,
      task_id: input.task_id ?? null,
      kind: input.kind,
      path_or_ref: input.path_or_ref,
      summary: input.summary ?? null,
      meta: input.meta ?? {},
      created_at: now,
    };
  }

  // ---- Tasks ----

  public listTasks(filters?: {
    projectId?: string;
    trainId?: string;
    status?: TaskStatus;
  }): Task[] {
    const clauses: string[] = [];
    const params: SQLInputValue[] = [];
    if (filters?.projectId) {
      clauses.push('project_id = ?');
      params.push(filters.projectId);
    }
    if (filters?.trainId) {
      clauses.push('train_id = ?');
      params.push(filters.trainId);
    }
    if (filters?.status) {
      clauses.push('status = ?');
      params.push(filters.status);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db
      .prepare(`SELECT * FROM tasks ${where} ORDER BY priority ASC, created_at ASC`)
      .all(...params) as RawRow[];
    return rows.map(mapTask);
  }

  public getTask(id: string): Task | null {
    const row = this.db.prepare('SELECT * FROM tasks WHERE id = ?').get(id) as
      | RawRow
      | undefined;
    return row ? mapTask(row) : null;
  }

  public createTask(input: CreateTaskRequest & { id?: string; status?: TaskStatus }): Task {
    const id = input.id ?? `tsk_${randomUUID().slice(0, 8)}`;
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO tasks (
          context_json, id, project_id, train_id, parent_task_id, github_issue_num,
          title, description, acceptance_json, depends_on_json, priority,
          exec_mode, runner_mode, status, retry_count, budget_usd, max_turns,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)`,
      )
      .run(
        input.context ? JSON.stringify(input.context) : null,
        id,
        input.project_id,
        input.train_id ?? null,
        input.parent_task_id ?? null,
        input.github_issue_num ?? null,
        input.title,
        input.description,
        JSON.stringify(input.acceptance ?? []),
        JSON.stringify(input.depends_on ?? []),
        input.priority ?? 2,
        input.exec_mode ?? 'worktree',
        input.runner_mode ?? 'native',
        input.status ?? 'backlog',
        input.budget_usd ?? DEFAULT_TASK_BUDGET_USD,
        input.max_turns ?? DEFAULT_TASK_MAX_TURNS,
        now,
        now,
      );
    return this.getTask(id)!;
  }

  public updateTask(
    id: string,
    patch: Partial<Omit<Task, 'id' | 'project_id' | 'created_at'>>,
  ): Task | null {
    const existing = this.getTask(id);
    if (!existing) return null;
    const now = Date.now();
    this.db
      .prepare(
        `UPDATE tasks
         SET train_id = ?, parent_task_id = ?, github_issue_num = ?,
             title = ?, description = ?, acceptance_json = ?, depends_on_json = ?,
             priority = ?, exec_mode = ?, runner_mode = ?, status = ?,
             session_id = ?, worktree_path = ?, branch_name = ?,
             base_sha = ?, candidate_sha = ?, pr_url = ?, gate_report_json = ?,
             retry_count = ?, budget_usd = ?, max_turns = ?, context_json = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        patch.train_id !== undefined ? patch.train_id : existing.train_id,
        patch.parent_task_id !== undefined ? patch.parent_task_id : existing.parent_task_id,
        patch.github_issue_num !== undefined
          ? patch.github_issue_num
          : existing.github_issue_num,
        patch.title ?? existing.title,
        patch.description ?? existing.description,
        JSON.stringify(patch.acceptance ?? existing.acceptance),
        JSON.stringify(patch.depends_on ?? existing.depends_on),
        patch.priority ?? existing.priority,
        patch.exec_mode ?? existing.exec_mode,
        patch.runner_mode ?? existing.runner_mode,
        patch.status ?? existing.status,
        patch.session_id !== undefined ? patch.session_id : existing.session_id,
        patch.worktree_path !== undefined ? patch.worktree_path : existing.worktree_path,
        patch.branch_name !== undefined ? patch.branch_name : existing.branch_name,
        patch.base_sha !== undefined ? patch.base_sha : existing.base_sha,
        patch.candidate_sha !== undefined ? patch.candidate_sha : existing.candidate_sha,
        patch.pr_url !== undefined ? patch.pr_url : existing.pr_url,
        patch.gate_report !== undefined
          ? patch.gate_report
            ? JSON.stringify(patch.gate_report)
            : null
          : existing.gate_report
            ? JSON.stringify(existing.gate_report)
            : null,
        patch.retry_count ?? existing.retry_count,
        patch.budget_usd ?? existing.budget_usd,
        patch.max_turns ?? existing.max_turns,
        (patch.context ?? existing.context) ? JSON.stringify(patch.context ?? existing.context) : null,
        now,
        id,
      );
    if (existing.context?.issueNumbers && patch.status === 'boarded') {
      this.db.prepare("UPDATE tasks SET status = 'done', updated_at = ? WHERE parent_task_id = ? AND project_id = ?")
        .run(now, id, existing.project_id);
    }
    return this.getTask(id);
  }

  public deleteTask(id: string): boolean {
    const res = this.db.prepare('DELETE FROM tasks WHERE id = ?').run(id);
    return Number(res.changes) > 0;
  }

  // ---- Schedules ----

  public listSchedules(projectId?: string): Schedule[] {
    if (projectId) {
      const rows = this.db
        .prepare('SELECT * FROM schedules WHERE project_id = ? ORDER BY created_at DESC')
        .all(projectId) as RawRow[];
      return rows.map(mapSchedule);
    }
    const rows = this.db
      .prepare('SELECT * FROM schedules ORDER BY created_at DESC')
      .all() as RawRow[];
    return rows.map(mapSchedule);
  }

  public getSchedule(id: string): Schedule | null {
    const row = this.db.prepare('SELECT * FROM schedules WHERE id = ?').get(id) as
      | RawRow
      | undefined;
    return row ? mapSchedule(row) : null;
  }

  public createSchedule(input: CreateScheduleRequest & { id?: string }): Schedule {
    const id = input.id ?? `sch_${randomUUID().slice(0, 8)}`;
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO schedules (
          id, project_id, name, cron_expr, timezone, missed_policy,
          max_tasks_run, auto_draft_pr, enabled, last_run_at, next_run_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?)`,
      )
      .run(
        id,
        input.project_id,
        input.name,
        input.cron_expr,
        input.timezone ?? 'Asia/Shanghai',
        input.missed_policy ?? 'skip',
        input.max_tasks_run ?? 3,
        input.auto_draft_pr ? 1 : 0,
        input.enabled === false ? 0 : 1,
        now,
      );
    return this.getSchedule(id)!;
  }

  public updateSchedule(
    id: string,
    patch: UpdateScheduleRequest & { last_run_at?: number | null; next_run_at?: number | null },
  ): Schedule | null {
    const existing = this.getSchedule(id);
    if (!existing) return null;
    this.db
      .prepare(
        `UPDATE schedules
         SET name = ?, cron_expr = ?, timezone = ?, missed_policy = ?,
             max_tasks_run = ?, auto_draft_pr = ?, enabled = ?,
             last_run_at = ?, next_run_at = ?
         WHERE id = ?`,
      )
      .run(
        patch.name ?? existing.name,
        patch.cron_expr ?? existing.cron_expr,
        patch.timezone ?? existing.timezone,
        patch.missed_policy ?? existing.missed_policy,
        patch.max_tasks_run ?? existing.max_tasks_run,
        patch.auto_draft_pr !== undefined
          ? patch.auto_draft_pr
            ? 1
            : 0
          : existing.auto_draft_pr
            ? 1
            : 0,
        patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : existing.enabled ? 1 : 0,
        patch.last_run_at !== undefined ? patch.last_run_at : existing.last_run_at,
        patch.next_run_at !== undefined ? patch.next_run_at : existing.next_run_at,
        id,
      );
    return this.getSchedule(id);
  }

  public deleteSchedule(id: string): boolean {
    const res = this.db.prepare('DELETE FROM schedules WHERE id = ?').run(id);
    return Number(res.changes) > 0;
  }

  // ---- Startup Reconciliation (0-Token, never auto-rerun) ----

  /** `mayStillRun`: CLIs that go on without Relay. Whoever looks for them calls `interruptLost` when one is gone. */
  public reconcileOnStartup(mayStillRun: (session: Session) => boolean = () => false): ReconcileResult {
    // Earlier native runners stayed "running" after a completed Claude turn.
    this.db.exec(`UPDATE sessions SET status = 'idle' WHERE status = 'running'
      AND runner_mode = 'native' AND agent_cli = 'claude' AND task_id IS NULL
      AND (SELECT json_extract(payload_json, '$.stopReason') FROM events
           WHERE session_id = sessions.id AND kind IN ('user','assistant','tool_use','tool_result')
           AND parent_tool_use_id IS NULL ORDER BY id DESC LIMIT 1) = 'end_turn'`);

    const interruptedSessions = (this.db.prepare("SELECT * FROM sessions WHERE status = 'running'").all() as RawRow[])
      .map(mapSession).filter((s) => !mayStillRun(s))
      .map((s) => this.interruptSession(s.id));
    // Lanes with a block_index are resumed by the flow engine.
    const interruptedTasks = (this.db
      .prepare("SELECT * FROM tasks WHERE status IN ('running', 'repairing', 'verifying') AND block_index IS NULL").all() as RawRow[])
      .map(mapTask)
      .filter((t) => {
        // Checks run inside Relay and never survive it.
        const session = t.status !== 'verifying' && t.session_id ? this.getSession(t.session_id) : null;
        return !session || !mayStillRun(session);
      })
      .map((t) => this.interruptTask(t).task);
    return { interruptedSessions, interruptedTasks };
  }

  /** The CLI behind this chat did not survive after all. */
  public interruptLost(sessionId: string): { session: Session | null; tasks: Task[]; needsYou: NeedsYouItem[] } {
    const current = this.getSession(sessionId);
    const session = current?.status === 'running' ? this.interruptSession(sessionId) : current;
    const done = (this.db
      .prepare("SELECT * FROM tasks WHERE session_id = ? AND status IN ('running', 'repairing') AND block_index IS NULL").all(sessionId) as RawRow[])
      .map((row) => this.interruptTask(mapTask(row)));
    return { session, tasks: done.map((x) => x.task), needsYou: done.map((x) => x.needsYou) };
  }

  /** Chats whose CLI may be in the middle of something. */
  public listUnfinishedSessions(): Session[] {
    return (this.db.prepare(`SELECT * FROM sessions WHERE archived = 0 AND runner_mode = 'native' AND (
        status IN ('running', 'needs_you') OR active_subagents > 0
        OR id IN (SELECT session_id FROM outbox)
        OR id IN (SELECT session_id FROM tasks WHERE status IN ('running', 'repairing')))
      ORDER BY updated_at DESC`).all() as RawRow[]).map(mapSession);
  }

  private interruptSession(id: string): Session {
    const now = Date.now();
    this.db.prepare("UPDATE sessions SET status = 'interrupted', active_subagents = 0, updated_at = ? WHERE id = ?").run(now, id);
    this.appendEvent({
      session_id: id,
      kind: 'system',
      payload: {
        level: 'warn',
        code: 'DAEMON_RESTART_INTERRUPTED',
        message: '检测到服务重启，原运行中会话已标记为 interrupted 并保留现场（不会自动重跑）。',
      },
      created_at: now,
    });
    return this.getSession(id)!;
  }

  private interruptTask(t: Task): { task: Task; needsYou: NeedsYouItem } {
    this.db.prepare("UPDATE tasks SET status = 'interrupted', updated_at = ? WHERE id = ?").run(Date.now(), t.id);
    const needsYou = this.createNeedsYou({
      session_id: t.session_id ?? `task:${t.id}`,
      task_id: t.id,
      kind: 'blocked',
      title: `任务因服务重启中断：${t.title}`,
      payload: {
        reason: 'daemon_restart_reconcile',
        previousStatus: t.status,
        worktreePath: t.worktree_path,
        branchName: t.branch_name,
      },
    });
    return { task: this.getTask(t.id)!, needsYou };
  }

  // ---- Insights Aggregation (0-Token invariant) ----

  public getInsightsToday(projectId?: string, nowMs = Date.now()): InsightsToday {
    const { dateStr, dayStartMs } = formatLocalDate(nowMs);

    const sessionRows = (
      projectId
        ? this.db
            .prepare(
              'SELECT * FROM sessions WHERE project_id = ? AND (updated_at >= ? OR created_at >= ?)',
            )
            .all(projectId, dayStartMs, dayStartMs)
        : this.db
            .prepare('SELECT * FROM sessions WHERE updated_at >= ? OR created_at >= ?')
            .all(dayStartMs, dayStartMs)
    ) as RawRow[];
    const todaySessions = sessionRows.map(mapSession);

    const usageEventRows = (
      projectId
        ? this.db
            .prepare(
              `SELECT e.*, s.model AS session_model FROM events e
               INNER JOIN sessions s ON s.id = e.session_id
               WHERE e.kind = 'usage' AND e.created_at >= ? AND s.project_id = ?
               ORDER BY e.id ASC`,
            )
            .all(dayStartMs, projectId)
        : this.db
            .prepare(
              `SELECT e.*, s.model AS session_model FROM events e
               LEFT JOIN sessions s ON s.id = e.session_id
               WHERE e.kind = 'usage' AND e.created_at >= ?
               ORDER BY e.id ASC`,
            )
            .all(dayStartMs)
    ) as RawRow[];

    let inputTokens = 0;
    let outputTokens = 0;
    let cacheReadTokens = 0;
    let cacheCreateTokens = 0;
    let estimatedCostUsd = 0;
    let mainSessionTokens = 0;
    let subagentTokens = 0;
    let repairTokens = 0;

    for (const row of usageEventRows) {
      const ev = mapEvent<Partial<UsageEventPayload> & Partial<UsageDelta>>(row);
      const delta: UsageDelta | null = ev.payload.usage
        ? ev.payload.usage
        : typeof ev.payload.inputTokens === 'number'
          ? {
              inputTokens: ev.payload.inputTokens,
              outputTokens: ev.payload.outputTokens ?? 0,
              cacheReadTokens: ev.payload.cacheReadTokens ?? 0,
              cacheCreateTokens: ev.payload.cacheCreateTokens ?? 0,
              ephemeral1hTokens: ev.payload.ephemeral1hTokens,
              ephemeral5mTokens: ev.payload.ephemeral5mTokens,
              costUsd: ev.payload.costUsd,
              isSubagent: ev.payload.isSubagent,
              isRepair: ev.payload.isRepair,
            }
          : null;
      if (!delta) continue;

      inputTokens += delta.inputTokens;
      outputTokens += delta.outputTokens;
      cacheReadTokens += delta.cacheReadTokens;
      cacheCreateTokens += delta.cacheCreateTokens;
      estimatedCostUsd += deltaCostUsd(delta, asNullableString(row.session_model)) ?? 0;

      const eventTotal =
        delta.inputTokens +
        delta.outputTokens +
        delta.cacheReadTokens +
        delta.cacheCreateTokens;
      if (delta.isRepair) {
        repairTokens += eventTotal;
      } else if (delta.isSubagent || ev.parent_tool_use_id != null) {
        subagentTokens += eventTotal;
      } else {
        mainSessionTokens += eventTotal;
      }
    }

    const totalTokens = inputTokens + outputTokens + cacheReadTokens + cacheCreateTokens;
    const cacheDenominator = inputTokens + cacheReadTokens + cacheCreateTokens;
    const cacheHitRate =
      cacheDenominator > 0 ? Number((cacheReadTokens / cacheDenominator).toFixed(4)) : 0;

    let dailyBudgetUsd = DEFAULT_DAILY_BUDGET_USD;
    if (projectId) {
      const proj = this.getProject(projectId);
      if (proj?.config.dailyBudgetUsd && proj.config.dailyBudgetUsd > 0) {
        dailyBudgetUsd = proj.config.dailyBudgetUsd;
      }
    } else {
      const projects = this.listProjects();
      const configured = projects.find(
        (p) => typeof p.config.dailyBudgetUsd === 'number' && p.config.dailyBudgetUsd > 0,
      );
      if (configured?.config.dailyBudgetUsd) {
        dailyBudgetUsd = configured.config.dailyBudgetUsd;
      }
    }

    const activeSubagents = todaySessions.reduce(
      (sum, s) => sum + s.active_subagents,
      0,
    );

    return {
      date: dateStr,
      estimatedCostUsd: Number(estimatedCostUsd.toFixed(6)),
      dailyBudgetUsd,
      totalTokens,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheCreateTokens,
      cacheHitRate,
      sessionCount: todaySessions.length,
      activeSubagents,
      breakdown: {
        mainSessionTokens,
        subagentTokens,
        repairTokens,
        workbenchDispatchTokens: 0,
      },
    };
  }
}
