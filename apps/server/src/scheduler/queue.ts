import { sshRunner, baseFor, remoteGate } from '../git/remote.js';
import type { ExecRemoteCommandOptions } from '../runners/remote/ssh-control.js';
// ============================================================================
// Lane 3B: 0-Token Unattended Task Queue & State Machine (TaskOrchestrator)
// Enforces:
// - Single-writer lock per project (at most 1 running/verifying/repairing task)
// - Dependency gating (all depends_on in 'done' | 'boarded')
// - Daily global budget circuit breaker
// - Red Line 1 compliance lock in unattended mode (api_sdk + valid credentials)
// - 0-Token 4-check gate -> Release Train boarding / Draft PR
// - Strike-1 compact (<= 2KB) targeted repair -> Strike-2 freeze + BFS dep block
// - Bounded Auto-Fix PR (max 2 attempts, trusted whitelist reviewers only)
// ============================================================================

import fs from 'node:fs';
import {
  CACHE_TTL_1H_SEC,
  CACHE_TTL_5M_SEC,
  DEFAULT_DAILY_BUDGET_USD,
  MAX_PR_FIX_ATTEMPTS,
  MAX_STRIKE_RETRIES,
  REPAIR_REPORT_NOTE,
  buildFlowPrompt,
  deriveSessionTitle,
  type GateReport,
  type NeedsYouItem,
  type Project,
  type RemoteHost,
  type RunnerAdapter,
  type RunnerCallbacks,
  type RunnerMode,
  type Session,
  type Task,
  type TaskStatus,
  type Train,
} from '@relay/shared';
import type { RelayDatabase } from '../db/database.js';
import { runVerificationGate, type VerificationGateInput } from '../gate/index.js';
import {
  boardTrainCarriage,
  commitCandidate,
  createTrainBranch,
  createWorktree,
  execGit,
  publishTaskDraftPr,
  publishTrainPr,
  resolveBaseRef,
  syncPrSignals,
  type BoardTrainCarriageResult,
  type CommandRunner,
  type GhExecFn,
  type PrSignalsResult,
} from '../git/index.js';
import { RunnerComplianceError, type RunnerRegistry } from '../runners/registry.js';
import type { SseHub } from '../sse.js';

export const ACTIVE_WRITER_STATUSES: ReadonlySet<TaskStatus> = new Set([
  'running',
  'verifying',
  'repairing',
]);

export const SATISFIED_DEP_STATUSES: ReadonlySet<TaskStatus> = new Set([
  'done',
  'boarded',
]);

export class TaskAdmissionError extends Error {
  public readonly code: string;
  public readonly statusCode: number;
  public readonly details?: Record<string, unknown>;

  constructor(
    message: string,
    code: string,
    statusCode = 409,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'TaskAdmissionError';
    this.code = code;
    this.statusCode = statusCode;
    this.details = details;
  }
}

export interface TaskOrchestratorOptions {
  db: RelayDatabase;
  sse: SseHub;
  registry: RunnerRegistry;
  createRunnerCallbacks: (session: Session) => RunnerCallbacks;
  markSessionActive: (sessionId: string) => void;
  isSessionActive: (sessionId: string) => boolean;
  remoteSshOpts?: ExecRemoteCommandOptions;
  getRemoteRunner?: () => RunnerAdapter | undefined;
  /** Send Relay's own message into an existing chat. */
  deliver?: (session: Session, text: string, extra?: Record<string, unknown>) => Promise<void>;
  runGateFn?: (input: VerificationGateInput) => Promise<GateReport>;
  ghExec?: GhExecFn;
  gitRunner?: CommandRunner;
}

export interface StartTaskOptions {
  unattended?: boolean;
  runnerMode?: RunnerMode;
  baseBranch?: string;
  remoteHostId?: string | null;
}

export interface StartTaskResult {
  task: Task;
  session: Session;
  train?: Train | null;
}

export interface VerifyAndAdvanceOptions {
  autoDraftPr?: boolean;
  allowRepair?: boolean;
  forceStrikeRepair?: boolean;
  timeoutMs?: number;
  ghExec?: GhExecFn;
  gitRunner?: CommandRunner;
}

export interface VerifyAndAdvanceResult {
  outcome: 'boarded' | 'pr_ready' | 'repairing' | 'frozen';
  task: Task;
  gateReport: GateReport;
  boardResult?: BoardTrainCarriageResult;
  prUrl?: string;
  repairPrompt?: string;
  blockedTaskIds?: string[];
  needsYou?: NeedsYouItem;
}

export interface AutoFixTrainPrOptions {
  unattended?: boolean;
  runnerMode?: RunnerMode;
  ghExec?: GhExecFn;
  gitRunner?: CommandRunner;
}

export interface AutoFixTrainPrResult {
  triggered: boolean;
  frozen?: boolean;
  reason?: string;
  train: Train;
  signals: PrSignalsResult;
  session?: Session;
  needsYou?: NeedsYouItem;
}

export interface UnattendedBatchOptions {
  maxTasksRun: number;
  autoDraftPr: boolean;
  turnTimeoutMs?: number;
}

export interface UnattendedBatchResult {
  startedTaskIds: string[];
  outcomes: Array<{ taskId: string; outcome: VerifyAndAdvanceResult['outcome'] }>;
  stoppedReason?: string;
  trainPrUrl?: string;
}

