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
