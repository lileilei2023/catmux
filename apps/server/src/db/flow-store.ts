// Pipelines, requirements, pull requests and runs. Only new tables and columns
// live here, so an older build can still open the database after a rollback.

import { randomUUID } from 'node:crypto';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import {
  BUILTIN_PIPELINES,
  DEFAULT_PRIORITY,
  pipelineIdForTemplate,
  REPLACED_PIPELINES,
  type DepartureRun,
  type DepartureTime,
  type Item,
  type ItemLog,
  type Pipeline,
  type PipelineDraft,
  type Project,
  type PullRequest,
  type Run,
  type Task,
  type Train,
} from '@relay/shared';
import { DefinitionStore } from './definition-store.js';

type Row = Record<string, unknown>;
type New<T, Required extends keyof T> = Pick<T, Required> & Partial<T>;

/** brief: the lane's own requirements (only `items` when given). text: a ready message. */
export type OutboxEntry = { kind: 'brief'; items?: number[] } | { kind: 'text'; text: string; /** For the chat's own model, after a weaker one could not do it. */ strong?: boolean; /** Goes to the chat as it is, not on to a subagent. */ raw?: boolean };

const newId = (prefix: string) => `${prefix}_${randomUUID().slice(0, 8)}`;

const ITEM_COLUMNS = ['title', 'accept', 'session_id', 'task_id', 'train_id', 'status', 'note', 'verify',
  'commit_sha', 'seen_at', 'closed_at', 'priority', 'priority_by', 'source', 'issue_number', 'issue_url', 'issue_author', 'labels',
  'external', 'confirmed_at'] as const;
const PR_COLUMNS = ['title', 'body', 'head_branch', 'base_branch', 'state', 'head_sha', 'merge_sha', 'pushed_sha',
  'remote_url', 'remote_number', 'sync_error', 'merged_at', 'task_id', 'train_id'] as const;
const RUN_COLUMNS = ['block_id', 'session_id', 'task_id', 'train_id', 'agent', 'model', 'title', 'status', 'summary', 'log_ref',
  'tool_use_id', 'external_id', 'input_tokens', 'cache_read_tokens', 'cache_write_tokens', 'output_tokens',
  'requests', 'cost_usd', 'before_edit_cost_usd', 'first_edit_at', 'log_bytes', 'context_tokens', 'context_window', 'effort', 'started_at', 'ended_at'] as const;

function item(row: Row): Item {
  const { accept_json, labels_json, ...rest } = row;
  return {
    ...rest, accept: JSON.parse(String(accept_json)), labels: labels_json ? JSON.parse(String(labels_json)) : [], external: Boolean(rest.external),
    // Written down before there were priorities and sources.
    priority: rest.priority ?? DEFAULT_PRIORITY, priority_by: rest.priority_by ?? 'default', source: rest.source ?? (rest.session_id ? 'chat' : 'manual'),
  } as unknown as Item;
}

function pipeline(row: Row): Pipeline {
  const { lane_json, train_json, plan_json, ...rest } = row;
  return { ...rest, plan: plan_json ? JSON.parse(String(plan_json)) : [], lane: JSON.parse(String(lane_json)), train: JSON.parse(String(train_json)) } as unknown as Pipeline;
}

export class FlowStore {
  private inside = false;

  /** Definitions and what running them leaves behind, in tables of their own. */
  readonly definitions: DefinitionStore;

  constructor(private readonly db: DatabaseSync) {
    this.definitions = new DefinitionStore(db, this);
  }

  private rows<T>(sql: string, args: SQLInputValue[] = []): T[] {
    return (this.db.prepare(sql).all(...args) as Row[]).map((r) => ({ ...r }) as T);
  }

