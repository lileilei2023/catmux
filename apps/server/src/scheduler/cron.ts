// ============================================================================
// Lane 3B: Cron Scheduler (croner) with Red Line 1 Compliance Lock,
// Dry-Run Preview, Missed-Window Reconciliation, and Graceful Shutdown.
// ============================================================================

import { Cron } from 'croner';
import type { Schedule, ScheduleDryRunResult } from '@relay/shared';
import type { RelayDatabase } from '../db/database.js';
import type { RunnerRegistry } from '../runners/registry.js';
import {
  TaskAdmissionError,
  type TaskOrchestrator,
  type UnattendedBatchResult,
} from './queue.js';

export interface CronSchedulerOptions {
  db: RelayDatabase;
  registry: RunnerRegistry;
  orchestrator: TaskOrchestrator;
  nowFn?: () => number;
}

export interface TriggerScheduleResult extends UnattendedBatchResult {
  schedule: Schedule;
  triggeredAt: number;
}

export interface ReconcileMissedResult {
  skippedScheduleIds: string[];
  triggeredScheduleIds: string[];
}

interface ActiveCronEntry {
  job: Cron;
  cronExpr: string;
  timezone: string;
}

export class InvalidCronExpressionError extends Error {
  public readonly statusCode = 400;
  public readonly code = 'INVALID_CRON_EXPRESSION';

  constructor(message: string) {
    super(message);
    this.name = 'InvalidCronExpressionError';
  }
}

export function validateCronExpression(cronExpr: string, timezone?: string): void {
  const res = Cron.validate(cronExpr, timezone ? { timezone } : undefined);
  if (!res.valid) {
    throw new InvalidCronExpressionError(
      `Invalid cron expression "${cronExpr}": ${res.message ?? 'syntax error'}`,
    );
  }
}

export function computeNextRunMs(
  cronExpr: string,
  timezone?: string,
  fromMs?: number,
): number | null {
  validateCronExpression(cronExpr, timezone);
  const probe = new Cron(cronExpr, {
    timezone: timezone || 'Asia/Shanghai',
    paused: true,
    unref: true,
  });
  try {
    const next = probe.nextRun(fromMs !== undefined ? new Date(fromMs) : undefined);
    return next ? next.getTime() : null;
  } finally {
    probe.stop();
  }
}

export function computePreviousRunMs(
  cronExpr: string,
  timezone?: string,
  beforeMs?: number,
): number | null {
  validateCronExpression(cronExpr, timezone);
  const probe = new Cron(cronExpr, {
    timezone: timezone || 'Asia/Shanghai',
    paused: true,
    unref: true,
  });
  try {
    const prev = probe.previousRuns(
      1,
      beforeMs !== undefined ? new Date(beforeMs) : undefined,
    )[0];
    return prev ? prev.getTime() : null;
  } finally {
    probe.stop();
  }
}

export class CronScheduler {
  private readonly db: RelayDatabase;
  private readonly registry: RunnerRegistry;
  private readonly orchestrator: TaskOrchestrator;
  private readonly nowFn: () => number;
  private readonly activeJobs = new Map<string, ActiveCronEntry>();
  private readonly runningSchedules = new Set<string>();

  constructor(options: CronSchedulerOptions) {
    this.db = options.db;
    this.registry = options.registry;
    this.orchestrator = options.orchestrator;
    this.nowFn = options.nowFn ?? Date.now;
  }

  public getActiveScheduleIds(): string[] {
    return Array.from(this.activeJobs.keys());
  }

