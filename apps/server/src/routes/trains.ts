import { projectRunner, baseFor } from '../git/remote.js';
import type { CommandRunner } from '../git/exec.js';
import fs from 'node:fs';
import type { FastifyInstance, FastifyReply } from 'fastify';
import type {
  BoardTrainResult,
  CreateTrainRequest,
  PublishTrainPrResult,
  RunnerMode,
  SyncTrainPrResult,
  TrainsListResponse,
} from '@relay/shared';
import { createTrainBranch, execGit, syncPrSignals } from '../git/index.js';
import { recordTrainPullRequest, syncPullRequest } from '../scheduler/blocks/publish.js';
import { refreshPullRequest } from '../scheduler/finish.js';
import { RunnerComplianceError } from '../runners/registry.js';
import { TaskAdmissionError } from '../scheduler/index.js';
import { ManualError, cancelTrain, ejectLane, resumeManual, revertTrain, trainManual } from '../scheduler/train-manual.js';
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

      if (!ctx.engine.takesLanes(train)) {
        reply.code(409).send({ error: '这趟班车已经出发，请换一趟' });
        return;
      }
      const { engine } = ctx;
      engine.setTask(task.id, { train_id: train.id });
      const lane = engine.adopt(ctx.db.getTask(task.id)!, 'develop');
      if (!engine.boards(lane)) {
        reply.code(409).send({ error: '这条 lane 的流水线不上车' });
        return;
      }
      try {
        const result = await ctx.orchestrator.verifyAndAdvanceTask(task.id, { allowRepair: false });
        const ok = result.outcome === 'boarded';
        return {
          ok, ejected: !ok, train: ctx.db.getTrain(train.id) ?? train, task: result.task, gateReport: result.gateReport ?? undefined,
          ...(ok ? {} : { reason: String(result.needsYou?.payload.detail ?? '') }),
        };
      } catch (err) {
        reply.code(err instanceof TaskAdmissionError ? err.statusCode : 400).send({ error: err instanceof Error ? err.message : '上车失败' });
        return;
      }
    },
  );

  // ---- Changing what a train carries ----

  // The engine is there by now; what a restart cut short is finished first of all.
  app.addHook('onReady', async () => resumeManual(ctx.engine));
  const refused = (reply: FastifyReply, err: unknown) =>
    reply.code(409).send({ error: err instanceof Error ? err.message : String(err), ...(err instanceof ManualError && err.files.length ? { files: err.files } : {}) });

  /** What would be affected, and why it cannot be done. */
  app.get<{ Params: { id: string } }>('/api/trains/:id/manual', async (req, reply) => {
    const train = ctx.db.getTrain(req.params.id);
    if (!train) return reply.code(404).send({ error: '班车不存在' });
    try { return await trainManual(ctx.engine, train); } catch (err) { return refused(reply, err); }
  });

  /** Makes a lane that takes a merged train, or one lane of it, back. */
  app.post<{ Params: { id: string }; Body?: { task_id?: string } }>('/api/trains/:id/revert', async (req, reply) => {
    if (!ctx.db.getTrain(req.params.id)) return reply.code(404).send({ error: '班车不存在' });
    try { return await revertTrain(ctx.engine, req.params.id, req.body?.task_id); } catch (err) { return refused(reply, err); }
  });

  app.post<{ Params: { id: string; taskId: string } }>('/api/trains/:id/eject/:taskId', async (req, reply) => {
    if (!ctx.db.getTrain(req.params.id) || !ctx.db.getTask(req.params.taskId)) return reply.code(404).send({ error: '班车或 lane 不存在' });
    try { return await ejectLane(ctx.engine, req.params.id, req.params.taskId); } catch (err) { return refused(reply, err); }
  });

  app.post<{ Params: { id: string } }>('/api/trains/:id/cancel', async (req, reply) => {
    if (!ctx.db.getTrain(req.params.id)) return reply.code(404).send({ error: '班车不存在' });
    try { return await cancelTrain(ctx.engine, req.params.id); } catch (err) { return refused(reply, err); }
  });

  app.post<{ Params: { id: string } }>(
    '/api/trains/:id/publish-pr',
    async (req, reply): Promise<PublishTrainPrResult | undefined> => {
      const train = ctx.db.getTrain(req.params.id);
      if (!train) {
        reply.code(404).send({ error: 'Train not found' });
        return;
      }
      const { engine } = ctx;
      const lanes = engine.aboard(train);
      try {
        const project = engine.project(train.project_id);
        const known = engine.trainPullRequest(train)?.remote_number;
        const pr = await recordTrainPullRequest(engine, project, train);
        const remote = await syncPullRequest(engine, project, pr, { draft: true });
        const error = ctx.db.flow.getPullRequest(pr.id)?.sync_error;
        if (!remote && error) {
          reply.code(400).send({ error });
          return;
        }
        // Without GitHub the record stays here and the train leaves with "depart".
        const updated = remote && train.status === 'open' ? engine.setTrain(train.id, { status: 'pr_open' }) : ctx.db.getTrain(train.id)!;
        return {
          train: updated, prUrl: remote?.url ?? '', alreadyExisted: Boolean(known), boardedTaskIds: lanes.map((x) => x.id),
          closedIssues: [...pr.body.matchAll(/^Closes #(\d+)$/gm)].map((m) => Number(m[1])),
        };
      } catch (err) {
        reply.code(400).send({ error: err instanceof Error ? err.message : 'Failed to publish Release Train PR' });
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
        const pr = ctx.engine.trainPullRequest(train);
        if (pr) await refreshPullRequest(ctx.engine, project, pr);

        return {
          train: ctx.db.getTrain(train.id) ?? updatedTrain,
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