  /** Only the columns named in `patch` change. */
  private patch(table: string, id: string, columns: readonly string[], patch: Row, stamp: boolean): void {
    const keys = columns.filter((c) => patch[c] !== undefined);
    const json = (k: string) => k === 'accept' || k === 'labels';
    const sets = keys.map((k) => `${json(k) ? `${k}_json` : k} = ?`);
    const values = keys.map((k) => (json(k) ? JSON.stringify(patch[k]) : typeof patch[k] === 'boolean' ? Number(patch[k]) : patch[k]) as SQLInputValue);
    if (stamp) { sets.push('updated_at = ?'); values.push(Date.now()); }
    if (sets.length) this.db.prepare(`UPDATE ${table} SET ${sets.join(', ')} WHERE id = ?`).run(...values, id);
  }

  private nextNumber(table: 'items' | 'pull_requests', projectId: string): number {
    return this.rows<{ n: number }>(`SELECT COALESCE(MAX(number), 0) + 1 AS n FROM ${table} WHERE project_id = ?`, [projectId])[0].n;
  }

  // ---- Pipelines ----

  listPipelines(projectId?: string): Pipeline[] {
    const from = 'SELECT p.*, x.plan_json FROM pipelines p LEFT JOIN pipeline_plans x ON x.pipeline_id = p.id';
    const own = projectId
      ? this.rows<Row>(`${from} WHERE p.project_id = ? OR p.project_id IS NULL ORDER BY p.created_at, p.rowid`, [projectId])
      : this.rows<Row>(`${from} ORDER BY p.created_at, p.rowid`);
    return [...BUILTIN_PIPELINES, ...own.map(pipeline)];
  }

  getPipeline(id: string): Pipeline | null {
    const wanted = REPLACED_PIPELINES[id] ?? id;
    return this.listPipelines().find((p) => p.id === wanted) ?? null;
  }

  /** The pipeline a project uses; a deleted choice falls back to its template. */
  pipelineFor(project: Pick<Project, 'pipeline_id' | 'workflow_template'>): Pipeline {
    return (project.pipeline_id && this.getPipeline(project.pipeline_id)) ||
      this.getPipeline(pipelineIdForTemplate(project.workflow_template))!;
  }

  createPipeline(projectId: string | null, draft: PipelineDraft): Pipeline {
    const id = newId('pip'); const now = Date.now();
    this.atomic(() => {
      this.db.prepare('INSERT INTO pipelines VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(id, projectId, draft.name.trim(),
        draft.description ?? '', JSON.stringify(draft.lane), JSON.stringify(draft.train), now, now);
      this.setPlan(id, draft.plan ?? []);
    });
    return this.getPipeline(id)!;
  }

  /** A draft without a plan leaves the one there is. */
  updatePipeline(id: string, draft: PipelineDraft): Pipeline | null {
    this.atomic(() => {
      this.db.prepare('UPDATE pipelines SET name = ?, description = ?, lane_json = ?, train_json = ?, updated_at = ? WHERE id = ?')
        .run(draft.name.trim(), draft.description ?? '', JSON.stringify(draft.lane), JSON.stringify(draft.train), Date.now(), id);
      if (draft.plan) this.setPlan(id, draft.plan);
    });
    return this.getPipeline(id);
  }

  private setPlan(id: string, plan: Pipeline['plan']): void {
    this.db.prepare('DELETE FROM pipeline_plans WHERE pipeline_id = ?').run(id);
    if (plan.length) this.db.prepare('INSERT INTO pipeline_plans VALUES (?, ?)').run(id, JSON.stringify(plan));
  }

  deletePipeline(id: string): void {
    this.db.prepare('UPDATE projects SET pipeline_id = NULL WHERE pipeline_id = ?').run(id);
    this.setPlan(id, []);
    this.db.prepare('DELETE FROM pipelines WHERE id = ?').run(id);
  }