  /**
   * Synchronize in-memory `croner` timers against enabled DB schedules.
   * Strictly enforces Red Line 1: if API SDK credentials are absent, all timers are stopped.
   */
  public syncSchedules(): void {
    if (!this.registry.hasApiSdkCredentials()) {
      this.stopAll();
      return;
    }

    const schedules = this.db.listSchedules();
    const enabledById = new Map<string, Schedule>();
    for (const s of schedules) {
      if (s.enabled) enabledById.set(s.id, s);
    }

    // Remove jobs that were deleted, disabled, or modified
    for (const [id, entry] of Array.from(this.activeJobs.entries())) {
      const target = enabledById.get(id);
      if (
        !target ||
        target.cron_expr !== entry.cronExpr ||
        target.timezone !== entry.timezone
      ) {
        entry.job.stop();
        this.activeJobs.delete(id);
      }
    }

    // Start new jobs for enabled schedules
    for (const schedule of enabledById.values()) {
      if (this.activeJobs.has(schedule.id)) continue;

      const validation = Cron.validate(schedule.cron_expr, {
        timezone: schedule.timezone,
      });
      if (!validation.valid) {
        continue;
      }

      const job = new Cron(
        schedule.cron_expr,
        {
          timezone: schedule.timezone,
          unref: true,
          protect: true,
          catch: () => {
            // Prevent unhandled background timer exceptions
          },
        },
        () => {
          void this.triggerScheduleNow(schedule.id).catch(() => {});
        },
      );

      this.activeJobs.set(schedule.id, {
        job,
        cronExpr: schedule.cron_expr,
        timezone: schedule.timezone,
      });

      const nextRun = job.nextRun();
      this.db.updateSchedule(schedule.id, {
        next_run_at: nextRun ? nextRun.getTime() : null,
      });
    }
  }

  /**
   * Reconcile schedules whose trigger window elapsed while the daemon was asleep/stopped.
   * Respects `missed_policy`: `'skip'` advances to next window; `'run_once'` runs at most once.
   */
  public async reconcileMissedWindows(): Promise<ReconcileMissedResult> {
    const skippedScheduleIds: string[] = [];
    const triggeredScheduleIds: string[] = [];

    if (!this.registry.hasApiSdkCredentials()) {
      return { skippedScheduleIds, triggeredScheduleIds };
    }

    const nowMs = this.nowFn();
    const schedules = this.db.listSchedules().filter((s) => s.enabled);

    for (const schedule of schedules) {
      let missed = false;
      if (schedule.next_run_at !== null && schedule.next_run_at <= nowMs) {
        missed = true;
      } else {
        try {
          const prevRun = computePreviousRunMs(
            schedule.cron_expr,
            schedule.timezone,
            nowMs,
          );
          const baseline = schedule.last_run_at ?? schedule.created_at;
          if (prevRun !== null && prevRun > baseline && prevRun <= nowMs) {
            missed = true;
          }
        } catch {
          missed = false;
        }
      }

      if (!missed) continue;

      if (schedule.missed_policy === 'skip') {
        skippedScheduleIds.push(schedule.id);
        try {
          const nextRunAt = computeNextRunMs(
            schedule.cron_expr,
            schedule.timezone,
            nowMs,
          );
          this.db.updateSchedule(schedule.id, { next_run_at: nextRunAt });
        } catch {
          // ignore invalid cron
        }
      } else {
        triggeredScheduleIds.push(schedule.id);
        try {
          await this.triggerScheduleNow(schedule.id);
        } catch {
          // Do not crash startup reconciliation if runner unavailable or budget exceeded
        }
      }
    }

    return { skippedScheduleIds, triggeredScheduleIds };
  }

