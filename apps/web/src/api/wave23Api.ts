import { requestJson } from './request';
import type {
  BatchCreateTasksRequest,
  BoardTrainResult,
  CreateScheduleRequest,
  CreateTaskRequest,
  CreateTrainRequest,
  DecomposeDraftTask,
  DecomposeTasksRequest,
  DecomposeTasksResponse,
  GateReport,
  ImportIssuesRequest,
  Project,
  PublishTrainPrResult,
  RunnerMode,
  Schedule,
  ScheduleDryRunResult,
  SchedulesListResponse,
  SyncTrainPrResult,
  Task,
  TasksListResponse,
  Train,
  TrainsListResponse,
  UpdateScheduleRequest,
  UpdateTaskRequest,
  WorkflowTemplate,
} from '@relay/shared';
import {
  DEFAULT_DAILY_BUDGET_USD,
  DEFAULT_TASK_BUDGET_USD,
  DEFAULT_TASK_MAX_TURNS,
  MAX_PR_FIX_ATTEMPTS,
} from '@relay/shared';

// ---- Extended Response Shapes for Wave 2 / Wave 3 ----

export interface ImportIssuesResponse {
  imported: Task[];
  skippedCount: number;
}

export interface StartTaskResponse {
  task: Task;
  sessionId?: string;
}

export interface VerifyTaskResponse {
  task: Task;
  gateReport: GateReport;
}

export interface CreateTaskPrResponse {
  task: Task;
  prUrl: string;
  alreadyExisted?: boolean;
}

export interface CleanTaskResponse {
  task: Task;
  cleaned: boolean;
  message?: string;
}

export interface FixTrainPrResponse {
  triggered: boolean;
  frozen?: boolean;
  reason?: string;
  train: Train;
  session?: { id: string } | null;
  message?: string;
  ok?: boolean;
}

export interface RunScheduleNowResponse {
  ok: boolean;
  startedTaskIds: string[];
  message?: string;
}

// ---- Shared HTTP Helper ----



// ---- High-Fidelity Mock State (Stateful for Demo Mode) ----

const now = Date.now();
const minsAgo = (m: number) => now - m * 60_000;
const minsLater = (m: number) => now + m * 60_000;

function makePassingGateReport(checkedAt = minsAgo(6)): GateReport {
  return {
    passed: true,
    checkedAt,
    checks: [
      {
        checkId: 'scope',
        label: '变更范围',
        status: 'pass',
        durationMs: 120,
        summary: '改动均位于隔离 Worktree，无敏感凭据或大二进制文件。',
      },
      {
        checkId: 'static_anti_gaming',
        label: '静态检查 & 反作弊',
        status: 'pass',
        durationMs: 680,
        summary: '未发现 .skip / 删除断言 / AI 废话注释，lint 零告警。',
      },
      {
        checkId: 'typecheck',
        label: '类型检查',
        status: 'pass',
        durationMs: 1940,
        summary: 'tsc --noEmit 通过，0 个类型错误。',
      },
      {
        checkId: 'test',
        label: '单元测试',
        status: 'pass',
        durationMs: 2810,
        summary: '14/14 用例通过（无跳过用例）。',
      },
    ],
  };
}

function makeFailedGateReport(checkedAt = minsAgo(14)): GateReport {
  return {
    passed: false,
    checkedAt,
    checks: [
      {
        checkId: 'scope',
        label: '变更范围',
        status: 'pass',
        durationMs: 105,
        summary: '修改 3 个文件，均位于 Worktree 许可路径内。',
      },
      {
        checkId: 'static_anti_gaming',
        label: '静态检查 & 反作弊',
        status: 'pass',
        durationMs: 620,
        summary: '未检测到测试跳过或断言删除，ESLint 通过。',
      },
      {
        checkId: 'typecheck',
        label: '类型检查',
        status: 'pass',
        durationMs: 1840,
        summary: 'TypeScript 严格模式校验通过。',
      },
      {
        checkId: 'test',
        label: '单元测试',
        status: 'fail',
        durationMs: 2430,
        summary: 'pnpm vitest run src/orders/labels.test.ts · 1 个用例失败',
        file: 'src/orders/labels.test.ts',
        line: 42,
        tailError:
          'FAIL 兼容老订单\nAssertionError: expected \'\' to be null\nExpected null, received ""',
      },
    ],
    compactFailureJson: JSON.stringify({
      checkId: 'test',
      file: 'src/orders/labels.test.ts',
      line: 42,
      summary: '兼容老订单断言失败',
      tailError: 'Expected null, received ""',
    }),
  };
}

interface MockWave23State {
  trains: Train[];
  tasks: Task[];
  schedules: Schedule[];
  templatesByProject: Record<string, WorkflowTemplate>;
  dailySpentUsd: number;
  dailyBudgetUsd: number;
}