  /**
   * Pipelines in three parts were kept in tables of their own, and a project's choice of one apart from
   * projects.pipeline_id. Each becomes an ordinary pipeline under the same id, once; the old rows stay.
   */
  adoptDefinitions(projects: Array<Pick<Project, 'id' | 'pipeline_id' | 'workflow_template'>>): void {
    if (!this.rows("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'definitions'").length) return;
    this.atomic(() => {
      const found = this.rows<Row>(`SELECT d.*, v.content_json FROM definitions d
        JOIN definition_versions v ON v.definition_id = d.id AND v.version = d.version
        WHERE d.id NOT IN (SELECT id FROM adopted_definitions) ORDER BY d.created_at, d.rowid`);
      for (const d of found) {
        const owner = d.project_id as string | null;
        const names = new Set(this.listPipelines(owner ?? undefined).filter((x) => x.project_id === owner).map((x) => x.name));
        let name = String(d.name);
        for (let n = 2; names.has(name); n += 1) name = `${String(d.name)} ${n}`;
        const content = JSON.parse(String(d.content_json)) as Pick<Pipeline, 'plan' | 'lane' | 'train'>;
        this.db.prepare('INSERT INTO pipelines VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(String(d.id), owner, name, String(d.description ?? ''),
          JSON.stringify(content.lane), JSON.stringify(content.train), Number(d.created_at), Number(d.updated_at));
        this.setPlan(String(d.id), content.plan ?? []);
        this.db.prepare('INSERT INTO adopted_definitions VALUES (?)').run(String(d.id));
      }
      for (const project of projects) {
        const x = this.getState<{ id: string; pipeline_id: string | null; template: string } | null>(project.id, 'definition');
        if (!x) continue;
        // Only a choice that still held: another pipeline chosen since, also by an older build, wins.
        const held = x.pipeline_id === (project.pipeline_id ?? null) && x.template === project.workflow_template;
        const chosen = held ? this.getPipeline(x.id) : null;
        if (chosen && (chosen.project_id === null || chosen.project_id === project.id)) this.setProjectPipeline(project.id, chosen.id);
        this.setState(project.id, 'definition', null);
      }
    });
  }

  setProjectPipeline(projectId: string, pipelineId: string | null): void {
    this.db.prepare('UPDATE projects SET pipeline_id = ? WHERE id = ?').run((pipelineId && REPLACED_PIPELINES[pipelineId]) ?? pipelineId, projectId);
  }

  /** Projects that chose a shipped pipeline that is gone go on with the one in its place, not with their default. */
  replaceShipped(): void {
    for (const [old, now] of Object.entries(REPLACED_PIPELINES)) this.db.prepare('UPDATE projects SET pipeline_id = ? WHERE pipeline_id = ?').run(now!, old);
  }

  /** Lanes and trains that started with this pipeline, newest first. */
  startedWith(pipelineId: string, limit: number): Array<{ kind: 'lane' | 'train'; id: string; at: number }> {
    return this.rows(`SELECT 'lane' AS kind, id, updated_at AS at FROM tasks WHERE json_extract(pipeline_json, '$.id') = ?1
      UNION ALL SELECT 'train', id, updated_at FROM trains WHERE block_index IS NOT NULL AND json_extract(pipeline_json, '$.id') = ?1
      ORDER BY at DESC LIMIT ?2`, [pipelineId, limit]);
  }

  // ---- Lanes and trains: position in the pipeline ----

  setLane(taskId: string, patch: Partial<Pick<Task, 'batch_id' | 'lane_key' | 'block_index'>>): void {
    this.patch('tasks', taskId, ['batch_id', 'lane_key', 'block_index'], patch as Row, true);
  }

  setTrain(trainId: string, patch: Partial<Pick<Train, 'block_index' | 'merged_sha' | 'released_at' | 'express' | 'due_at'>>): void {
    this.patch('trains', trainId, ['block_index', 'merged_sha', 'released_at', 'express', 'due_at'], patch as Row, true);
  }

  // ---- Items ----

  listItems(filter: { projectId?: string; taskId?: string; trainId?: string; sessionId?: string } = {}): Item[] {
    const where: string[] = []; const args: SQLInputValue[] = [];
    for (const [column, value] of [['project_id', filter.projectId], ['task_id', filter.taskId],
      ['train_id', filter.trainId], ['session_id', filter.sessionId]] as const) {
      if (value !== undefined) { where.push(`${column} = ?`); args.push(value); }
    }
    return this.rows<Row>(`SELECT * FROM items ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY project_id, number`, args).map(item);
  }