function formatTrainDate(ts: number): string {
  const d = new Date(ts);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function buildTaskPrompt(task: Task): string {
  const parts = [`# Task: ${task.title}`];
  if (task.context?.template === 'train') parts.push('发布班车任务。完成后汇报改动与验证结果，等待统一集成，不自行发布。');
  if (task.context?.template === 'direct_pr') parts.push('独立 PR 任务。完成后汇报改动、验证结果和建议的 PR 摘要，不自行发布。');
  if (task.description.trim().length > 0) {
    parts.push('', task.description.trim());
  }
  if (task.acceptance.length > 0) {
    parts.push('', '## Acceptance Criteria');
    for (const ac of task.acceptance) {
      parts.push(`- ${ac}`);
    }
  }
  return parts.join('\n');
}

function buildCompactRepairPrompt(task: Task, compactFailureJson: string): string {
  // Guarantee compact failure payload never exceeds 2048 bytes UTF-8
  let safeJson = compactFailureJson;
  if (Buffer.byteLength(safeJson, 'utf8') > 2048) {
    safeJson = Buffer.from(safeJson, 'utf8').subarray(0, 2045).toString('utf8') + '...';
  }
  return [
    `0-Token 验证门禁未通过（任务 ${task.id} · Strike-1 定向修复）。`,
    '请仅修复以下压缩诊断中的失败项，严禁跳过测试或删除断言：',
    safeJson,
  ].join('\n');
}

function buildAutoFixPrPrompt(train: Train, signals: PrSignalsResult): string {
  const sections: string[] = [
    `# Release Train PR Auto-Fix: ${train.name} (${train.branch_name})`,
    '',
    '请针对以下 CI 失败项与可信白名单 Reviewer 评审意见进行定向修复，并确保通过全部门禁测试：',
  ];

  if (signals.failedChecks.length > 0) {
    sections.push('', '## Failed CI Checks');
    for (const c of signals.failedChecks.slice(0, 10)) {
      sections.push(`- ${c.name}: ${c.conclusion ?? 'FAILED'}${c.detailsUrl ? ` (${c.detailsUrl})` : ''}`);
    }
  }

  if (signals.trustedComments.length > 0) {
    sections.push('', '## Trusted Reviewer Comments');
    for (const c of signals.trustedComments.slice(0, 10)) {
      const compactBody = c.body.length > 400 ? `${c.body.slice(0, 397)}...` : c.body;
      sections.push(`- @${c.author}: ${compactBody}`);
    }
  }

  return sections.join('\n');
}

export class TaskOrchestrator {
  private readonly db: RelayDatabase;
  private readonly sse: SseHub;
  private readonly registry: RunnerRegistry;
  private readonly createRunnerCallbacks: (session: Session) => RunnerCallbacks;
  private readonly markSessionActive: (sessionId: string) => void;
  private readonly isSessionActive: (sessionId: string) => boolean;
  private readonly remoteSshOpts?: ExecRemoteCommandOptions;
  private readonly getRemoteRunner?: () => RunnerAdapter | undefined;
  private readonly deliver?: TaskOrchestratorOptions['deliver'];
  private readonly runGateFn: (input: VerificationGateInput) => Promise<GateReport>;
  private readonly ghExec?: GhExecFn;
  private readonly gitRunner?: CommandRunner;

  constructor(options: TaskOrchestratorOptions) {
    this.remoteSshOpts = options.remoteSshOpts;
    this.db = options.db;
    this.sse = options.sse;
    this.registry = options.registry;
    this.createRunnerCallbacks = options.createRunnerCallbacks;
    this.markSessionActive = options.markSessionActive;
    this.isSessionActive = options.isSessionActive;
    this.getRemoteRunner = options.getRemoteRunner;
    this.deliver = options.deliver;
    this.runGateFn = options.runGateFn ?? runVerificationGate;
    this.ghExec = options.ghExec;
    this.gitRunner = options.gitRunner;
  }

  public getActiveWriterTask(projectId: string, excludeTaskId?: string): Task | null {
    const tasks = this.db.listTasks({ projectId });
    return (
      tasks.find(
        (t) => t.id !== excludeTaskId && ACTIVE_WRITER_STATUSES.has(t.status),
      ) ?? null
    );
  }

  public getDailyBudgetState(projectId: string): {
    spentUsd: number;
    budgetUsd: number;
    exceeded: boolean;
  } {
    const today = this.db.getInsightsToday(projectId);
    const project = this.db.getProject(projectId);
    const budgetUsd =
      project?.config.dailyBudgetUsd && project.config.dailyBudgetUsd > 0
        ? project.config.dailyBudgetUsd
        : today.dailyBudgetUsd || DEFAULT_DAILY_BUDGET_USD;
    return {
      spentUsd: today.estimatedCostUsd,
      budgetUsd,
      exceeded: today.estimatedCostUsd >= budgetUsd,
    };
  }

  public getUnmetDependencies(task: Task): Array<{ id: string; status: TaskStatus | 'missing' }> {
    const unmet: Array<{ id: string; status: TaskStatus | 'missing' }> = [];
    for (const depId of task.depends_on) {
      const dep = this.db.getTask(depId);
      if (!dep) {
        unmet.push({ id: depId, status: 'missing' });
      } else if (!SATISFIED_DEP_STATUSES.has(dep.status)) {
        unmet.push({ id: depId, status: dep.status });
      }
    }
    return unmet;
  }

  public getEligibleReadyTasks(
    projectId: string,
    opts?: { unattended?: boolean; limit?: number },
  ): Task[] {
    if (opts?.unattended && this.db.getProject(projectId)?.remote_host_id) return [];
    const readyTasks = this.db.listTasks({ projectId, status: 'ready' });
    const eligible: Task[] = [];
    for (const task of readyTasks) {
      if (opts?.unattended && (task.runner_mode !== 'api_sdk' || task.context?.remoteHostId)) {
        continue;
      }
      if (this.getUnmetDependencies(task).length > 0) {
        continue;
      }
      eligible.push(task);
      if (opts?.limit && eligible.length >= opts.limit) {
        break;
      }
    }
    return eligible;
  }

  private async isGitRepository(cwd: string, runner?: CommandRunner): Promise<boolean> {
    if (!runner?.remote && !fs.existsSync(cwd)) return false;
    const res = await execGit(cwd, ['rev-parse', '--is-inside-work-tree'], {
      runner: runner ?? this.gitRunner,
    });
    return res.exitCode === 0 && res.stdout.trim() === 'true';
  }

  private async hasLocalBranch(
    cwd: string,
    branchName: string,
    runner?: CommandRunner,
  ): Promise<boolean> {
    const res = await execGit(
      cwd,
      ['rev-parse', '--verify', '--quiet', `refs/heads/${branchName}^{commit}`],
      { runner: runner ?? this.gitRunner },
    );
    return res.exitCode === 0;
  }

  public async ensureOpenTrain(
    project: Project,
    preferredTrainId?: string | null,
    runner?: CommandRunner,
  ): Promise<Train> {
    if (preferredTrainId) {
      const preferred = this.db.getTrain(preferredTrainId);
      if (preferred && preferred.project_id === project.id && preferred.status === 'open') {
        return preferred;
      }
    }

    const existingOpen = this.db
      .listTrains(project.id)
      .find((t) => t.status === 'open');
    if (existingOpen) {
      return existingOpen;
    }

    const gitRepo = await this.isGitRepository(project.cwd, runner);
    const baseBranch = gitRepo ? await baseFor(project.cwd, project.default_base_branch || 'main', runner ?? this.gitRunner) : project.default_base_branch;
    let branchName: string;
    let seqNum: number;
    const dateStr = formatTrainDate(Date.now());

    if (gitRepo) {
      const created = await createTrainBranch(project.cwd, baseBranch, dateStr, {
        runner: runner ?? this.gitRunner, reserved: this.db.listTrains(project.id).map(t => t.branch_name),
      });
      branchName = created.branchName;
      seqNum = created.seq;
    } else {
      const existing = this.db.listTrains(project.id);
      seqNum = existing.length + 1;
      branchName = `train/${dateStr}-${String(seqNum).padStart(2, '0')}`;
    }

    const train = this.db.createTrain({
      project_id: project.id,
      name: `${dateStr} 班车 #${seqNum}`,
      base_branch: baseBranch,
      branch_name: branchName,
      status: 'open',
    });
    this.sse.broadcast({ type: 'train', data: train });
    return train;
  }

  /**
   * Admit and start a task:
   * - Single-writer check per project
   * - Dependencies all in `done` or `boarded`
   * - Daily budget < dailyBudgetUsd
   * - Unattended compliance lock (`api_sdk` + valid API credentials)
   * - Creates isolated Git Worktree according to `project.workflow_template`
   * - Binds session & starts Runner
   */
  // Git and SSH setup yield before a task is persisted as running.
  private readonly starting = new Set<string>();
  private readonly verifying = new Set<string>();

  public async startTask(taskId: string, opts: StartTaskOptions = {}): Promise<StartTaskResult> {
    const task = this.db.getTask(taskId);
    if (!task) throw new TaskAdmissionError('任务不存在', 'TASK_NOT_FOUND', 404);
    if (this.starting.has(task.project_id) || ACTIVE_WRITER_STATUSES.has(task.status) ||
        SATISFIED_DEP_STATUSES.has(task.status)) {
      throw new TaskAdmissionError('任务正在启动、执行或已完成，请勿重复启动', 'SINGLE_WRITER_BUSY', 409);
    }
    this.starting.add(task.project_id);
    try { return await this.startAdmittedTask(taskId, opts); }
    finally { this.starting.delete(task.project_id); }
  }

  private async startAdmittedTask(
    taskId: string,
    opts: StartTaskOptions = {},
  ): Promise<StartTaskResult> {
    const task = this.db.getTask(taskId);
    if (!task) {
      throw new TaskAdmissionError(`Task not found: ${taskId}`, 'TASK_NOT_FOUND', 404);
    }

    const project = this.db.getProject(task.project_id);
    if (!project) {
      throw new TaskAdmissionError(
        `Project not found: ${task.project_id}`,
        'PROJECT_NOT_FOUND',
        404,
      );
    }

    if (task.parent_task_id && this.db.getTask(task.parent_task_id)?.context?.issueNumbers) {
      throw new TaskAdmissionError('此 Issue 已加入合并任务，请从合并任务启动', 'GROUPED', 409);
    }
    // 1. Single-writer lock
    const activeWriter = this.getActiveWriterTask(project.id, task.id);
    if (activeWriter) {
      throw new TaskAdmissionError(
        `项目 ${project.name} 已有活跃写任务 "${activeWriter.title}" (${activeWriter.status})，同一时刻仅允许 1 个活跃写者。`,
        'SINGLE_WRITER_BUSY',
        409,
        { activeTaskId: activeWriter.id, activeStatus: activeWriter.status },
      );
    }

    // 2. Dependency check
    const unmetDeps = this.getUnmetDependencies(task);
    if (unmetDeps.length > 0) {
      throw new TaskAdmissionError(
        `任务 "${task.title}" 的前置依赖尚未完成：${unmetDeps.map((d) => `${d.id}(${d.status})`).join(', ')}`,
        'UNMET_DEPENDENCIES',
        409,
        { unmetDeps },
      );
    }

    // Requirements split out of a chat stay in that chat: its context and prompt
    // cache are reused and no extra session appears.
    const source = task.context?.items && !opts.unattended && this.deliver && task.context.sourceSessionId
      ? this.db.getSession(task.context.sourceSessionId) : null;
    const chat = source && !source.archived && source.status !== 'running' &&
      source.remote_host_id === project.remote_host_id && source.cwd === project.cwd ? source : null;

    // 3. Daily global budget circuit breaker. Subscription chats the user is
    // already in have only an estimated cost, so they are not cut off by it.
    const budgetState = this.getDailyBudgetState(project.id);
    if (budgetState.exceeded && !(chat && chat.runner_mode === 'native')) {
      throw new TaskAdmissionError(
        `项目当日预算已达上限（$${budgetState.spentUsd.toFixed(4)} / $${budgetState.budgetUsd}），拒绝派发新任务。`,
        'DAILY_BUDGET_EXCEEDED',
        429,
        budgetState,
      );
    }

    // 4. Runner resolution & Red Line 1 unattended compliance lock
    const effectiveRunnerMode: RunnerMode = opts.runnerMode ?? task.runner_mode;
    const effectiveRemoteHostId =
      opts.remoteHostId !== undefined
        ? opts.remoteHostId
        : (task.context ? task.context.remoteHostId : project.remote_host_id);
    if (effectiveRemoteHostId && effectiveRunnerMode === 'api_sdk') {
      throw new TaskAdmissionError('SSH 任务不能交给本地 API 执行器', 'REMOTE_REQUIRES_NATIVE', 409);
    }
    const template = task.context?.template ?? project.workflow_template;

    let runner: RunnerAdapter;
    let remoteHost: RemoteHost | null = null;

    if (opts.unattended) {
      if (effectiveRunnerMode !== 'api_sdk') {
        throw new RunnerComplianceError(
          '无人值守调度禁止使用 native 消费者订阅模式，任务必须绑定 api_sdk 与有效官方 API 凭据。',
          'COMPLIANCE_UNATTENDED_REQUIRES_API_SDK',
          403,
        );
      }
      runner = this.registry.requireRunner('api_sdk', { unattended: true });
    } else if (effectiveRemoteHostId && effectiveRunnerMode === 'native') {
      remoteHost = this.db.getRemoteHost(effectiveRemoteHostId);
      if (!remoteHost) {
        throw new TaskAdmissionError(
          `Remote host not found: ${effectiveRemoteHostId}`,
          'REMOTE_HOST_NOT_FOUND',
          404,
        );
      }
      const remoteRunner = this.getRemoteRunner?.();
      if (!remoteRunner) {
        throw new RunnerComplianceError(
          '远程 SSH 执行器当前不可用。',
          'RUNNER_UNAVAILABLE',
          503,
        );
      }
      runner = remoteRunner;
    } else {
      runner = this.registry.requireRunner(effectiveRunnerMode);
    }

    // 5. Worktree & Release Train preparation
    let train: Train | null = null;
    let worktreePath: string | null = task.worktree_path;
    let branchName: string | null = task.branch_name;
    let baseSha: string | null = task.base_sha;

    if (effectiveRemoteHostId !== project.remote_host_id) {
      throw new TaskAdmissionError('请先将任务绑定到对应执行器的项目', 'HOST_MISMATCH', 409);
    }
    const gitRunner = remoteHost ? sshRunner(remoteHost, this.remoteSshOpts) : this.gitRunner;
    const gitRepo = await this.isGitRepository(project.cwd, gitRunner);
    if (!gitRepo && task.context?.template) {
      throw new TaskAdmissionError('请确认项目是可访问的 Git 仓库', 'INVALID_REPO', 409);
    }
    if (remoteHost && (!gitRepo || !project.cwd.startsWith('/') || task.exec_mode !== 'worktree')) {
      throw new TaskAdmissionError('SSH 开发需要可访问的绝对 Git 仓库路径和独立工作树', 'INVALID_REMOTE_REPO', 409);
    }

    if (template === 'train') {
      train = await this.ensureOpenTrain(project, task.train_id, gitRunner);
      if (gitRepo && task.exec_mode === 'worktree') {
        // Ensure train branch exists in git even if train record was created earlier
        if (!(await this.hasLocalBranch(project.cwd, train.branch_name, gitRunner))) {
          const resolved = await resolveBaseRef(project.cwd, train.base_branch, {
            runner: gitRunner,
          });
          await execGit(
            project.cwd,
            ['branch', train.branch_name, resolved.sha],
            { runner: gitRunner },
          );
        }
        const wt = await createWorktree(project.cwd, task.id, train.branch_name, {
          runner: gitRunner,
        });
        worktreePath = wt.worktreePath;
        branchName = wt.branchName;
        baseSha = wt.baseSha;
      }
    } else if (template === 'direct_pr') {
      if (gitRepo && task.exec_mode === 'worktree') {
        const resolved = await resolveBaseRef(
          project.cwd,
          opts.baseBranch ?? await baseFor(project.cwd, project.default_base_branch, gitRunner),
          { runner: gitRunner },
        );
        const wt = await createWorktree(project.cwd, task.id, resolved.ref, {
          runner: gitRunner,
        });
        worktreePath = wt.worktreePath;
        branchName = wt.branchName;
        baseSha = wt.baseSha;
      }
    } else {
      // custom workflow: optional worktree when exec_mode === 'worktree' and baseBranch/git available
      if (gitRepo && task.exec_mode === 'worktree') {
        const resolved = await resolveBaseRef(
          project.cwd,
          opts.baseBranch ?? await baseFor(project.cwd, project.default_base_branch, gitRunner),
          { runner: gitRunner },
        );
        const wt = await createWorktree(project.cwd, task.id, resolved.ref, {
          runner: gitRunner,
        });
        worktreePath = wt.worktreePath;
        branchName = wt.branchName;
        baseSha = wt.baseSha;
      }
    }

    if (chat) {
      if (!worktreePath) throw new TaskAdmissionError('没有可用的独立工作树', 'INVALID_REPO', 409);
      const data = this.db.updateTask(task.id, {
        train_id: train?.id ?? null, status: 'running', session_id: chat.id,
        worktree_path: worktreePath, branch_name: branchName, base_sha: baseSha,
      })!;
      const session = this.db.linkSessionTask(chat.id, task.id) ?? chat;
      this.sse.broadcast({ type: 'task', data });
      this.sse.broadcast({ type: 'session', data: session });
      try {
        await this.deliver!(session, buildFlowPrompt(data, task.context!.items!, train?.name));
      } catch (err) {
        const reverted = this.db.updateTask(task.id, { status: task.status });
        if (reverted) this.sse.broadcast({ type: 'task', data: reverted });
        throw err;
      }
      return { task: this.db.getTask(task.id) ?? data, session: this.db.getSession(chat.id) ?? session, train };
    }

    const sessionCwd = worktreePath ?? task.context?.cwd ?? project.cwd;
    const prompt = task.context?.items
      ? buildFlowPrompt({ worktree_path: worktreePath, branch_name: branchName }, task.context.items, train?.name)
      : buildTaskPrompt(task);

    // 6. Create fresh session (Red Line 4: clean fresh session for delayed/unattended work)
    const session = this.db.createSession({
      project_id: project.id,
      task_id: task.id,
      remote_host_id: remoteHost?.id ?? null,
      runner_mode: effectiveRunnerMode,
      agent_cli: task.context?.agent ?? remoteHost?.default_agent ?? 'claude',
      model: task.context?.model,
      effort: task.context?.effort,
      fast_mode: task.context?.fast,
      permission_mode: task.context?.permission,
      title: deriveSessionTitle(task.title),
      cwd: sessionCwd,
      status: 'running',
      cache_ttl_sec:
        effectiveRunnerMode === 'native' ? CACHE_TTL_1H_SEC : CACHE_TTL_5M_SEC,
    });

    const userEvent = this.db.appendEvent({
      session_id: session.id,
      kind: 'user',
      payload: { text: prompt },
    });
    this.sse.broadcast({ type: 'event', data: userEvent });

    const runningTask = this.db.updateTask(task.id, {
      train_id: train ? train.id : null,
      runner_mode: effectiveRunnerMode,
      status: 'running',
      session_id: session.id,
      worktree_path: worktreePath,
      branch_name: branchName,
      base_sha: baseSha,
    })!;
    this.sse.broadcast({ type: 'task', data: runningTask });

    try {
      const callbacks = this.createRunnerCallbacks(session);
      const { claudeSessionId } = await runner.start(
        {
          sessionId: session.id,
          cwd: sessionCwd,
          remoteHost,
          agentCli: session.agent_cli,
          model: session.model,
          effort: session.effort,
          fastMode: session.fast_mode,
          permissionMode: task.context?.permission,
          prompt,
          budgetUsd: task.budget_usd,
          maxTurns: task.max_turns,
          allowedWriteRoot: worktreePath ?? sessionCwd,
          allowedBashPrefixes: project.config.allowedBashPrefixes,
        },
        callbacks,
      );
      this.markSessionActive(session.id);

      const updatedSession =
        this.db.updateSession(session.id, { claude_session_id: claudeSessionId }) ?? session;
      this.sse.broadcast({ type: 'session', data: updatedSession });

      return {
        task: this.db.getTask(task.id) ?? runningTask,
        session: updatedSession,
        train,
      };
    } catch (err) {
      // Revert task status cleanly so single-writer lock is not poisoned
      const reverted = this.db.updateTask(task.id, { status: task.status });
      if (reverted) this.sse.broadcast({ type: 'task', data: reverted });
      const errSession = this.db.updateSession(session.id, { status: 'error' });
      if (errSession) this.sse.broadcast({ type: 'session', data: errSession });
      throw err;
    }
  }

  /**
   * Deterministic BFS over `depends_on` edges to mark all direct and transitive
   * downstream tasks as `blocked_by_dep` when an upstream task freezes.
   */
  public propagateDependencyBlock(failedTaskId: string, projectId: string): string[] {
    const allTasks = this.db.listTasks({ projectId });
    const dependents = new Map<string, Task[]>();

    for (const t of allTasks) {
      for (const depId of t.depends_on) {
        const list = dependents.get(depId);
        if (list) list.push(t);
        else dependents.set(depId, [t]);
      }
    }

    const visited = new Set<string>([failedTaskId]);
    const queue: string[] = [failedTaskId];
    const blockedIds: string[] = [];

    while (queue.length > 0) {
      const currentId = queue.shift()!;
      for (const downstream of dependents.get(currentId) ?? []) {
        if (visited.has(downstream.id)) continue;
        visited.add(downstream.id);
        queue.push(downstream.id);

        if (
          downstream.status !== 'done' &&
          downstream.status !== 'boarded' &&
          downstream.status !== 'frozen' &&
          downstream.status !== 'blocked_by_dep'
        ) {
          const updated = this.db.updateTask(downstream.id, {
            status: 'blocked_by_dep',
          });
          if (updated) {
            this.sse.broadcast({ type: 'task', data: updated });
            blockedIds.push(updated.id);
          }
        }
      }
    }

    return blockedIds;
  }

  /**
   * Commit candidate C1 -> Run 4-check 0-Token gate -> Persist report/artifact ->
   * Advance (`boarded` / `pr_ready`), trigger Strike-1 compact repair, or freeze (Strike-2)
   * with downstream `blocked_by_dep` propagation and `needs_you(kind='blocked')`.
   */
  public async verifyAndAdvanceTask(taskId: string, opts: VerifyAndAdvanceOptions = {}): Promise<VerifyAndAdvanceResult> {
    const task = this.db.getTask(taskId);
    if (!task) throw new TaskAdmissionError('任务不存在', 'TASK_NOT_FOUND', 404);
    if (this.verifying.has(taskId) || SATISFIED_DEP_STATUSES.has(task.status) ||
        (task.exec_mode === 'worktree' && !task.worktree_path && task.context?.template)) {
      throw new TaskAdmissionError('任务已验收、正在验收或尚未创建工作树', 'INVALID_VERIFY_STATE', 409);
    }
    if (task.context && task.session_id && this.db.getSession(task.session_id)?.status === 'running') {
      throw new TaskAdmissionError('请等当前对话完成后再验收', 'SESSION_BUSY', 409);
    }
    this.verifying.add(taskId);
    try {
      return await this.advanceCandidate(taskId, opts);
    } catch (err) {
      if (this.db.getTask(taskId)?.status === 'verifying') {
        const restored = this.db.updateTask(taskId, {status: task.status});
        if (restored) this.sse.broadcast({type: 'task', data: restored});
      }
      throw err;
    } finally { this.verifying.delete(taskId); }
  }

  private async advanceCandidate(
    taskId: string,
    opts: VerifyAndAdvanceOptions = {},
  ): Promise<VerifyAndAdvanceResult> {
    const task = this.db.getTask(taskId);
    if (!task) {
      throw new TaskAdmissionError(`Task not found: ${taskId}`, 'TASK_NOT_FOUND', 404);
    }

    const project = this.db.getProject(task.project_id);
    if (!project) {
      throw new TaskAdmissionError(
        `Project not found: ${task.project_id}`,
        'PROJECT_NOT_FOUND',
        404,
      );
    }

    const host = project.remote_host_id ? this.db.getRemoteHost(project.remote_host_id) : null;
    const sourceSession = task.session_id ? this.db.getSession(task.session_id) : null;
    if ((sourceSession && sourceSession.remote_host_id !== project.remote_host_id) ||
        (project.remote_host_id && (!host || !task.worktree_path || !task.branch_name))) {
      throw new TaskAdmissionError('执行器或工作树不匹配，已停止验收', 'INVALID_WORKTREE', 409);
    }
    const gitRunner = host ? sshRunner(host, this.remoteSshOpts) : opts.gitRunner ?? this.gitRunner;
    const gate = gitRunner?.remote ? (input: VerificationGateInput) => remoteGate(gitRunner, input) : this.runGateFn;
    const ghExec = opts.ghExec ?? this.ghExec;
    if (host && (!await this.isGitRepository(task.worktree_path!, gitRunner) ||
        (await execGit(task.worktree_path!, ['branch','--show-current'], {runner: gitRunner})).stdout.trim() !== task.branch_name)) {
      throw new TaskAdmissionError('远端任务分支已变更，已停止验收', 'INVALID_BRANCH', 409);
    }
    const worktreePath = task.worktree_path ?? project.cwd;

    const verifyingTask = this.db.updateTask(task.id, { status: 'verifying' })!;
    this.sse.broadcast({ type: 'task', data: verifyingTask });

    // 1. Commit candidate C1/C2 if inside git worktree
    let candidateSha = verifyingTask.candidate_sha;
    if (await this.isGitRepository(worktreePath, gitRunner)) {
      const commitRes = await commitCandidate(
        worktreePath,
        `relay(${task.id}): ${task.title}`,
        { runner: gitRunner },
      );
      if ((task.context?.issueNumbers || task.context?.items) && commitRes.sha === task.base_sha) {
        throw new TaskAdmissionError('当前工作树还没有改动，暂时无法上车', 'EMPTY_CANDIDATE', 409);
      }
      candidateSha = commitRes.sha;
      this.db.updateTask(task.id, { candidate_sha: candidateSha });
    }

    // 2. Run 0-Token 4-check verification gate
    const gateReport = await gate({
      worktreePath,
      baseSha: verifyingTask.base_sha ?? undefined,
      config: project.config,
      timeoutMs: opts.timeoutMs,
    });

    const sessionIdForRecords = verifyingTask.session_id ?? `task:${task.id}`;
    const gateArtifact = this.db.createArtifact({
      session_id: sessionIdForRecords,
      task_id: task.id,
      kind: 'gate_report',
      path_or_ref: candidateSha ?? worktreePath,
      summary: gateReport.passed
        ? '0-Token 4项门禁全部通过'
        : `0-Token 门禁未通过（${gateReport.checks.filter((c) => c.status === 'fail').map((c) => c.checkId).join(', ')}）`,
      meta: { report: gateReport },
    });
    this.sse.broadcast({ type: 'artifact', data: gateArtifact });

    if (verifyingTask.session_id && this.db.getSession(verifyingTask.session_id)) {
      const gateEvent = this.db.appendEvent({
        session_id: verifyingTask.session_id,
        kind: 'gate',
        payload: { taskId: task.id, report: gateReport },
      });
      this.sse.broadcast({ type: 'event', data: gateEvent });
    }

    // 3. All checks passed -> advance by workflow template
    if (gateReport.passed) {
      if (
        (task.context?.template ?? project.workflow_template) === 'train' &&
        verifyingTask.train_id &&
        verifyingTask.worktree_path &&
        verifyingTask.branch_name
      ) {
        const train = this.db.getTrain(verifyingTask.train_id);
        if (train && (await this.isGitRepository(project.cwd, gitRunner))) {
          const boardResult = await boardTrainCarriage({
            projectCwd: project.cwd,
            trainBranch: train.branch_name,
            taskWorktreePath: verifyingTask.worktree_path,
            taskBranch: verifyingTask.branch_name,
            runGateFn: (wtPath, bSha) =>
              gate({
                worktreePath: wtPath,
                baseSha: bSha,
                config: project.config,
                timeoutMs: opts.timeoutMs,
              }),
            runner: gitRunner,
          });

          if (boardResult.ok) {
            const boardedTask = this.db.updateTask(task.id, {
              status: 'boarded',
              candidate_sha: boardResult.newTrainSha ?? candidateSha,
              gate_report: boardResult.gateReport ?? gateReport,
              worktree_path: null,
            })!;
            this.sse.broadcast({ type: 'task', data: boardedTask });
            return {
              outcome: 'boarded',
              task: boardedTask,
              gateReport: boardResult.gateReport ?? gateReport,
              boardResult,
            };
          }

          // Carriage ejected (conflict or post-rebase gate failed): freeze intact, never poison train!
          const effectiveReport = boardResult.gateReport ?? gateReport;
          const frozenTask = this.db.updateTask(task.id, {
            status: 'frozen',
            candidate_sha: candidateSha,
            gate_report: effectiveReport,
          })!;
          this.sse.broadcast({ type: 'task', data: frozenTask });

          const blockedTaskIds = this.propagateDependencyBlock(task.id, project.id);
          const needsYou = this.db.createNeedsYou({
            session_id: sessionIdForRecords,
            task_id: task.id,
            kind: 'blocked',
            title: `发布班车甩挂冻结：${task.title}`,
            payload: {
              reason: boardResult.reason ?? 'train_ejected',
              detail: boardResult.detail,
              trainId: train.id,
              trainBranch: train.branch_name,
              worktreePath: frozenTask.worktree_path,
              branchName: frozenTask.branch_name,
              candidateSha: frozenTask.candidate_sha,
              gateReport: effectiveReport,
              blockedTaskIds,
            },
          });
          this.sse.broadcast({ type: 'needs_you', data: needsYou });

          return {
            outcome: 'frozen',
            task: frozenTask,
            gateReport: effectiveReport,
            boardResult,
            blockedTaskIds,
            needsYou,
          };
        }
      }

      // direct_pr / custom (or non-git fallback): mark pr_ready and optionally open Draft PR
      let prUrl = verifyingTask.pr_url ?? undefined;
      if (opts.autoDraftPr && verifyingTask.branch_name) {
        const prResult = await publishTaskDraftPr({
          projectCwd: project.cwd,
          task: {
            ...verifyingTask,
            gate_report: gateReport,
          },
          targetBranch: project.pr_target_branch || project.default_base_branch || 'main',
          ghExec,
          runner: gitRunner,
        });
        prUrl = prResult.prUrl;
        const prArtifact = this.db.createArtifact({
          session_id: sessionIdForRecords,
          task_id: task.id,
          kind: 'pr',
          path_or_ref: prUrl,
          summary: `Draft PR: ${task.title}`,
          meta: {
            alreadyExisted: prResult.alreadyExisted,
            branchName: prResult.branchName,
            targetBranch: prResult.targetBranch,
            closedIssues: prResult.closedIssues,
          },
        });
        this.sse.broadcast({ type: 'artifact', data: prArtifact });
      }

      const prReadyTask = this.db.updateTask(task.id, {
        status: 'pr_ready',
        candidate_sha: candidateSha,
        gate_report: gateReport,
        ...(prUrl ? { pr_url: prUrl } : {}),
      })!;
      this.sse.broadcast({ type: 'task', data: prReadyTask });

      return {
        outcome: 'pr_ready',
        task: prReadyTask,
        gateReport,
        prUrl,
      };
    }

    // 4. Gate failed -> Strike-1 targeted compact repair OR Strike-2 freeze
    const session = verifyingTask.session_id
      ? this.db.getSession(verifyingTask.session_id)
      : null;
    // A chat-owned task repairs in its own chat, over SSH as well.
    if (task.context?.items && this.deliver && session && !session.archived &&
        opts.allowRepair !== false && verifyingTask.retry_count < MAX_STRIKE_RETRIES) {
      const repairPrompt = buildCompactRepairPrompt(verifyingTask, gateReport.compactFailureJson ??
        JSON.stringify({ failedChecks: gateReport.checks.filter((c) => c.status === 'fail')
          .map((c) => ({ checkId: c.checkId, summary: c.summary })) })) +
        `\n工作树：${worktreePath}\n${REPAIR_REPORT_NOTE}`;
      const data = this.db.updateTask(task.id, {
        status: 'repairing', retry_count: verifyingTask.retry_count + 1,
        candidate_sha: candidateSha, gate_report: gateReport,
      })!;
      this.sse.broadcast({ type: 'task', data });
      await this.deliver(session, repairPrompt, { strike: 1, repair: true });
      return { outcome: 'repairing', task: data, gateReport, repairPrompt };
    }
    const repairRunner = host ? undefined :
      verifyingTask.runner_mode === 'api_sdk'
        ? this.registry.get('api_sdk')
        : opts.forceStrikeRepair
          ? this.registry.get(verifyingTask.runner_mode)
          : undefined;

    const canAttemptStrike1 =
      opts.allowRepair !== false &&
      verifyingTask.retry_count < MAX_STRIKE_RETRIES &&
      session !== null &&
      repairRunner !== undefined &&
      (verifyingTask.runner_mode === 'api_sdk' || Boolean(opts.forceStrikeRepair));

    if (canAttemptStrike1 && session && repairRunner) {
      const compactFailureJson =
        gateReport.compactFailureJson ??
        JSON.stringify({
          failedChecks: gateReport.checks
            .filter((c) => c.status === 'fail')
            .map((c) => ({ checkId: c.checkId, summary: c.summary })),
        });
      const repairPrompt = buildCompactRepairPrompt(verifyingTask, compactFailureJson);

      const repairingTask = this.db.updateTask(task.id, {
        status: 'repairing',
        retry_count: verifyingTask.retry_count + 1,
        candidate_sha: candidateSha,
        gate_report: gateReport,
      })!;
      this.sse.broadcast({ type: 'task', data: repairingTask });

      const repairEvent = this.db.appendEvent({
        session_id: session.id,
        kind: 'user',
        payload: { text: repairPrompt, strike: 1, repair: true },
      });
      this.sse.broadcast({ type: 'event', data: repairEvent });

      if (!this.isSessionActive(session.id)) {
        const callbacks = this.createRunnerCallbacks(session);
        await repairRunner.start(
          {
            sessionId: session.id,
            cwd: session.cwd,
            claudeSessionId: session.claude_session_id ?? undefined,
            budgetUsd: verifyingTask.budget_usd,
            maxTurns: verifyingTask.max_turns,
            allowedWriteRoot: verifyingTask.worktree_path ?? session.cwd,
            allowedBashPrefixes: project.config.allowedBashPrefixes,
          },
          callbacks,
        );
        this.markSessionActive(session.id);
      }

      await repairRunner.sendMessage(session.id, repairPrompt);

      return {
        outcome: 'repairing',
        task: repairingTask,
        gateReport,
        repairPrompt,
      };
    }

    // Strike-2 (or non-repairable session): Freeze worktree scene + propagate downstream block + needs_you
    const frozenTask = this.db.updateTask(task.id, {
      status: 'frozen',
      candidate_sha: candidateSha,
      gate_report: gateReport,
    })!;
    this.sse.broadcast({ type: 'task', data: frozenTask });

    const blockedTaskIds = this.propagateDependencyBlock(task.id, project.id);

    const needsYou = this.db.createNeedsYou({
      session_id: sessionIdForRecords,
      task_id: task.id,
      kind: 'blocked',
      title:
        frozenTask.retry_count >= MAX_STRIKE_RETRIES
          ? `二次验证仍未通过，已冻结现场：${task.title}`
          : `验证门禁未通过，已冻结现场：${task.title}`,
      payload: {
        reason:
          frozenTask.retry_count >= MAX_STRIKE_RETRIES
            ? 'strike_2_frozen'
            : 'gate_failed_frozen',
        retryCount: frozenTask.retry_count,
        worktreePath: frozenTask.worktree_path,
        branchName: frozenTask.branch_name,
        candidateSha: frozenTask.candidate_sha,
        compactFailureJson: gateReport.compactFailureJson,
        gateReport,
        blockedTaskIds,
      },
    });
    this.sse.broadcast({ type: 'needs_you', data: needsYou });

    return {
      outcome: 'frozen',
      task: frozenTask,
      gateReport,
      blockedTaskIds,
      needsYou,
    };
  }

  /**
   * Bounded Auto-Fix PR for Release Train:
   * - Syncs CI status & trusted-whitelist Reviewer comments (ignoring untrusted commenters)
   * - Enforces `train.fix_attempts < MAX_PR_FIX_ATTEMPTS (2)` & daily budget ceiling
   * - Escalates to `needs_you(kind='blocked')` immediately when capped or over budget
   */
  public async autoFixTrainPr(
    trainId: string,
    opts: AutoFixTrainPrOptions = {},
  ): Promise<AutoFixTrainPrResult> {
    const train = this.db.getTrain(trainId);
    if (!train) {
      throw new TaskAdmissionError(`Train not found: ${trainId}`, 'TRAIN_NOT_FOUND', 404);
    }

    const project = this.db.getProject(train.project_id);
    if (!project) {
      throw new TaskAdmissionError(
        `Project not found: ${train.project_id}`,
        'PROJECT_NOT_FOUND',
        404,
      );
    }

    if (project.remote_host_id) throw new TaskAdmissionError('远端班车请在工作台手动修复 PR', 'REMOTE_FIX', 409);
    const ghExec = opts.ghExec ?? this.ghExec;
    const gitRunner = opts.gitRunner ?? this.gitRunner;

    const signals = await syncPrSignals({
      projectCwd: project.cwd,
      headBranch: train.branch_name,
      trustedReviewers: project.config.trustedPrReviewers ?? [],
      ghExec,
      runner: gitRunner,
    });

    const syncedTrain =
      this.db.updateTrain(train.id, {
        ci_status: signals.ciStatus,
        ...(signals.prUrl ? { pr_url: signals.prUrl } : {}),
      }) ?? train;
    this.sse.broadcast({ type: 'train', data: syncedTrain });

    const hasActionable =
      signals.ciStatus === 'fail' ||
      signals.failedChecks.length > 0 ||
      signals.trustedComments.length > 0;

    if (!hasActionable) {
      return {
        triggered: false,
        reason: 'no_actionable_signals',
        train: syncedTrain,
        signals,
      };
    }

    if (syncedTrain.fix_attempts >= MAX_PR_FIX_ATTEMPTS) {
      const needsYou = this.db.createNeedsYou({
        session_id: `train:${syncedTrain.id}`,
        task_id: null,
        kind: 'blocked',
        title: `班车 PR 自动修复已达上限 (${syncedTrain.fix_attempts}/${MAX_PR_FIX_ATTEMPTS})：${syncedTrain.name}`,
        payload: {
          reason: 'pr_fix_attempts_exceeded',
          trainId: syncedTrain.id,
          branchName: syncedTrain.branch_name,
          prUrl: syncedTrain.pr_url,
          fixAttempts: syncedTrain.fix_attempts,
          failedChecks: signals.failedChecks,
          trustedComments: signals.trustedComments,
        },
      });
      this.sse.broadcast({ type: 'needs_you', data: needsYou });
      return {
        triggered: false,
        frozen: true,
        reason: 'pr_fix_attempts_exceeded',
        train: syncedTrain,
        signals,
        needsYou,
      };
    }

    const budgetState = this.getDailyBudgetState(project.id);
    if (budgetState.exceeded) {
      const needsYou = this.db.createNeedsYou({
        session_id: `train:${syncedTrain.id}`,
        task_id: null,
        kind: 'blocked',
        title: `班车 PR 自动修复因预算熔断暂停：${syncedTrain.name}`,
        payload: {
          reason: 'daily_budget_exceeded',
          trainId: syncedTrain.id,
          ...budgetState,
        },
      });
      this.sse.broadcast({ type: 'needs_you', data: needsYou });
      return {
        triggered: false,
        frozen: true,
        reason: 'daily_budget_exceeded',
        train: syncedTrain,
        signals,
        needsYou,
      };
    }

    const unattended = opts.unattended !== false;
    const runnerMode: RunnerMode = opts.runnerMode ?? (unattended ? 'api_sdk' : 'native');
    const runner = this.registry.requireRunner(runnerMode, { unattended });

    const nextAttempt = syncedTrain.fix_attempts + 1;
    const updatedTrain =
      this.db.updateTrain(syncedTrain.id, {
        fix_attempts: nextAttempt,
        status: 'verifying',
      }) ?? syncedTrain;
    this.sse.broadcast({ type: 'train', data: updatedTrain });

    let fixCwd = project.cwd;
    if (
      (await this.isGitRepository(project.cwd, gitRunner)) &&
      (await this.hasLocalBranch(project.cwd, updatedTrain.branch_name, gitRunner))
    ) {
      const wt = await createWorktree(
        project.cwd,
        `prfix-${updatedTrain.id}-${nextAttempt}`,
        updatedTrain.branch_name,
        { runner: gitRunner },
      );
      fixCwd = wt.worktreePath;
    }

    const prompt = buildAutoFixPrPrompt(updatedTrain, signals);
    const session = this.db.createSession({
      project_id: project.id,
      task_id: null,
      runner_mode: runnerMode,
      title: deriveSessionTitle(`修复班车 PR: ${updatedTrain.name} (#${nextAttempt})`),
      cwd: fixCwd,
      status: 'running',
      cache_ttl_sec: runnerMode === 'native' ? CACHE_TTL_1H_SEC : CACHE_TTL_5M_SEC,
    });

    const userEvent = this.db.appendEvent({
      session_id: session.id,
      kind: 'user',
      payload: { text: prompt, prAutoFixAttempt: nextAttempt, trainId: updatedTrain.id },
    });
    this.sse.broadcast({ type: 'event', data: userEvent });

    const callbacks = this.createRunnerCallbacks(session);
    const { claudeSessionId } = await runner.start(
      {
        sessionId: session.id,
        cwd: fixCwd,
        prompt,
        allowedWriteRoot: fixCwd,
        allowedBashPrefixes: project.config.allowedBashPrefixes,
      },
      callbacks,
    );
    this.markSessionActive(session.id);

    const updatedSession =
      this.db.updateSession(session.id, { claude_session_id: claudeSessionId }) ?? session;
    this.sse.broadcast({ type: 'session', data: updatedSession });

    return {
      triggered: true,
      train: updatedTrain,
      signals,
      session: updatedSession,
    };
  }

  private async waitForSessionTurnIdle(
    runner: RunnerAdapter,
    sessionId: string,
    timeoutMs = 120_000,
  ): Promise<void> {
    const maybeWithWait = runner as RunnerAdapter & {
      waitForTurn?: (sid: string) => Promise<void>;
    };
    if (typeof maybeWithWait.waitForTurn === 'function') {
      await maybeWithWait.waitForTurn(sessionId);
      return;
    }

    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const s = this.db.getSession(sessionId);
      if (!s || s.status === 'idle' || s.status === 'done' || s.status === 'error' || s.status === 'interrupted') {
        return;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
  }

  /**
   * Unattended sequential execution loop used by CronScheduler:
   * runs up to `maxTasksRun` ready `api_sdk` tasks, verifying each one and performing
   * Strike-1 repair -> Strike-2 freeze automatically without human intervention.
   */
  public async runUnattendedBatch(
    projectId: string,
    opts: UnattendedBatchOptions,
  ): Promise<UnattendedBatchResult> {
    if (this.db.getProject(projectId)?.remote_host_id) throw new TaskAdmissionError('SSH 项目需要手动启动', 'REMOTE_UNATTENDED', 409);
    // Red Line 1 hard compliance check
    const runner = this.registry.requireRunner('api_sdk', { unattended: true });
    const project = this.db.getProject(projectId);
    if (!project) {
      throw new TaskAdmissionError(`Project not found: ${projectId}`, 'PROJECT_NOT_FOUND', 404);
    }

    const maxTasks = Math.max(1, Math.floor(opts.maxTasksRun));
    const startedTaskIds: string[] = [];
    const outcomes: Array<{ taskId: string; outcome: VerifyAndAdvanceResult['outcome'] }> = [];
    let stoppedReason: string | undefined;

    for (let i = 0; i < maxTasks; i += 1) {
      const budgetState = this.getDailyBudgetState(project.id);
      if (budgetState.exceeded) {
        stoppedReason = 'daily_budget_exceeded';
        break;
      }

      if (this.getActiveWriterTask(project.id)) {
        stoppedReason = 'single_writer_busy';
        break;
      }

      const nextTask = this.getEligibleReadyTasks(project.id, {
        unattended: true,
        limit: 1,
      })[0];
      if (!nextTask) {
        stoppedReason = i === 0 ? 'no_ready_tasks' : 'queue_drained';
        break;
      }

      const started = await this.startTask(nextTask.id, { unattended: true });
      startedTaskIds.push(nextTask.id);

      await this.waitForSessionTurnIdle(runner, started.session.id, opts.turnTimeoutMs);

      let result = await this.verifyAndAdvanceTask(nextTask.id, {
        autoDraftPr: opts.autoDraftPr,
      });

      if (result.outcome === 'repairing') {
        await this.waitForSessionTurnIdle(runner, started.session.id, opts.turnTimeoutMs);
        result = await this.verifyAndAdvanceTask(nextTask.id, {
          autoDraftPr: opts.autoDraftPr,
        });
      }

      outcomes.push({ taskId: nextTask.id, outcome: result.outcome });
    }

    // In train workflow with autoDraftPr enabled, publish consolidated Draft PR when carriages boarded
    let trainPrUrl: string | undefined;
    if (opts.autoDraftPr && (project.workflow_template === 'train' || this.db.listTasks({projectId}).some(t => t.context?.template === 'train' && t.status === 'boarded'))) {
      const openTrain = this.db.listTrains(project.id).find((t) => t.status === 'open');
      if (openTrain) {
        const boardedTasks = this.db
          .listTasks({ projectId: project.id, trainId: openTrain.id })
          .filter((t) => t.status === 'boarded');
        if (boardedTasks.length > 0 && !openTrain.pr_url && (this.ghExec || (await this.isGitRepository(project.cwd)))) {
          try {
            const prOut = await publishTrainPr({
              projectCwd: project.cwd,
              train: openTrain,
              boardedTasks,
              ghExec: this.ghExec,
              runner: this.gitRunner,
            });
            trainPrUrl = prOut.prUrl;
            const updatedTrain = this.db.updateTrain(openTrain.id, {
              status: 'pr_open',
              pr_url: prOut.prUrl,
            });
            if (updatedTrain) this.sse.broadcast({ type: 'train', data: updatedTrain });
          } catch {
            // Do not crash unattended batch if no remote origin/gh auth is configured
          }
        }
      }
    }

    return {
      startedTaskIds,
      outcomes,
      stoppedReason,
      trainPrUrl,
    };
  }
}