  /**
   * Zero-side-effect preview of which ready tasks would be dispatched by this schedule window
   * along with daily budget and compliance status.
   */
  public dryRunSchedule(scheduleId: string): ScheduleDryRunResult {
    const schedule = this.db.getSchedule(scheduleId);
    if (!schedule) {
      throw new TaskAdmissionError(
        `Schedule not found: ${scheduleId}`,
        'SCHEDULE_NOT_FOUND',
        404,
      );
    }

    const project = this.db.getProject(schedule.project_id);
    if (!project) {
      throw new TaskAdmissionError(
        `Project not found: ${schedule.project_id}`,
        'PROJECT_NOT_FOUND',
        404,
      );
    }

    const checkedAt = this.nowFn();
    const budgetState = this.orchestrator.getDailyBudgetState(project.id);

    // Red Line 1 compliance check
    if (!this.registry.hasApiSdkCredentials()) {
      return {
        scheduleId: schedule.id,
        wouldRunTaskIds: [],
        blockedReason:
          'COMPLIANCE_API_KEY_REQUIRED: 定时无人值守仅允许绑定官方 ANTHROPIC_API_KEY / Bedrock / Vertex 凭据',
        dailySpentUsd: budgetState.spentUsd,
        dailyBudgetUsd: budgetState.budgetUsd,
        checkedAt,
      };
    }

    if (!this.registry.get('api_sdk')) {
      return {
        scheduleId: schedule.id,
        wouldRunTaskIds: [],
        blockedReason: 'RUNNER_UNAVAILABLE: api_sdk 执行器当前未注册或不可用',
        dailySpentUsd: budgetState.spentUsd,
        dailyBudgetUsd: budgetState.budgetUsd,
        checkedAt,
      };
    }

    if (budgetState.exceeded) {
      return {
        scheduleId: schedule.id,
        wouldRunTaskIds: [],
        blockedReason: `DAILY_BUDGET_EXCEEDED: 当日消耗 $${budgetState.spentUsd.toFixed(4)} 已达到上限 $${budgetState.budgetUsd}`,
        dailySpentUsd: budgetState.spentUsd,
        dailyBudgetUsd: budgetState.budgetUsd,
        checkedAt,
      };
    }

    const activeWriter = this.orchestrator.getActiveWriterTask(project.id);
    if (activeWriter) {
      return {
        scheduleId: schedule.id,
        wouldRunTaskIds: [],
        blockedReason: `SINGLE_WRITER_BUSY: 项目存在活跃写任务 ${activeWriter.id} (${activeWriter.status})`,
        dailySpentUsd: budgetState.spentUsd,
        dailyBudgetUsd: budgetState.budgetUsd,
        checkedAt,
      };
    }

    const eligible = this.orchestrator.getEligibleReadyTasks(project.id, {
      unattended: true,
      limit: Math.max(1, schedule.max_tasks_run),
    });

    if (eligible.length === 0) {
      return {
        scheduleId: schedule.id,
        wouldRunTaskIds: [],
        blockedReason: 'NO_READY_TASKS: 当前无满足依赖与 api_sdk 合规条件的就绪任务',
        dailySpentUsd: budgetState.spentUsd,
        dailyBudgetUsd: budgetState.budgetUsd,
        checkedAt,
      };
    }

    return {
      scheduleId: schedule.id,
      wouldRunTaskIds: eligible.map((t) => t.id),
      dailySpentUsd: budgetState.spentUsd,
      dailyBudgetUsd: budgetState.budgetUsd,
      checkedAt,
    };
  }

  /**
   * Execute a schedule window immediately (up to `schedule.max_tasks_run` ready tasks).
   * Enforces Red Line 1 compliance lock before touching any task.
   */
  public async triggerScheduleNow(scheduleId: string): Promise<TriggerScheduleResult> {
    this.registry.assertUnattendedScheduleAllowed();

    const schedule = this.db.getSchedule(scheduleId);
    if (!schedule) {
      throw new TaskAdmissionError(
        `Schedule not found: ${scheduleId}`,
        'SCHEDULE_NOT_FOUND',
        404,
      );
    }

    if (this.runningSchedules.has(schedule.id)) {
      throw new TaskAdmissionError(
        `Schedule "${schedule.name}" is already executing`,
        'SCHEDULE_ALREADY_RUNNING',
        409,
      );
    }

    this.runningSchedules.add(schedule.id);
    const triggeredAt = this.nowFn();
    try {
      const batch = await this.orchestrator.runUnattendedBatch(schedule.project_id, {
        maxTasksRun: schedule.max_tasks_run,
        autoDraftPr: schedule.auto_draft_pr,
      });

      let nextRunAt: number | null = schedule.next_run_at;
      try {
        nextRunAt = computeNextRunMs(schedule.cron_expr, schedule.timezone, triggeredAt);
      } catch {
        nextRunAt = null;
      }

      const updated =
        this.db.updateSchedule(schedule.id, {
          last_run_at: triggeredAt,
          next_run_at: nextRunAt,
        }) ?? schedule;

      return {
        schedule: updated,
        triggeredAt,
        ...batch,
      };
    } finally {
      this.runningSchedules.delete(schedule.id);
    }
  }

  /**
   * Gracefully stop all active cron timers so the daemon/test runner exits cleanly.
   */
  public stopAll(): void {
    for (const entry of this.activeJobs.values()) {
      entry.job.stop();
    }
    this.activeJobs.clear();
  }
}