  getItem(id: string): Item | null {
    const row = this.rows<Row>('SELECT * FROM items WHERE id = ?', [id])[0];
    return row ? item(row) : null;
  }

  createItem(input: New<Item, 'project_id' | 'title'>): Item {
    const id = newId('itm'); const now = Date.now();
    this.db.prepare(`INSERT INTO items (id, number, project_id, title, accept_json, session_id, task_id, train_id, status, seen_at, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(id, this.nextNumber('items', input.project_id), input.project_id, input.title,
      JSON.stringify(input.accept ?? []), input.session_id ?? null, input.task_id ?? null, input.train_id ?? null,
      input.status ?? 'todo', now, now, now);
    const { priority, priority_by, source, issue_number, issue_url, issue_author, labels, external, confirmed_at } = input;
    this.patch('items', id, ITEM_COLUMNS, { priority, priority_by, source, issue_number, issue_url, issue_author, labels, external, confirmed_at }, false);
    return this.getItem(id)!;
  }

  updateItem(id: string, patch: Partial<Item>): Item | null {
    const closed = patch.status === undefined ? patch
      : { closed_at: patch.status === 'done' || patch.status === 'cancelled' ? Date.now() : null, ...patch };
    this.patch('items', id, ITEM_COLUMNS, closed as Row, true);
    return this.getItem(id);
  }

  /** Issues imported before the pool kept their numbers. Who wrote them is not known until the next look. */
  adoptIssues(): void {
    this.db.exec(`UPDATE items SET source = 'issue', external = 1, issue_number = (SELECT github_issue_num FROM tasks WHERE tasks.id = items.task_id)
      WHERE issue_number IS NULL AND task_id IN (SELECT id FROM tasks WHERE github_issue_num IS NOT NULL)`);
  }

  /** Looking at an item is not news about it, so updated_at stays. */
  markSeen(id: string): Item | null {
    this.patch('items', id, ['seen_at'], { seen_at: Date.now() }, false);
    return this.getItem(id);
  }

  addItemLog(item: Item, entry: Pick<ItemLog, 'action' | 'note' | 'detail'>): void {
    this.db.prepare('INSERT INTO item_log (item_id, project_id, at, action, note, detail) VALUES (?, ?, ?, ?, ?, ?)').run(item.id, item.project_id, Date.now(), entry.action, entry.note, entry.detail);
  }

  listItemLog(itemId: string): ItemLog[] {
    return this.rows<ItemLog>('SELECT id, item_id, at, action, note, detail FROM item_log WHERE item_id = ? ORDER BY id', [itemId]);
  }

  /** Everything written down about a lane, to go back to when a step that takes a while fails. */
  snapshotLane(taskId: string): () => void {
    const parts = ([['tasks', 'id = ?'], ['items', 'task_id = ?'], ['needs_you', 'task_id = ?'], ['runs', 'task_id = ?'],
      ['item_log', 'item_id IN (SELECT id FROM items WHERE task_id = ?)']] as const)
      .map(([table, where]) => ({ table, where, rows: this.rows<Record<string, SQLInputValue>>(`SELECT * FROM ${table} WHERE ${where}`, [taskId]) }));
    return () => this.atomic(() => {
      for (const { table, where, rows } of parts) {
        const known = new Set(rows.map((x) => x.id));
        if (table !== 'tasks' && table !== 'items') {
          for (const { id } of this.rows<{ id: SQLInputValue }>(`SELECT id FROM ${table} WHERE ${where}`, [taskId])) if (!known.has(id)) this.db.prepare(`DELETE FROM ${table} WHERE id = ?`).run(id);
        }
        for (const { id, ...row } of rows) this.db.prepare(`UPDATE ${table} SET ${Object.keys(row).map((k) => `${k} = ?`).join(', ')} WHERE id = ?`).run(...Object.values(row), id);
      }
    });
  }

  // ---- Pull requests ----

  listPullRequests(filter: { projectId?: string; taskId?: string; trainId?: string } = {}): PullRequest[] {
    const where: string[] = []; const args: SQLInputValue[] = [];
    for (const [column, value] of [['project_id', filter.projectId], ['task_id', filter.taskId], ['train_id', filter.trainId]] as const) {
      if (value !== undefined) { where.push(`${column} = ?`); args.push(value); }
    }
    return this.rows<PullRequest>(`SELECT * FROM pull_requests ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY number DESC`, args);
  }

  getPullRequest(id: string): PullRequest | null {
    return this.rows<PullRequest>('SELECT * FROM pull_requests WHERE id = ?', [id])[0] ?? null;
  }

  createPullRequest(input: New<PullRequest, 'project_id' | 'kind' | 'title' | 'head_branch' | 'base_branch'>): PullRequest {
    const id = newId('pr'); const now = Date.now();
    this.db.prepare(`INSERT INTO pull_requests (id, number, project_id, kind, task_id, train_id, title, body, head_branch, base_branch, head_sha, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(id, this.nextNumber('pull_requests', input.project_id), input.project_id, input.kind,
      input.task_id ?? null, input.train_id ?? null, input.title, input.body ?? '', input.head_branch, input.base_branch, input.head_sha ?? null, now, now);
    return this.getPullRequest(id)!;
  }

  updatePullRequest(id: string, patch: Partial<PullRequest>): PullRequest | null {
    this.patch('pull_requests', id, PR_COLUMNS, patch as Row, true);
    return this.getPullRequest(id);
  }

  // ---- Runs ----

  listRuns(filter: { taskId?: string; trainId?: string; sessionId?: string; status?: Run['status'] } = {}): Run[] {
    const where: string[] = []; const args: SQLInputValue[] = [];
    for (const [column, value] of [['task_id', filter.taskId], ['train_id', filter.trainId],
      ['session_id', filter.sessionId], ['status', filter.status]] as const) {
      if (value !== undefined) { where.push(`${column} = ?`); args.push(value); }
    }
    return this.rows<Run>(`SELECT * FROM runs ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY started_at, rowid`, args);
  }

  getRun(id: string): Run | null {
    return this.rows<Run>('SELECT * FROM runs WHERE id = ?', [id])[0] ?? null;
  }

  findRun(sessionId: string, toolUseId: string): Run | null {
    return this.rows<Run>('SELECT * FROM runs WHERE session_id = ? AND tool_use_id = ?', [sessionId, toolUseId])[0] ?? null;
  }

  createRun(input: New<Run, 'project_id' | 'kind' | 'title'>): Run {
    const id = newId('run');
    this.db.prepare('INSERT INTO runs (id, project_id, kind, block, title, status, started_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(id, input.project_id, input.kind, input.block ?? null, input.title, input.status ?? 'running', input.started_at ?? Date.now());
    return this.updateRun(id, input)!;
  }

  updateRun(id: string, patch: Partial<Run>): Run | null {
    this.patch('runs', id, RUN_COLUMNS, patch as Row, false);
    return this.getRun(id);
  }

  // ---- Departure times ----

  listDepartures(projectId?: string): DepartureTime[] {
    return this.rows<Row>(`SELECT * FROM departures ${projectId ? 'WHERE project_id = ?' : ''} ORDER BY created_at, rowid`, projectId ? [projectId] : [])
      .map((x) => ({ ...x, enabled: Boolean(x.enabled) }) as unknown as DepartureTime);
  }

  getDeparture(id: string): DepartureTime | null { return this.listDepartures().find((x) => x.id === id) ?? null; }

  createDeparture(input: Omit<DepartureTime, 'id' | 'created_at'>): DepartureTime {
    const id = newId('dep');
    this.db.prepare('INSERT INTO departures (id, project_id, cron_expr, timezone, missed_policy, enabled, next_run_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, input.project_id, input.cron_expr, input.timezone, input.missed_policy, Number(input.enabled), input.next_run_at, Date.now());
    return this.getDeparture(id)!;
  }

  updateDeparture(id: string, patch: Partial<DepartureTime>): DepartureTime | null {
    this.patch('departures', id, ['cron_expr', 'timezone', 'missed_policy', 'enabled', 'next_run_at'], patch as Row, false);
    return this.getDeparture(id);
  }

  deleteDeparture(id: string): void { this.db.prepare('DELETE FROM departures WHERE id = ?').run(id); }

  addDepartureRun(x: Omit<DepartureRun, 'id'>): void {
    this.db.prepare('INSERT INTO departure_runs (departure_id, project_id, due_at, at, outcome, train_id, note) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(x.departure_id, x.project_id, x.due_at, x.at, x.outcome, x.train_id, x.note);
  }

  listDepartureRuns(projectId: string, limit: number): DepartureRun[] {
    return this.rows<DepartureRun>('SELECT * FROM departure_runs WHERE project_id = ? ORDER BY id DESC LIMIT ?', [projectId, limit]);
  }

  // ---- What is remembered about a project ----

  getState<T>(projectId: string, key: string): T | null {
    const row = this.rows<{ value_json: string }>('SELECT value_json FROM project_state WHERE project_id = ? AND key = ?', [projectId, key])[0];
    return row ? JSON.parse(row.value_json) as T : null;
  }

  setState(projectId: string, key: string, value: unknown): void {
    this.db.prepare(`INSERT INTO project_state VALUES (?, ?, ?, ?) ON CONFLICT(project_id, key)
      DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`).run(projectId, key, JSON.stringify(value), Date.now());
  }

  /** Several changes that only make sense together. */
  atomic<T>(work: () => T): T {
    // Part of a larger change: that one decides.
    if (this.inside) return work();
    this.db.exec('BEGIN IMMEDIATE');
    this.inside = true;
    try {
      const out = work();
      this.db.exec('COMMIT');
      return out;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    } finally { this.inside = false; }
  }

  // ---- Engine state ----

  /** The pipeline a lane or train started with; later edits apply to new ones only. */
  pinnedPipeline(table: 'tasks' | 'trains', id: string): Pick<Pipeline, 'id' | 'name' | 'lane' | 'train'> | null {
    const json = this.rows<{ pipeline_json: string | null }>(`SELECT pipeline_json FROM ${table} WHERE id = ?`, [id])[0]?.pipeline_json;
    return json ? JSON.parse(json) : null;
  }

  pinPipeline(table: 'tasks' | 'trains', id: string, p: Pick<Pipeline, 'id' | 'name' | 'lane' | 'train'>): void {
    this.db.prepare(`UPDATE ${table} SET pipeline_json = ? WHERE id = ?`)
      .run(JSON.stringify({ id: p.id, name: p.name, lane: p.lane, train: p.train }), id);
  }

  /** What a lane still has to tell its chat; survives a restart until it was sent. */
  outbox(taskId: string): OutboxEntry | null {
    const json = this.rows<{ outbox_json: string | null }>('SELECT outbox_json FROM tasks WHERE id = ?', [taskId])[0]?.outbox_json;
    return json ? JSON.parse(json) : null;
  }

  setOutbox(taskId: string, entry: OutboxEntry | null): void {
    this.db.prepare('UPDATE tasks SET outbox_json = ? WHERE id = ?').run(entry ? JSON.stringify(entry) : null, taskId);
  }

  deleteProject(projectId: string): void {
    this.definitions.deleteProject(projectId);
    this.db.prepare('DELETE FROM pipeline_plans WHERE pipeline_id IN (SELECT id FROM pipelines WHERE project_id = ?)').run(projectId);
    for (const table of ['items', 'item_log', 'pull_requests', 'runs', 'pipelines', 'project_state', 'departures', 'departure_runs']) {
      this.db.prepare(`DELETE FROM ${table} WHERE project_id = ?`).run(projectId);
    }
  }
}