function createMockWave23State(): MockWave23State {
  const trains: Train[] = [
    {
      id: 'train_20261230_01',
      project_id: 'proj_orbit',
      name: '2026-12-30 班车 #1',
      base_branch: 'main',
      branch_name: 'train/2026-12-30-01',
      status: 'open',
      pr_url: null,
      ci_status: 'pass',
      fix_attempts: 0,
      created_at: minsAgo(180),
      updated_at: minsAgo(4),
    },
  ];

  const tasks: Task[] = [
    {
      id: 'task_128',
      project_id: 'proj_orbit',
      train_id: 'train_20261230_01',
      parent_task_id: null,
      github_issue_num: 128,
      title: '订单列表增加退款状态',
      description: '在订单列表展示退款状态，区分「退款中」与「已退款」，兼容缺少字段的老订单并补齐单测。',
      acceptance: ['退款中与已退款分别展示徽章', '老订单缺少字段时回退原状态', '单元测试全部通过'],
      depends_on: [],
      priority: 1,
      exec_mode: 'worktree',
      runner_mode: 'native',
      status: 'boarded',
      session_id: 'sess_128',
      worktree_path: null,
      branch_name: 'relay/task_128',
      base_sha: '09c18d2',
      candidate_sha: 'b5a91e2',
      pr_url: null,
      gate_report: makePassingGateReport(minsAgo(8)),
      retry_count: 0,
      budget_usd: 1.5,
      max_turns: 25,
      created_at: minsAgo(150),
      updated_at: minsAgo(8),
    },
    {
      id: 'task_127',
      project_id: 'proj_orbit',
      train_id: 'train_20261230_01',
      parent_task_id: null,
      github_issue_num: 127,
      title: '优化商品搜索性能',
      description: '为高频筛选条件建立复合索引并缓存热门分类查询结果，目标 P95 < 120ms。',
      acceptance: ['搜索 P95 延迟降低 40% 以上', '补齐基准对比测试'],
      depends_on: [],
      priority: 1,
      exec_mode: 'worktree',
      runner_mode: 'api_sdk',
      status: 'running',
      session_id: 'sess_127',
      worktree_path: '/home/dev/projects/orbit-shop/.relay/worktrees/task_127',
      branch_name: 'relay/task_127',
      base_sha: 'b5a91e2',
      candidate_sha: null,
      pr_url: null,
      gate_report: null,
      retry_count: 0,
      budget_usd: 1.8,
      max_turns: 25,
      created_at: minsAgo(90),
      updated_at: minsAgo(2),
    },
    {
      id: 'task_126',
      project_id: 'proj_orbit',
      train_id: 'train_20261230_01',
      parent_task_id: null,
      github_issue_num: 126,
      title: '重构购物车数量校验',
      description: '统一前端与后端库存上限校验逻辑，修复缺货商品回退边界问题。',
      acceptance: ['前后端校验规则共享常量', '老订单与空字段回归用例通过'],
      depends_on: [],
      priority: 2,
      exec_mode: 'worktree',
      runner_mode: 'api_sdk',
      status: 'frozen',
      session_id: 'sess_126',
      worktree_path: '/home/dev/projects/orbit-shop/.relay/worktrees/task_126',
      branch_name: 'relay/task_126',
      base_sha: '09c18d2',
      candidate_sha: '4c8e7fa',
      pr_url: null,
      gate_report: makeFailedGateReport(minsAgo(14)),
      retry_count: 1,
      budget_usd: 1.5,
      max_turns: 25,
      created_at: minsAgo(110),
      updated_at: minsAgo(14),
    },
    {
      id: 'task_125',
      project_id: 'proj_orbit',
      train_id: 'train_20261230_01',
      parent_task_id: null,
      github_issue_num: 125,
      title: '导出订单 CSV 报表',
      description: '支持按日期区间与退款状态筛选导出 UTF-8 BOM CSV 文件，兼容 Excel 直接打开。',
      acceptance: ['包含退款状态与实付金额列', '大数据量流式导出不 OOM'],
      depends_on: ['task_126'],
      priority: 2,
      exec_mode: 'worktree',
      runner_mode: 'api_sdk',
      status: 'blocked_by_dep',
      session_id: null,
      worktree_path: null,
      branch_name: null,
      base_sha: null,
      candidate_sha: null,
      pr_url: null,
      gate_report: null,
      retry_count: 0,
      budget_usd: 1.5,
      max_turns: 25,
      created_at: minsAgo(75),
      updated_at: minsAgo(14),
    },
    {
      id: 'task_124',
      project_id: 'proj_orbit',
      train_id: 'train_20261230_01',
      parent_task_id: null,
      github_issue_num: 124,
      title: '修复深色模式边框对比度',
      description: '调整次级卡片与输入框分隔线透明度，满足 WCAG AA 对比度标准。',
      acceptance: ['所有表单与卡片边界清晰可辨', '视觉回归截图无异常'],
      depends_on: [],
      priority: 2,
      exec_mode: 'worktree',
      runner_mode: 'native',
      status: 'pr_ready',
      session_id: 'sess_128',
      worktree_path: '/home/dev/projects/orbit-shop/.relay/worktrees/task_124',
      branch_name: 'relay/task_124',
      base_sha: 'b5a91e2',
      candidate_sha: '9f2c6d1',
      pr_url: null,
      gate_report: makePassingGateReport(minsAgo(22)),
      retry_count: 0,
      budget_usd: 1.2,
      max_turns: 20,
      created_at: minsAgo(130),
      updated_at: minsAgo(22),
    },
    {
      id: 'task_123',
      project_id: 'proj_orbit',
      train_id: 'train_20261230_01',
      parent_task_id: null,
      github_issue_num: 123,
      title: '补齐退款接口 OpenAPI 文档',
      description: '补充 `/api/orders/:id/refund` 错误码、幂等键说明与示例载荷。',
      acceptance: ['OpenAPI schema 校验通过', '包含 400/409 错误示例'],
      depends_on: ['task_128'],
      priority: 3,
      exec_mode: 'worktree',
      runner_mode: 'api_sdk',
      status: 'ready',
      session_id: null,
      worktree_path: null,
      branch_name: null,
      base_sha: null,
      candidate_sha: null,
      pr_url: null,
      gate_report: null,
      retry_count: 0,
      budget_usd: 1.0,
      max_turns: 15,
      created_at: minsAgo(60),
      updated_at: minsAgo(60),
    },
    {
      id: 'task_122',
      project_id: 'proj_orbit',
      train_id: 'train_20261230_01',
      parent_task_id: null,
      github_issue_num: 122,
      title: '更新订单状态机单元测试',
      description: '覆盖已取消订单禁止再次退款的状态迁移守卫。',
      acceptance: ['分支覆盖率 >= 95%'],
      depends_on: [],
      priority: 2,
      exec_mode: 'worktree',
      runner_mode: 'native',
      status: 'done',
      session_id: 'sess_128',
      worktree_path: null,
      branch_name: 'relay/task_122',
      base_sha: '09c18d2',
      candidate_sha: '2a1b44c',
      pr_url: 'https://github.com/orbit/orbit-shop/pull/339',
      gate_report: makePassingGateReport(minsAgo(120)),
      retry_count: 0,
      budget_usd: 1.5,
      max_turns: 25,
      created_at: minsAgo(240),
      updated_at: minsAgo(115),
    },
    {
      id: 'task_201',
      project_id: 'proj_relay',
      train_id: null,
      parent_task_id: null,
      github_issue_num: 41,
      title: '补齐 SSE 重连指数退避单测',
      description: '验证断网重连时的退避上限与状态同步。',
      acceptance: ['退避不超过 15s', '重连后补齐丢失事件'],
      depends_on: [],
      priority: 1,
      exec_mode: 'worktree',
      runner_mode: 'native',
      status: 'ready',
      session_id: null,
      worktree_path: null,
      branch_name: null,
      base_sha: null,
      candidate_sha: null,
      pr_url: null,
      gate_report: null,
      retry_count: 0,
      budget_usd: 1.5,
      max_turns: 25,
      created_at: minsAgo(55),
      updated_at: minsAgo(55),
    },
  ];

  const schedules: Schedule[] = [
    {
      id: 'sched_daily_reg',
      project_id: 'proj_orbit',
      name: '每日订单回归测试',
      cron_expr: '30 9 * * 1-5',
      timezone: 'Asia/Shanghai',
      missed_policy: 'skip',
      max_tasks_run: 3,
      auto_draft_pr: false,
      enabled: true,
      last_run_at: minsAgo(210),
      next_run_at: minsLater(720),
      created_at: minsAgo(2880),
    },
    {
      id: 'sched_weekly_deps',
      project_id: 'proj_orbit',
      name: '每周依赖安全检查',
      cron_expr: '0 18 * * 5',
      timezone: 'Asia/Shanghai',
      missed_policy: 'run_once',
      max_tasks_run: 2,
      auto_draft_pr: true,
      enabled: false,
      last_run_at: minsAgo(5400),
      next_run_at: minsLater(4320),
      created_at: minsAgo(10080),
    },
  ];

  return {
    trains,
    tasks,
    schedules,
    templatesByProject: {
      proj_orbit: 'train',
      proj_relay: 'direct_pr',
    },
    dailySpentUsd: 3.12,
    dailyBudgetUsd: DEFAULT_DAILY_BUDGET_USD,
  };
}

