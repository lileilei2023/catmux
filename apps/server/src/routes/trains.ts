import { projectRunner, remoteGate, baseFor } from '../git/remote.js';
import type { CommandRunner } from '../git/exec.js';
import fs from 'node:fs';
import type { FastifyInstance } from 'fastify';
import type {
  BoardTrainResult,
  CreateTrainRequest,
  PublishTrainPrResult,
  RunnerMode,
  SyncTrainPrResult,
  TrainsListResponse,
} from '@relay/shared';
import { runVerificationGate } from '../gate/index.js';
import {
  boardTrainCarriage,
  commitCandidate,
  createTrainBranch,
  execGit,
  publishTrainPr,
  syncPrSignals,
} from '../git/index.js';
import { RunnerComplianceError } from '../runners/registry.js';
import { TaskAdmissionError } from '../scheduler/index.js';
import type { RouteContext } from './context.js';

function formatTrainDate(ts: number): string {
  const d = new Date(ts);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

async function isGitDirectory(cwd: string, runner?: CommandRunner): Promise<boolean> {
  if (!runner?.remote && !fs.existsSync(cwd)) return false;
  const res = await execGit(cwd, ['rev-parse', '--is-inside-work-tree'], {
    runner,
  });
  return res.exitCode === 0 && res.stdout.trim() === 'true';
}

export function registerTrainRoutes(app: FastifyInstance, ctx: RouteContext): void {
  app.get<{ Querystring: { projectId?: string } }>(
    '/api/trains',
    async (req): Promise<TrainsListResponse> => {
      return { items: ctx.db.listTrains(req.query.projectId) };
    },
  );

  app.post<{ Body: CreateTrainRequest }>('/api/trains', async (req, reply) => {
    const body = req.body;
    if (!body || !body.project_id) {
      return reply.code(400).send({ error: 'project_id is required' });
    }
    const project = ctx.db.getProject(body.project_id);
    if (!project) {
      return reply.code(404).send({ error: `Project not found: ${body.project_id}` });
    }

    const dateStr = formatTrainDate(Date.now());
    const runner = projectRunner(project, ctx);
    let baseBranch = body.base_branch?.trim() || project.default_base_branch || 'main';
    let branchName: string;
    let seqNum: number;

    const isGit = await isGitDirectory(project.cwd, runner);
    if (!isGit && runner?.remote) return reply.code(400).send({error:'无法访问 SSH Git 仓库'});
    if (isGit) {
      if (!body.base_branch) baseBranch = await baseFor(project.cwd, baseBranch, runner);
      try {
        const created = await createTrainBranch(project.cwd, baseBranch, dateStr, {
          runner, reserved: ctx.db.listTrains(project.id).map(t => t.branch_name),
        });
        branchName = created.branchName;
        seqNum = created.seq;
      } catch (err) {
        return reply.code(400).send({
          error: err instanceof Error ? err.message : 'Failed to create git train branch',
        });
      }
    } else {
      const existing = ctx.db.listTrains(project.id);
      seqNum = existing.length + 1;
      branchName = `train/${dateStr}-${String(seqNum).padStart(2, '0')}`;
    }

    const name = body.name?.trim() || `${dateStr} 班车 #${seqNum}`;

    const train = ctx.db.createTrain({
      project_id: project.id,
      name,
      base_branch: baseBranch,
      branch_name: branchName,
      status: 'open',
    });
    ctx.sse.broadcast({ type: 'train', data: train });
    return reply.code(201).send(train);
  });

  app.post<{ Params: { id: string; taskId: string } }>(
    '/api/trains/:id/board/:taskId',
    async (req, reply): Promise<BoardTrainResult | undefined> => {
      const train = ctx.db.getTrain(req.params.id);
      if (!train) {
        reply.code(404).send({ error: 'Train not found' });
        return;
      }
      const task = ctx.db.getTask(req.params.taskId);
      if (!task) {
        reply.code(404).send({ error: 'Task not found' });
        return;
      }
      if (task.project_id !== train.project_id) {
        reply.code(400).send({ error: 'Task does not belong to the same project as train' });
        return;
      }
      const project = ctx.db.getProject(train.project_id);
      if (!project) {
        reply.code(404).send({ error: 'Project not found' });
        return;
      }
      if (!task.worktree_path || !task.branch_name) {
        reply.code(400).send({
          error: `Task "${task.id}" has no active worktree_path / branch_name to board`,
        });
        return;
      }

      const runner = projectRunner(project, ctx);
      // Commit uncommitted candidate edits if present before trial rebase
      let candidateSha = task.candidate_sha;
      if (await isGitDirectory(task.worktree_path, runner)) {
        const commitRes = await commitCandidate(
          task.worktree_path,
          `relay(${task.id}): ${task.title}`,
          { runner },
        );
        candidateSha = commitRes.sha;
      }

      const gateFn: typeof runVerificationGate = runner?.remote ? input => remoteGate(runner, input) : ctx.runGateFn ?? runVerificationGate;
      const boardRes = await boardTrainCarriage({
        projectCwd: project.cwd,
        trainBranch: train.branch_name,
        taskWorktreePath: task.worktree_path,
        taskBranch: task.branch_name,
        runGateFn: (wtPath, baseSha) =>
          gateFn({
            worktreePath: wtPath,
            baseSha,
            config: project.config,
          }),
        runner,
      });

      if (boardRes.ok) {
        const updatedTask = ctx.db.updateTask(task.id, {
          train_id: train.id,
          status: 'boarded',
          candidate_sha: boardRes.newTrainSha ?? candidateSha,
          gate_report: boardRes.gateReport ?? task.gate_report,
          worktree_path: null,
        })!;
        ctx.sse.broadcast({ type: 'task', data: updatedTask });
        const freshTrain = ctx.db.getTrain(train.id) ?? train;
        ctx.sse.broadcast({ type: 'train', data: freshTrain });

        return {
          ok: true,
          ejected: false,
          train: freshTrain,
          task: updatedTask,
          gateReport: boardRes.gateReport,
        };
      }

      // Ejected: freeze intact & block downstream dependencies
      const frozenTask = ctx.db.updateTask(task.id, {
        train_id: train.id,
        status: 'frozen',
        candidate_sha: candidateSha,
        gate_report: boardRes.gateReport ?? task.gate_report,
      })!;
      ctx.sse.broadcast({ type: 'task', data: frozenTask });

      const blockedTaskIds = ctx.orchestrator.propagateDependencyBlock(task.id, project.id);
      const needsYou = ctx.db.createNeedsYou({
        session_id: task.session_id ?? `task:${task.id}`,
        task_id: task.id,
        kind: 'blocked',
        title: `班车试合甩挂冻结：${task.title}`,
        payload: {
          reason: boardRes.reason ?? 'train_ejected',
          detail: boardRes.detail,
          trainId: train.id,
          trainBranch: train.branch_name,
          worktreePath: frozenTask.worktree_path,
          branchName: frozenTask.branch_name,
          candidateSha: frozenTask.candidate_sha,
          gateReport: boardRes.gateReport,
          blockedTaskIds,
        },
      });
      ctx.sse.broadcast({ type: 'needs_you', data: needsYou });

      return {
        ok: false,
        ejected: true,
        train: ctx.db.getTrain(train.id) ?? train,
        task: frozenTask,
        gateReport: boardRes.gateReport,
        reason: boardRes.detail || boardRes.reason,
      };
    },
  );

  app.post<{ Params: { id: string }; Body?: { skipPush?: boolean } }>(
    '/api/trains/:id/publish-pr',
    async (req, reply): Promise<PublishTrainPrResult | undefined> => {
      const train = ctx.db.getTrain(req.params.id);
      if (!train) {
        reply.code(404).send({ error: 'Train not found' });
        return;
      }
      const project = ctx.db.getProject(train.project_id);
      if (!project) {
        reply.code(404).send({ error: 'Project not found' });
        return;
      }

      const boardedTasks = ctx.db
        .listTasks({ projectId: project.id, trainId: train.id })
        .filter((t) => t.status === 'boarded');

      try {
        const prOut = await publishTrainPr({
          projectCwd: project.cwd,
          train,
          boardedTasks,
          ghExec: ctx.ghExec,
          runner: projectRunner(project, ctx),
          skipPush: req.body?.skipPush,
        });

        const updatedTrain =
          ctx.db.updateTrain(train.id, {
            status: 'pr_open',
            pr_url: prOut.prUrl,
          }) ?? train;
        ctx.sse.broadcast({ type: 'train', data: updatedTrain });

        return {
          train: updatedTrain,
          prUrl: prOut.prUrl,
          alreadyExisted: prOut.alreadyExisted,
          boardedTaskIds: prOut.boardedTaskIds,
          closedIssues: prOut.closedIssues,
        };
      } catch (err) {
        reply.code(400).send({
          error: err instanceof Error ? err.message : 'Failed to publish Release Train PR',
        });
        return;
      }
    },
  );

  app.post<{ Params: { id: string } }>(
    '/api/trains/:id/sync-pr',
    async (req, reply): Promise<SyncTrainPrResult | undefined> => {
      const train = ctx.db.getTrain(req.params.id);
      if (!train) {
        reply.code(404).send({ error: 'Train not found' });
        return;
      }
      const project = ctx.db.getProject(train.project_id);
      if (!project) {
        reply.code(404).send({ error: 'Project not found' });
        return;
      }

      try {
        const signals = await syncPrSignals({
          projectCwd: project.cwd,
          headBranch: train.branch_name,
          trustedReviewers: project.config.trustedPrReviewers ?? [],
          ghExec: ctx.ghExec,
          runner: projectRunner(project, ctx),
        });

        const updatedTrain =
          ctx.db.updateTrain(train.id, {
            ci_status: signals.ciStatus,
            ...(signals.prUrl ? { pr_url: signals.prUrl } : {}),
          }) ?? train;
        ctx.sse.broadcast({ type: 'train', data: updatedTrain });

        return {
          train: updatedTrain,
          ciStatus: signals.ciStatus,
          trustedComments: signals.trustedComments,
          ignoredUntrustedCount: signals.ignoredUntrustedCount,
        };
      } catch (err) {
        reply.code(502).send({
          error: err instanceof Error ? err.message : 'Failed to sync PR signals',
        });
        return;
      }
    },
  );

  app.post<{
    Params: { id: string };
    Body?: { unattended?: boolean; runnerMode?: RunnerMode };
  }>('/api/trains/:id/fix-pr', async (req, reply) => {
    try {
      const result = await ctx.orchestrator.autoFixTrainPr(req.params.id, {
        unattended: req.body?.unattended,
        runnerMode: req.body?.runnerMode,
      });
      return reply.code(200).send(result);
    } catch (err) {
      if (err instanceof RunnerComplianceError) {
        return reply.code(err.statusCode).send({ error: err.message, code: err.code });
      }
      if (err instanceof TaskAdmissionError) {
        return reply.code(err.statusCode).send({
          error: err.message,
          code: err.code,
          ...(err.details ? { details: err.details } : {}),
        });
      }
      return reply.code(502).send({
        error: err instanceof Error ? err.message : 'Failed to auto-fix Release Train PR',
      });
    }
  });
}
