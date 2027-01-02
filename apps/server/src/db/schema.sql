PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS remote_hosts (
  id                  TEXT PRIMARY KEY,
  name                TEXT NOT NULL,
  host                TEXT NOT NULL,
  port                INTEGER NOT NULL DEFAULT 22,
  username            TEXT NOT NULL,
  identity_file       TEXT,
  proxy_jump          TEXT,
  default_cwd         TEXT,
  claude_bin          TEXT NOT NULL DEFAULT 'claude',
  codex_bin           TEXT NOT NULL DEFAULT 'codex',
  agy_bin             TEXT NOT NULL DEFAULT 'agy',
  default_agent       TEXT NOT NULL DEFAULT 'claude',
  lease_generation    INTEGER NOT NULL DEFAULT 1,
  status              TEXT NOT NULL DEFAULT 'unknown' CHECK (status IN ('unknown','online','offline','error')),
  last_seen_at        INTEGER,
  last_error          TEXT,
  created_at          INTEGER NOT NULL,
  updated_at          INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS projects (
  id                  TEXT PRIMARY KEY,
  name                TEXT NOT NULL,
  cwd                 TEXT NOT NULL UNIQUE,
  remote_host_id      TEXT,
  workflow_template   TEXT NOT NULL DEFAULT 'train' CHECK (workflow_template IN ('train','direct_pr','custom')),
  default_base_branch TEXT DEFAULT 'main',
  pr_target_branch    TEXT DEFAULT 'main',
  config_json         TEXT NOT NULL DEFAULT '{}',
  created_at          INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS trains (
  id                  TEXT PRIMARY KEY,
  project_id          TEXT NOT NULL,
  name                TEXT NOT NULL,
  base_branch         TEXT NOT NULL,
  branch_name         TEXT NOT NULL,
  status              TEXT NOT NULL CHECK (status IN ('open','verifying','pr_open','merged','aborted')),
  pr_url              TEXT,
  ci_status           TEXT DEFAULT 'unknown',
  fix_attempts        INTEGER NOT NULL DEFAULT 0,
  created_at          INTEGER NOT NULL,
  updated_at          INTEGER NOT NULL,
  UNIQUE(project_id, branch_name)
);

CREATE TABLE IF NOT EXISTS sessions (
  id                  TEXT PRIMARY KEY,
  project_id          TEXT NOT NULL,
  task_id             TEXT,
  remote_host_id      TEXT,
  runner_mode         TEXT NOT NULL CHECK (runner_mode IN ('native', 'api_sdk')),
  agent_cli           TEXT NOT NULL DEFAULT 'claude',
  model               TEXT,
  effort              TEXT NOT NULL DEFAULT 'default',
  fast_mode           INTEGER NOT NULL DEFAULT 0,
  permission_mode     TEXT NOT NULL DEFAULT 'ask',
  group_name          TEXT,
  pinned              INTEGER NOT NULL DEFAULT 0,
  archived            INTEGER NOT NULL DEFAULT 0,
  claude_session_id   TEXT,
  parent_session_id   TEXT,
  title               TEXT NOT NULL,
  cwd                 TEXT NOT NULL,
  status              TEXT NOT NULL CHECK (status IN ('idle','running','needs_you','done','error','interrupted')),
  active_subagents    INTEGER NOT NULL DEFAULT 0,
  context_pct         REAL NOT NULL DEFAULT 0,
  cache_ttl_sec       INTEGER NOT NULL DEFAULT 300,
  last_active_at      INTEGER,
  last_cache_hit_rate REAL NOT NULL DEFAULT 0,
  total_input_tokens  INTEGER NOT NULL DEFAULT 0,
  total_cache_read    INTEGER NOT NULL DEFAULT 0,
  total_cache_create  INTEGER NOT NULL DEFAULT 0,
  total_output_tokens INTEGER NOT NULL DEFAULT 0,
  total_cost_usd      REAL NOT NULL DEFAULT 0,
  created_at          INTEGER NOT NULL,
  updated_at          INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS events (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id          TEXT NOT NULL,
  kind                TEXT NOT NULL CHECK (kind IN ('user','assistant','thinking','tool_use','tool_result','subagent','usage','gate','system')),
  parent_tool_use_id  TEXT,
  payload_json        TEXT NOT NULL,
  created_at          INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_events_session_id ON events(session_id, id);

CREATE TABLE IF NOT EXISTS needs_you (
  id                  TEXT PRIMARY KEY,
  session_id          TEXT NOT NULL,
  task_id             TEXT,
  kind                TEXT NOT NULL CHECK (kind IN ('permission','question','blocked','review')),
  title               TEXT NOT NULL,
  payload_json        TEXT NOT NULL,
  status              TEXT NOT NULL CHECK (status IN ('pending','resolved','dismissed')),
  resolution_json     TEXT,
  created_at          INTEGER NOT NULL,
  resolved_at         INTEGER
);
CREATE INDEX IF NOT EXISTS idx_needs_you_status ON needs_you(status, created_at);

-- Messages not yet handed to the CLI on the executor.
CREATE TABLE IF NOT EXISTS outbox (
  seq                 INTEGER PRIMARY KEY AUTOINCREMENT,
  id                  TEXT NOT NULL UNIQUE,
  session_id          TEXT NOT NULL,
  text                TEXT NOT NULL,
  created_at          INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS artifacts (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id          TEXT NOT NULL,
  task_id             TEXT,
  kind                TEXT NOT NULL CHECK (kind IN ('plan','file_edit','file_create','diff','gate_report','doc','pr')),
  path_or_ref         TEXT NOT NULL,
  summary             TEXT,
  meta_json           TEXT DEFAULT '{}',
  created_at          INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_artifacts_session ON artifacts(session_id, id);

-- Internal capability; unlike artifact metadata it cannot be set by the API.
CREATE TABLE IF NOT EXISTS artifact_files (
  artifact_id INTEGER PRIMARY KEY,
  ref TEXT NOT NULL,
  root TEXT NOT NULL,
  file TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tasks (
  id                  TEXT PRIMARY KEY,
  project_id          TEXT NOT NULL,
  train_id            TEXT,
  parent_task_id      TEXT,
  github_issue_num    INTEGER,
  title               TEXT NOT NULL,
  description         TEXT NOT NULL,
  acceptance_json     TEXT NOT NULL DEFAULT '[]',
  depends_on_json     TEXT NOT NULL DEFAULT '[]',
  priority            INTEGER NOT NULL DEFAULT 2,
  exec_mode           TEXT NOT NULL DEFAULT 'worktree' CHECK (exec_mode IN ('subagent','worktree')),
  runner_mode         TEXT NOT NULL DEFAULT 'native' CHECK (runner_mode IN ('native','api_sdk')),
  status              TEXT NOT NULL CHECK (status IN ('backlog','ready','running','verifying','repairing','needs_you','frozen','boarded','pr_ready','done','interrupted','blocked_by_dep')),
  session_id          TEXT,
  worktree_path       TEXT,
  branch_name         TEXT,
  base_sha            TEXT,
  candidate_sha       TEXT,
  pr_url              TEXT,
  gate_report_json    TEXT,
  retry_count         INTEGER NOT NULL DEFAULT 0,
  budget_usd          REAL NOT NULL DEFAULT 1.5,
  max_turns           INTEGER NOT NULL DEFAULT 25,
  created_at          INTEGER NOT NULL,
  updated_at          INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tasks_project_status ON tasks(project_id, status, priority);

CREATE TABLE IF NOT EXISTS schedules (
  id                  TEXT PRIMARY KEY,
  project_id          TEXT NOT NULL,
  name                TEXT NOT NULL,
  cron_expr           TEXT NOT NULL,
  timezone            TEXT NOT NULL DEFAULT 'Asia/Shanghai',
  missed_policy       TEXT NOT NULL DEFAULT 'skip' CHECK (missed_policy IN ('skip','run_once')),
  max_tasks_run       INTEGER NOT NULL DEFAULT 3,
  auto_draft_pr       INTEGER NOT NULL DEFAULT 0,
  enabled             INTEGER NOT NULL DEFAULT 1,
  last_run_at         INTEGER,
  next_run_at         INTEGER,
  created_at          INTEGER NOT NULL
);

-- The steps of a pipeline before requirements are split. A table of its own, so that an older build
-- can still read and write pipelines.
CREATE TABLE IF NOT EXISTS pipeline_plans (
  pipeline_id         TEXT PRIMARY KEY,
  plan_json           TEXT NOT NULL
);
-- Pipelines in three parts were kept apart once; these have been taken over into pipelines.
CREATE TABLE IF NOT EXISTS adopted_definitions (
  id                  TEXT PRIMARY KEY
);

CREATE TABLE IF NOT EXISTS pipelines (
  id                  TEXT PRIMARY KEY,
  project_id          TEXT,
  name                TEXT NOT NULL,
  description         TEXT NOT NULL DEFAULT '',
  lane_json           TEXT NOT NULL,
  train_json          TEXT NOT NULL,
  created_at          INTEGER NOT NULL,
  updated_at          INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS items (
  id                  TEXT PRIMARY KEY,
  number              INTEGER NOT NULL,
  project_id          TEXT NOT NULL,
  title               TEXT NOT NULL,
  accept_json         TEXT NOT NULL DEFAULT '[]',
  session_id          TEXT,
  task_id             TEXT,
  train_id            TEXT,
  status              TEXT NOT NULL,
  note                TEXT,
  verify              TEXT,
  commit_sha          TEXT,
  seen_at             INTEGER NOT NULL DEFAULT 0,
  created_at          INTEGER NOT NULL,
  updated_at          INTEGER NOT NULL,
  closed_at           INTEGER,
  UNIQUE(project_id, number)
);
CREATE INDEX IF NOT EXISTS idx_items_task ON items(task_id);

CREATE TABLE IF NOT EXISTS pull_requests (
  id                  TEXT PRIMARY KEY,
  number              INTEGER NOT NULL,
  project_id          TEXT NOT NULL,
  kind                TEXT NOT NULL,
  task_id             TEXT,
  train_id            TEXT,
  title               TEXT NOT NULL,
  body                TEXT NOT NULL DEFAULT '',
  head_branch         TEXT NOT NULL,
  base_branch         TEXT NOT NULL,
  state               TEXT NOT NULL DEFAULT 'open',
  head_sha            TEXT,
  merge_sha           TEXT,
  pushed_sha          TEXT,
  remote_url          TEXT,
  remote_number       INTEGER,
  sync_error          TEXT,
  created_at          INTEGER NOT NULL,
  updated_at          INTEGER NOT NULL,
  merged_at           INTEGER,
  UNIQUE(project_id, number)
);

CREATE TABLE IF NOT EXISTS runs (
  id                  TEXT PRIMARY KEY,
  project_id          TEXT NOT NULL,
  session_id          TEXT,
  task_id             TEXT,
  train_id            TEXT,
  kind                TEXT NOT NULL,
  block               TEXT,
  agent               TEXT,
  model               TEXT,
  title               TEXT NOT NULL,
  status              TEXT NOT NULL,
  summary             TEXT,
  log_ref             TEXT,
  tool_use_id         TEXT,
  external_id         TEXT,
  input_tokens        INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens   INTEGER NOT NULL DEFAULT 0,
  cache_write_tokens  INTEGER NOT NULL DEFAULT 0,
  output_tokens       INTEGER NOT NULL DEFAULT 0,
  requests            INTEGER NOT NULL DEFAULT 0,
  cost_usd            REAL,
  started_at          INTEGER NOT NULL,
  ended_at            INTEGER
);
-- What people did to requirements by hand. Stays with the requirement when it leaves its lane.
CREATE TABLE IF NOT EXISTS item_log (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id             TEXT NOT NULL,
  project_id          TEXT NOT NULL,
  at                  INTEGER NOT NULL,
  action              TEXT NOT NULL,
  note                TEXT NOT NULL,
  detail              TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_item_log_item ON item_log(item_id, at);
-- Small things Relay has to remember about a project, such as the last look at its issues.
CREATE TABLE IF NOT EXISTS project_state (
  project_id          TEXT NOT NULL,
  key                 TEXT NOT NULL,
  value_json          TEXT NOT NULL,
  updated_at          INTEGER NOT NULL,
  PRIMARY KEY (project_id, key)
);
-- When trains leave by themselves. Not a kind of schedule: those start work, and need an API key.
CREATE TABLE IF NOT EXISTS departures (
  id                  TEXT PRIMARY KEY,
  project_id          TEXT NOT NULL,
  cron_expr           TEXT NOT NULL,
  timezone            TEXT NOT NULL,
  missed_policy       TEXT NOT NULL DEFAULT 'skip',
  enabled             INTEGER NOT NULL DEFAULT 1,
  next_run_at         INTEGER,
  created_at          INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS departure_runs (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  departure_id        TEXT NOT NULL,
  project_id          TEXT NOT NULL,
  due_at              INTEGER NOT NULL,
  at                  INTEGER NOT NULL,
  outcome             TEXT NOT NULL,
  train_id            TEXT,
  note                TEXT
);
-- Newest known limits of the account behind a CLI. host_id is '' for this machine.
CREATE TABLE IF NOT EXISTS agent_limits (
  host_id             TEXT NOT NULL,
  agent               TEXT NOT NULL,
  data_json           TEXT NOT NULL,
  PRIMARY KEY (host_id, agent)
);
CREATE INDEX IF NOT EXISTS idx_runs_task ON runs(task_id, started_at);
CREATE INDEX IF NOT EXISTS idx_runs_session ON runs(session_id, started_at);