const mockState = createMockWave23State();

function shortRandomHex(len = 7): string {
  return Math.random().toString(16).slice(2, 2 + len).padEnd(len, 'a');
}

function formatTrainDate(ts: number): string {
  const d = new Date(ts);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

// ============================================================================
// Project Workflow Template API
// ============================================================================

export async function updateProjectTemplate(
  projectId: string,
  workflow_template: WorkflowTemplate,
  useMock = false,
): Promise<Project> {
  if (useMock) {
    mockState.templatesByProject[projectId] = workflow_template;
    return {
      id: projectId,
      name: projectId === 'proj_orbit' ? 'orbit-shop' : projectId,
      cwd: '/home/dev/projects/orbit-shop',
      workflow_template,
      default_base_branch: 'main',
      pr_target_branch: 'main',
      config: { dailyBudgetUsd: mockState.dailyBudgetUsd },
      created_at: minsAgo(480),
    };
  }
  const res = await requestJson<Project | { project: Project }>(
    `/api/projects/${encodeURIComponent(projectId)}`,
    {
      method: 'PATCH',
      body: JSON.stringify({ workflow_template }),
    },
  );
  return 'project' in res ? res.project : res;
}

// ============================================================================
// Tasks API
// ============================================================================

export async function listTasks(projectId?: string, useMock = false): Promise<Task[]> {
  if (useMock) {
    const items = projectId
      ? mockState.tasks.filter((t) => t.project_id === projectId)
      : mockState.tasks;
    return items.map((t) => ({ ...t }));
  }
  const q = projectId ? `?projectId=${encodeURIComponent(projectId)}` : '';
  const data = await requestJson<TasksListResponse | Task[]>(`/api/tasks${q}`);
  return Array.isArray(data) ? data : data.items ?? [];
}

export async function createTask(req: CreateTaskRequest, useMock = false): Promise<Task> {
  if (useMock) {
    const ts = Date.now();
    const task: Task = {
      id: `task_${ts.toString(36)}`,
      project_id: req.project_id,
      context: req.context,
      train_id: req.train_id ?? null,
      parent_task_id: req.parent_task_id ?? null,
      github_issue_num: req.github_issue_num ?? null,
      title: req.title.trim(),
      description: req.description?.trim() ?? '',
      acceptance: req.acceptance ?? [],
      depends_on: req.depends_on ?? [],
      priority: req.priority ?? 2,
      exec_mode: req.exec_mode ?? 'worktree',
      runner_mode: req.runner_mode ?? 'native',
      status: req.status ?? 'ready',
      session_id: null,
      worktree_path: null,
      branch_name: null,
      base_sha: null,
      candidate_sha: null,
      pr_url: null,
      gate_report: null,
      retry_count: 0,
      budget_usd: req.budget_usd ?? DEFAULT_TASK_BUDGET_USD,
      max_turns: req.max_turns ?? DEFAULT_TASK_MAX_TURNS,
      created_at: ts,
      updated_at: ts,
    };
    mockState.tasks.unshift(task);
    return { ...task };
  }
  const res = await requestJson<Task | { task: Task }>('/api/tasks', {
    method: 'POST',
    body: JSON.stringify(req),
  });
  return 'task' in res ? res.task : res;
}

export async function batchCreateTasks(
  req: BatchCreateTasksRequest,
  useMock = false,
): Promise<Task[]> {
  if (useMock) {
    const created: Task[] = [];
    const ts = Date.now();
    const tempIdToRealId = new Map<string, string>();
    const generatedIds = req.tasks.map((item, idx) => {
      const id = `task_${(ts + idx).toString(36)}`;
      if (item.temp_id) {
        tempIdToRealId.set(item.temp_id, id);
      }
      return id;
    });
    req.tasks.forEach((item, idx) => {
      const remappedDeps = (item.depends_on ?? []).map(
        (dep) => tempIdToRealId.get(dep) ?? dep,
      );
      const task: Task = {
        id: generatedIds[idx],
        project_id: req.project_id,
        train_id: req.train_id ?? null,
        parent_task_id: item.parent_task_id ?? null,
        github_issue_num: item.github_issue_num ?? null,
        title: item.title.trim(),
        description: item.description?.trim() ?? '',
        acceptance: item.acceptance ?? [],
        depends_on: remappedDeps,
        priority: item.priority ?? 2,
        exec_mode: item.exec_mode ?? 'worktree',
        runner_mode: item.runner_mode ?? 'native',
        status: 'ready',
        session_id: null,
        worktree_path: null,
        branch_name: null,
        base_sha: null,
        candidate_sha: null,
        pr_url: null,
        gate_report: null,
        retry_count: 0,
        budget_usd: item.budget_usd ?? DEFAULT_TASK_BUDGET_USD,
        max_turns: item.max_turns ?? DEFAULT_TASK_MAX_TURNS,
        created_at: ts + idx,
        updated_at: ts + idx,
      };
      mockState.tasks.unshift(task);
      created.push({ ...task });
    });
    return created;
  }
  const res = await requestJson<TasksListResponse | { tasks: Task[] } | Task[]>(
    '/api/tasks/batch',
    {
      method: 'POST',
      body: JSON.stringify(req),
    },
  );
  if (Array.isArray(res)) return res;
  if ('items' in res) return res.items;
  return res.tasks ?? [];
}

export async function updateTask(
  taskId: string,
  patch: UpdateTaskRequest,
  useMock = false,
): Promise<Task> {
  if (useMock) {
    const idx = mockState.tasks.findIndex((t) => t.id === taskId);
    if (idx < 0) throw new Error(`Task not found: ${taskId}`);
    const existing = mockState.tasks[idx];
    const updated: Task = {
      ...existing,
      ...patch,
      title: patch.title !== undefined ? patch.title.trim() : existing.title,
      description:
        patch.description !== undefined ? patch.description.trim() : existing.description,
      updated_at: Date.now(),
    };
    mockState.tasks[idx] = updated;
    return { ...updated };
  }
  const res = await requestJson<Task | { task: Task }>(
    `/api/tasks/${encodeURIComponent(taskId)}`,
    {
      method: 'PATCH',
      body: JSON.stringify(patch),
    },
  );
  return 'task' in res ? res.task : res;
}

export async function deleteTask(
  taskId: string,
  useMock = false,
): Promise<{ ok: boolean; id: string }> {
  if (useMock) {
    mockState.tasks = mockState.tasks.filter((t) => t.id !== taskId);
    return { ok: true, id: taskId };
  }
  const res = await requestJson<{ ok?: boolean; id?: string }>(
    `/api/tasks/${encodeURIComponent(taskId)}`,
    {
      method: 'DELETE',
    },
  );
  return { ok: res.ok ?? true, id: res.id ?? taskId };
}

export async function importIssues(
  req: ImportIssuesRequest,
  useMock = false,
): Promise<ImportIssuesResponse> {
  if (useMock) {
    const existingNums = new Set(
      mockState.tasks
        .filter((t) => t.project_id === req.project_id && t.github_issue_num !== null)
        .map((t) => t.github_issue_num),
    );
    const candidates = [
      {
        num: 131,
        title: '结算页支持优惠券叠加提示',
        description: '来自 GitHub Issue #131：选择多张满减券时清晰展示不可叠加原因。',
        priority: 1 as const,
      },
      {
        num: 132,
        title: '修复移动端地址弹窗滚动穿透',
        description: '来自 GitHub Issue #132：iOS Safari 打开收货地址抽屉时背景列表跟随滚动。',
        priority: 2 as const,
      },
      {
        num: 133,
        title: '补充 Webhook 签名校验失败告警日志',
        description: '来自 GitHub Issue #133：签名校验失败时记录脱敏请求 ID，便于排查。',
        priority: 3 as const,
      },
    ].slice(0, req.limit ?? 10);

    const imported: Task[] = [];
    let skippedCount = 0;
    const ts = Date.now();

    for (const c of candidates) {
      if (existingNums.has(c.num)) {
        skippedCount++;
        continue;
      }
      const task: Task = {
        id: `task_gh_${c.num}_${ts.toString(36).slice(-3)}`,
        project_id: req.project_id,
        train_id: req.train_id ?? null,
        parent_task_id: null,
        github_issue_num: c.num,
        title: c.title,
        description: c.description,
        acceptance: [`Closes #${c.num}`, '0-Token 4 项门禁全部通过'],
        depends_on: [],
        priority: c.priority,
        exec_mode: 'worktree',
        runner_mode: 'native',
        status: 'ready',
        session_id: null,
        worktree_path: null,
        branch_name: null,
        base_sha: null,
        candidate_sha: null,
        pr_url: null,
        gate_report: null,
        retry_count: 0,
        budget_usd: DEFAULT_TASK_BUDGET_USD,
        max_turns: DEFAULT_TASK_MAX_TURNS,
        created_at: ts,
        updated_at: ts,
      };
      mockState.tasks.unshift(task);
      imported.push({ ...task });
    }
    return { imported, skippedCount };
  }
  const res = await requestJson<
    | {
        items?: Task[];
        tasks?: Task[];
        imported?: Task[];
        skippedExisting?: number;
        skipped?: number;
        skippedCount?: number;
      }
    | Task[]
  >('/api/tasks/import-issues', {
    method: 'POST',
    body: JSON.stringify(req),
  });
  if (Array.isArray(res)) return { imported: res, skippedCount: 0 };
  const imported = res.imported ?? res.items ?? res.tasks ?? [];
  const skippedCount = res.skippedCount ?? res.skippedExisting ?? res.skipped ?? 0;
  return { imported, skippedCount };
}

export async function startTask(
  taskId: string,
  opts?: { runner_mode?: RunnerMode; train_id?: string | null },
  useMock = false,
): Promise<StartTaskResponse> {
  if (useMock) {
    const task = mockState.tasks.find((t) => t.id === taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    const nowTs = Date.now();
    task.status = 'running';
    if (opts?.runner_mode) task.runner_mode = opts.runner_mode;
    if (opts?.train_id !== undefined) task.train_id = opts.train_id;
    task.branch_name = task.branch_name ?? `relay/${task.id}`;
    task.worktree_path =
      task.worktree_path ?? `/home/dev/projects/orbit-shop/.relay/worktrees/${task.id}`;
    task.base_sha = task.base_sha ?? 'b5a91e2';
    task.session_id = task.session_id ?? 'sess_128';
    task.updated_at = nowTs;
    return { task: { ...task }, sessionId: task.session_id ?? undefined };
  }
  const body = {
    runnerMode: opts?.runner_mode,
    runner_mode: opts?.runner_mode,
    trainId: opts?.train_id,
    train_id: opts?.train_id,
  };
  const res = await requestJson<
    StartTaskResponse | { task: Task; session?: { id: string } | null } | Task
  >(`/api/tasks/${encodeURIComponent(taskId)}/start`, {
    method: 'POST',
    body: JSON.stringify(body),
  });
  if ('task' in res) {
    const sessionId =
      'sessionId' in res
        ? res.sessionId
        : 'session' in res && res.session
          ? res.session.id
          : res.task.session_id ?? undefined;
    return { task: res.task, sessionId };
  }
  return { task: res, sessionId: res.session_id ?? undefined };
}

export async function verifyTask(
  taskId: string,
  useMock = false,
): Promise<VerifyTaskResponse> {
  if (useMock) {
    const task = mockState.tasks.find((t) => t.id === taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    const report = makePassingGateReport(Date.now());
    task.gate_report = report;
    task.candidate_sha = task.candidate_sha ?? shortRandomHex(7);
    task.branch_name = task.branch_name ?? `relay/${task.id}`;
    task.worktree_path =
      task.worktree_path ?? `/home/dev/projects/orbit-shop/.relay/worktrees/${task.id}`;
    task.status = 'pr_ready';
    task.updated_at = Date.now();

    // Unblock tasks that depended on this task once verified/resolved
    for (const dep of mockState.tasks) {
      if (dep.status === 'blocked_by_dep' && dep.depends_on.includes(task.id)) {
        dep.status = 'ready';
        dep.updated_at = Date.now();
      }
    }
    return { task: { ...task }, gateReport: report };
  }
  const res = await requestJson<
    VerifyTaskResponse | { task: Task; report: GateReport } | GateReport
  >(`/api/tasks/${encodeURIComponent(taskId)}/verify`, {
    method: 'POST',
    body: JSON.stringify({}),
  });
  if ('task' in res && 'gateReport' in res) return res;
  if ('task' in res && 'report' in res) {
    return { task: res.task, gateReport: res.report };
  }
  // Fallback: fetch updated task if only GateReport returned
  const tasks = await listTasks(undefined, false);
  const found = tasks.find((t) => t.id === taskId);
  if (!found) throw new Error(`Task not found after verify: ${taskId}`);
  return { task: { ...found, gate_report: res }, gateReport: res };
}

export async function createTaskPr(
  taskId: string,
  opts?: { draft?: boolean },
  useMock = false,
): Promise<CreateTaskPrResponse> {
  if (useMock) {
    const task = mockState.tasks.find((t) => t.id === taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    const alreadyExisted = Boolean(task.pr_url);
    const prNum = 340 + Math.floor(Math.random() * 50);
    const prUrl = task.pr_url ?? `https://github.com/orbit/orbit-shop/pull/${prNum}`;
    task.pr_url = prUrl;
    task.status = 'pr_ready';
    task.updated_at = Date.now();
    return { task: { ...task }, prUrl, alreadyExisted };
  }
  const res = await requestJson<CreateTaskPrResponse | { task: Task; pr_url?: string }>(
    `/api/tasks/${encodeURIComponent(taskId)}/pr`,
    {
      method: 'POST',
      body: JSON.stringify({ draft: opts?.draft ?? true }),
    },
  );
  if ('prUrl' in res) return res;
  return {
    task: res.task,
    prUrl: res.pr_url ?? res.task.pr_url ?? '',
  };
}

export async function cleanTask(
  taskId: string,
  useMock = false,
): Promise<CleanTaskResponse> {
  if (useMock) {
    const task = mockState.tasks.find((t) => t.id === taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    task.worktree_path = null;
    task.status = 'done';
    task.updated_at = Date.now();
    return {
      task: { ...task },
      cleaned: true,
      message: '已通过离线 merge-tree 合并检测，安全清理独立 Worktree 与本地分支。',
    };
  }
  const res = await requestJson<CleanTaskResponse | { task?: Task; ok?: boolean; message?: string }>(
    `/api/tasks/${encodeURIComponent(taskId)}/clean`,
    {
      method: 'POST',
      body: JSON.stringify({}),
    },
  );
  if ('cleaned' in res && res.task) return res;
  const tasks = await listTasks(undefined, false);
  const found = res.task ?? tasks.find((t) => t.id === taskId);
  if (!found) throw new Error(`Task not found after clean: ${taskId}`);
  return {
    task: found,
    cleaned: Boolean('ok' in res ? res.ok : true),
    message: res.message,
  };
}

export async function decomposeTasks(
  req: DecomposeTasksRequest,
  useMock = false,
): Promise<DecomposeTasksResponse> {
  if (useMock) {
    const brief = req.brief.trim();
    const hasCycle = /循环|环依赖|cycle/i.test(brief);
    const lines = brief
      .split(/\n+/)
      .map((l) => l.replace(/^[-*•\d.)\s]+/, '').trim())
      .filter(Boolean);

    const drafts: DecomposeDraftTask[] =
      lines.length >= 2
        ? lines.slice(0, 6).map((line, i) => ({
            tempId: `T${i + 1}`,
            title: line.length > 36 ? `${line.slice(0, 35)}…` : line,
            description: `由温热主会话拆解自需求描述：「${line}」`,
            acceptance: ['新增/更新对应单元测试', '0-Token 4 项门禁全部通过'],
            dependsOnTempIds: hasCycle
              ? [i === 0 ? `T${Math.min(lines.length, 6)}` : `T${i}`]
              : i > 0
                ? [`T${i}`]
                : [],
            priority: i === 0 ? 1 : i < 3 ? 2 : 3,
            exec_mode: 'worktree',
            needsClarification: line.length < 8 || /待定|TBD|\?|？/.test(line),
            clarificationQuestion:
              line.length < 8 || /待定|TBD|\?|？/.test(line)
                ? `请补充「${line}」的具体边界条件与目标接口契约。`
                : undefined,
          }))
        : [
            {
              tempId: 'T1',
              title: '定义共享数据模型与接口类型',
              description: `梳理需求「${brief.slice(0, 48)}」涉及的 DTO 与数据库字段迁移。`,
              acceptance: ['TypeScript 类型检查零错误', '兼容已有历史记录字段'],
              dependsOnTempIds: hasCycle ? ['T3'] : [],
              priority: 1,
              exec_mode: 'worktree',
            },
            {
              tempId: 'T2',
              title: '实现核心业务逻辑与错误处理',
              description: '在隔离 Worktree 内实现服务端接口及关键边界守卫。',
              acceptance: ['异常输入返回确定性 4xx 响应', '覆盖核心路径单元测试'],
              dependsOnTempIds: ['T1'],
              priority: 1,
              exec_mode: 'worktree',
            },
            {
              tempId: 'T3',
              title: '前端视图接入与交互验收',
              description: '对接后端接口，补充加载态、错误态及操作确认反馈。',
              acceptance: ['浅色主题与视觉基准一致', '无控制台报错或内存泄漏'],
              dependsOnTempIds: ['T2'],
              priority: 2,
              exec_mode: 'worktree',
            },
            {
              tempId: 'T4',
              title: '确认灰度开关与回滚策略（信息不足）',
              description: '需求描述未明确是否需要特性开关或兼容旧版客户端。',
              acceptance: ['明确发布策略后补充配置'],
              dependsOnTempIds: ['T2'],
              priority: 3,
              exec_mode: 'subagent',
              needsClarification: true,
              clarificationQuestion: '是否需要按租户灰度发布，或全量随本次发布班车上线？',
            },
          ];

    const clarificationsCreated = drafts.filter((d) => d.needsClarification).length;
    return { drafts, hasCycle, clarificationsCreated };
  }

  return requestJson<DecomposeTasksResponse>('/api/tasks/decompose', {
    method: 'POST',
    body: JSON.stringify(req),
  });
}

// ============================================================================
// Release Trains API
// ============================================================================

export async function listTrains(projectId?: string, useMock = false): Promise<Train[]> {
  if (useMock) {
    const items = projectId
      ? mockState.trains.filter((tr) => tr.project_id === projectId)
      : mockState.trains;
    return items.map((tr) => ({ ...tr }));
  }
  const q = projectId ? `?projectId=${encodeURIComponent(projectId)}` : '';
  const data = await requestJson<TrainsListResponse | Train[]>(`/api/trains${q}`);
  return Array.isArray(data) ? data : data.items ?? [];
}

export async function createTrain(
  req: CreateTrainRequest,
  useMock = false,
): Promise<Train> {
  if (useMock) {
    const existing = mockState.trains.filter((tr) => tr.project_id === req.project_id);
    const seq = String(existing.length + 1).padStart(2, '0');
    const dateStr = formatTrainDate(Date.now());
    const baseBranch = req.base_branch?.trim() || 'main';
    const ts = Date.now();
    const train: Train = {
      id: `train_${dateStr.replace(/-/g, '')}_${seq}_${ts.toString(36).slice(-3)}`,
      project_id: req.project_id,
      name: req.name?.trim() || `${dateStr} 班车 #${existing.length + 1}`,
      base_branch: baseBranch,
      branch_name: `train/${dateStr}-${seq}`,
      status: 'open',
      pr_url: null,
      ci_status: 'unknown',
      fix_attempts: 0,
      created_at: ts,
      updated_at: ts,
    };
    mockState.trains.unshift(train);
    return { ...train };
  }
  const res = await requestJson<Train | { train: Train }>('/api/trains', {
    method: 'POST',
    body: JSON.stringify(req),
  });
  return 'train' in res ? res.train : res;
}

export async function boardTrain(
  trainId: string,
  taskId: string,
  useMock = false,
): Promise<BoardTrainResult> {
  if (useMock) {
    const train = mockState.trains.find((tr) => tr.id === trainId);
    const task = mockState.tasks.find((t) => t.id === taskId);
    if (!train) throw new Error(`Train not found: ${trainId}`);
    if (!task) throw new Error(`Task not found: ${taskId}`);

    // If task is already frozen or failing gate, simulate carriage ejection
    if (task.status === 'frozen' || (task.gate_report && !task.gate_report.passed)) {
      const report = task.gate_report ?? makeFailedGateReport(Date.now());
      task.status = 'frozen';
      task.gate_report = report;
      task.updated_at = Date.now();
      return {
        ok: false,
        ejected: true,
        train: { ...train },
        task: { ...task },
        gateReport: report,
        reason: '试合门禁未通过，已自动甩挂并保留隔离 Worktree 现场，不影响本趟班车其他健康车厢。',
      };
    }

    const report = makePassingGateReport(Date.now());
    task.train_id = train.id;
    task.status = 'boarded';
    task.gate_report = report;
    task.worktree_path = null; // Auto-cleaned after fast-forward boarding
    task.candidate_sha = task.candidate_sha ?? shortRandomHex(7);
    task.updated_at = Date.now();
    train.ci_status = 'pass';
    train.updated_at = Date.now();

    return {
      ok: true,
      ejected: false,
      train: { ...train },
      task: { ...task },
      gateReport: report,
      reason: '试合与 4 项门禁全绿，已快进合入班车分支并自动清理独立 Worktree。',
    };
  }
  return requestJson<BoardTrainResult>(
    `/api/trains/${encodeURIComponent(trainId)}/board/${encodeURIComponent(taskId)}`,
    {
      method: 'POST',
      body: JSON.stringify({}),
    },
  );
}

export async function publishTrainPr(
  trainId: string,
  useMock = false,
): Promise<PublishTrainPrResult> {
  if (useMock) {
    const train = mockState.trains.find((tr) => tr.id === trainId);
    if (!train) throw new Error(`Train not found: ${trainId}`);
    const boarded = mockState.tasks.filter(
      (t) => t.train_id === trainId && t.status === 'boarded',
    );
    const alreadyExisted = Boolean(train.pr_url);
    const prUrl =
      train.pr_url ?? `https://github.com/orbit/orbit-shop/pull/${342 + mockState.trains.length}`;
    train.pr_url = prUrl;
    train.status = 'pr_open';
    train.ci_status = train.ci_status === 'unknown' ? 'pending' : train.ci_status;
    train.updated_at = Date.now();
    return {
      train: { ...train },
      prUrl,
      alreadyExisted,
      boardedTaskIds: boarded.map((t) => t.id),
      closedIssues: boarded
        .map((t) => t.github_issue_num)
        .filter((n): n is number => typeof n === 'number'),
    };
  }
  return requestJson<PublishTrainPrResult>(
    `/api/trains/${encodeURIComponent(trainId)}/publish-pr`,
    {
      method: 'POST',
      body: JSON.stringify({}),
    },
  );
}

export async function syncTrainPr(
  trainId: string,
  useMock = false,
): Promise<SyncTrainPrResult> {
  if (useMock) {
    const train = mockState.trains.find((tr) => tr.id === trainId);
    if (!train) throw new Error(`Train not found: ${trainId}`);
    // Toggle between fail and pass in mock so users can experience Auto-Fix PR
    const nextCi: Train['ci_status'] =
      train.ci_status === 'pending' || train.ci_status === 'unknown'
        ? 'fail'
        : train.ci_status === 'fail'
          ? 'fail'
          : 'pass';
    train.ci_status = nextCi;
    train.updated_at = Date.now();
    return {
      train: { ...train },
      ciStatus: nextCi,
      trustedComments: [
        {
          author: 'repo-owner',
          body:
            nextCi === 'fail'
              ? 'CI 报 labels.test.ts 边界用例失败，请检查空字符串回退逻辑。'
              : '整体改动很清晰，CI 已全绿，可准备合并。',
          createdAt: new Date(minsAgo(3)).toISOString(),
          url: train.pr_url ?? undefined,
        },
      ],
      ignoredUntrustedCount: 1,
    };
  }
  return requestJson<SyncTrainPrResult>(
    `/api/trains/${encodeURIComponent(trainId)}/sync-pr`,
    {
      method: 'POST',
      body: JSON.stringify({}),
    },
  );
}

export async function fixTrainPr(
  trainId: string,
  useMock = false,
): Promise<FixTrainPrResponse> {
  if (useMock) {
    const train = mockState.trains.find((tr) => tr.id === trainId);
    if (!train) throw new Error(`Train not found: ${trainId}`);
    if (train.fix_attempts >= MAX_PR_FIX_ATTEMPTS) {
      return {
        triggered: false,
        frozen: true,
        reason: 'pr_fix_attempts_exceeded',
        train: { ...train },
        session: null,
        message: `已达到 Auto-Fix PR 上限（${MAX_PR_FIX_ATTEMPTS}/${MAX_PR_FIX_ATTEMPTS}），请人工接管。`,
      };
    }
    if (train.ci_status === 'pass') {
      return {
        triggered: false,
        reason: 'no_actionable_signals',
        train: { ...train },
        session: null,
        message: '暂无需要自动修复的 CI 失败或白名单评论',
      };
    }
    train.fix_attempts += 1;
    train.ci_status = 'pass';
    train.updated_at = Date.now();
    return {
      triggered: true,
      ok: true,
      train: { ...train },
      session: { id: 'sess_128' },
      message: `已完成第 ${train.fix_attempts}/${MAX_PR_FIX_ATTEMPTS} 次定向自动修复并推送更新，CI 状态已恢复为通过。`,
    };
  }
  return requestJson<FixTrainPrResponse>(
    `/api/trains/${encodeURIComponent(trainId)}/fix-pr`,
    {
      method: 'POST',
      body: JSON.stringify({}),
    },
  );
}

// ============================================================================
// Schedules (Automation) API
// ============================================================================

export async function listSchedules(
  projectId?: string,
  useMock = false,
): Promise<Schedule[]> {
  if (useMock) {
    const items = projectId
      ? mockState.schedules.filter((s) => s.project_id === projectId)
      : mockState.schedules;
    return items.map((s) => ({ ...s }));
  }
  const q = projectId ? `?projectId=${encodeURIComponent(projectId)}` : '';
  const data = await requestJson<SchedulesListResponse | Schedule[]>(`/api/schedules${q}`);
  return Array.isArray(data) ? data : data.items ?? [];
}

export async function createSchedule(
  req: CreateScheduleRequest,
  useMock = false,
): Promise<Schedule> {
  if (useMock) {
    const ts = Date.now();
    const sched: Schedule = {
      id: `sched_${ts.toString(36)}`,
      project_id: req.project_id,
      name: req.name.trim(),
      cron_expr: req.cron_expr.trim(),
      timezone: req.timezone?.trim() || 'Asia/Shanghai',
      missed_policy: req.missed_policy ?? 'skip',
      max_tasks_run: req.max_tasks_run ?? 3,
      auto_draft_pr: req.auto_draft_pr ?? false,
      enabled: req.enabled ?? true,
      last_run_at: null,
      next_run_at: minsLater(180),
      created_at: ts,
    };
    mockState.schedules.unshift(sched);
    return { ...sched };
  }
  const res = await requestJson<Schedule | { schedule: Schedule }>('/api/schedules', {
    method: 'POST',
    body: JSON.stringify(req),
  });
  return 'schedule' in res ? res.schedule : res;
}

export async function updateSchedule(
  id: string,
  req: UpdateScheduleRequest,
  useMock = false,
): Promise<Schedule> {
  if (useMock) {
    const idx = mockState.schedules.findIndex((s) => s.id === id);
    if (idx < 0) throw new Error(`Schedule not found: ${id}`);
    const updated: Schedule = {
      ...mockState.schedules[idx],
      ...req,
      name: req.name !== undefined ? req.name.trim() : mockState.schedules[idx].name,
      cron_expr:
        req.cron_expr !== undefined
          ? req.cron_expr.trim()
          : mockState.schedules[idx].cron_expr,
    };
    mockState.schedules[idx] = updated;
    return { ...updated };
  }
  const res = await requestJson<Schedule | { schedule: Schedule }>(
    `/api/schedules/${encodeURIComponent(id)}`,
    {
      method: 'PATCH',
      body: JSON.stringify(req),
    },
  );
  return 'schedule' in res ? res.schedule : res;
}

export async function deleteSchedule(
  id: string,
  useMock = false,
): Promise<{ ok: boolean }> {
  if (useMock) {
    mockState.schedules = mockState.schedules.filter((s) => s.id !== id);
    return { ok: true };
  }
  await requestJson(`/api/schedules/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  });
  return { ok: true };
}

export async function dryRunSchedule(
  id: string,
  useMock = false,
): Promise<ScheduleDryRunResult> {
  if (useMock) {
    const sched = mockState.schedules.find((s) => s.id === id);
    if (!sched) throw new Error(`Schedule not found: ${id}`);
    const readyTasks = mockState.tasks
      .filter(
        (t) =>
          t.project_id === sched.project_id &&
          (t.status === 'ready' || t.status === 'backlog'),
      )
      .sort((a, b) => a.priority - b.priority)
      .slice(0, sched.max_tasks_run);

    const budgetExceeded = mockState.dailySpentUsd >= mockState.dailyBudgetUsd;
    const blockedReason = budgetExceeded
      ? `今日花费 $${mockState.dailySpentUsd.toFixed(2)} 已达每日上限 $${mockState.dailyBudgetUsd.toFixed(2)}，已触发熔断。`
      : readyTasks.length === 0
        ? '当前项目需求池中没有满足依赖条件的待办任务（ready/backlog）。'
        : undefined;

    return {
      scheduleId: id,
      wouldRunTaskIds: blockedReason ? [] : readyTasks.map((t) => t.id),
      blockedReason,
      dailySpentUsd: mockState.dailySpentUsd,
      dailyBudgetUsd: mockState.dailyBudgetUsd,
      checkedAt: Date.now(),
    };
  }
  return requestJson<ScheduleDryRunResult>(
    `/api/schedules/${encodeURIComponent(id)}/dry-run`,
    {
      method: 'POST',
      body: JSON.stringify({}),
    },
  );
}

export async function runScheduleNow(
  id: string,
  useMock = false,
): Promise<RunScheduleNowResponse> {
  if (useMock) {
    const sched = mockState.schedules.find((s) => s.id === id);
    if (!sched) throw new Error(`Schedule not found: ${id}`);
    const ready = mockState.tasks
      .filter(
        (t) =>
          t.project_id === sched.project_id &&
          (t.status === 'ready' || t.status === 'backlog'),
      )
      .slice(0, sched.max_tasks_run);
    sched.last_run_at = Date.now();
    if (ready.length === 0) {
      return {
        ok: true,
        startedTaskIds: [],
        message: '定时窗口已执行：暂无可领取的待办任务。',
      };
    }
    const first = ready[0];
    first.status = 'running';
    first.runner_mode = 'api_sdk';
    first.updated_at = Date.now();
    return {
      ok: true,
      startedTaskIds: [first.id],
      message: `已按单写者约束拉起任务 ${first.title}（${first.id}），其余 ${Math.max(0, ready.length - 1)} 项排队等待。`,
    };
  }
  const res = await requestJson<
    RunScheduleNowResponse | { ok?: boolean; started?: string[]; startedTaskIds?: string[]; message?: string }
  >(`/api/schedules/${encodeURIComponent(id)}/run-now`, {
    method: 'POST',
    body: JSON.stringify({}),
  });
  return {
    ok: res.ok ?? true,
    startedTaskIds: res.startedTaskIds ?? ('started' in res ? res.started ?? [] : []),
    message: res.message,
  };
}
