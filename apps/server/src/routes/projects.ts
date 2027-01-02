import type { FastifyInstance } from 'fastify';
import {
  type CreateProjectRequest,
  type ProjectsListResponse,
  type UpdateProjectRequest, validateDefinition } from '@relay/shared';
import { removeProjectClaudeHooks } from '../runners/native/index.js';
import { removeRemoteClaudeHooks } from '../runners/remote/index.js';
import { autoBlocked } from '../scheduler/rules.js';
import type { RouteContext } from './context.js';

export function registerProjectRoutes(app: FastifyInstance, ctx: RouteContext): void {
  app.get('/api/projects', async (): Promise<ProjectsListResponse> => {
    return { items: ctx.db.listProjects() };
  });

  app.post<{ Body: CreateProjectRequest }>('/api/projects', async (req, reply) => {
    const body = req.body;
    if (!body || typeof body.name !== 'string' || body.name.trim().length === 0) {
      return reply.code(400).send({ error: 'Project name is required' });
    }
    if (typeof body.cwd !== 'string' || body.cwd.trim().length === 0) {
      return reply.code(400).send({ error: 'Project cwd is required' });
    }

    const normalizedCwd = body.cwd.trim();
    const targetRemoteHostId = body.remote_host_id ?? null;

    const existingSameHost = ctx.db.getProjectByHostAndCwd(targetRemoteHostId, normalizedCwd);
    if (existingSameHost) {
      return reply.code(409).send({
        error: `Project with cwd already exists: ${body.cwd}`,
        existingId: existingSameHost.id,
      });
    }

    try {
      const project = ctx.db.createProject({
        ...body,
        name: body.name.trim(),
        cwd: normalizedCwd,
      });
      return reply.code(201).send(project);
    } catch (err) {
      const existingByCwd = ctx.db.getProjectByCwd(normalizedCwd);
      if (existingByCwd) {
        return reply.code(409).send({
          error: `Project with cwd already exists: ${body.cwd}`,
          existingId: existingByCwd.id,
        });
      }
      throw err;
    }
  });

  app.patch<{ Params: { id: string }; Body: UpdateProjectRequest }>(
    '/api/projects/:id',
    async (req, reply) => {
      const body = req.body ?? {};
      if (body.pipeline_id) {
        const chosen = ctx.db.flow.getPipeline(body.pipeline_id);
        if (!chosen || (chosen.project_id && chosen.project_id !== req.params.id)) return reply.code(400).send({ error: '这条流水线不存在或属于别的项目' });
        // A template may leave a request open; a project cannot run that.
        const problems = chosen.plan.length ? validateDefinition(chosen) : [];
        if (problems.length) return reply.code(400).send({ error: problems.join('；'), problems });
      }
      const blocked = body.config?.rules === 'auto' && ctx.db.getProject(req.params.id)?.config.rules !== 'auto' && ctx.db.getProject(req.params.id) && autoBlocked(ctx, ctx.db.getProject(req.params.id)!);
      if (blocked) return reply.code(409).send({ error: blocked });
      // Choosing one of the old templates replaces an earlier choice of pipeline.
      const updated = ctx.db.updateProject(req.params.id, body.workflow_template && body.pipeline_id === undefined ? { ...body, pipeline_id: null } : body);
      if (!updated) {
        return reply.code(404).send({ error: 'Project not found' });
      }
      ctx.automation?.wake();
      // Open chats show the pipeline in use: they read it again.
      if (body.pipeline_id !== undefined || body.workflow_template) ctx.sse.broadcast({ type: 'pipelines', data: { projectId: updated.id } });
      return reply.code(200).send(updated);
    },
  );

  app.delete<{ Params: { id: string } }>('/api/projects/:id', async (req, reply) => {
    const project = ctx.db.getProject(req.params.id);
    if (!project) {
      return reply.code(404).send({ error: 'Project not found' });
    }

    const sessions = ctx.db.listSessions({ projectId: project.id });
    for (const session of sessions) {
      ctx.cancelPendingNeedsYouForSession(session.id, 'Project deleted');
      await ctx.endCliSoon(session);
      ctx.clearTerminalBuffer(session.id);
    }

    const { deleted, deletedSessionIds } = ctx.db.deleteProjectCascade(project.id);
    if (!deleted) {
      return reply.code(404).send({ error: 'Project not found' });
    }

    for (const card of ctx.db.listNeedsYou({ status: 'pending' }).filter((x) => x.payload.projectId === project.id)) {
      const data = ctx.db.resolveNeedsYou(card.id, { decision: 'dismiss' }, 'dismissed');
      if (data) ctx.sse.broadcast({ type: 'needs_you', data });
    }
    for (const sessionId of deletedSessionIds) {
      ctx.sse.broadcast({ type: 'session_deleted', data: { id: sessionId } });
    }

    return reply.code(200).send({ ok: true, id: project.id, deletedSessionIds });
  });

  // Hooks now come with every start (`claude --settings`); nothing is written into the project.
  app.post<{ Params: { id: string } }>('/api/projects/:id/install-hooks', async (req, reply) => {
    const project = ctx.db.getProject(req.params.id);
    if (!project) return reply.code(404).send({ error: 'Project not found' });
    return { ok: true, projectId: project.id, updated: false, message: '不用安装：提醒会随每次启动自动带上，不再写入项目文件。' };
  });

  /** Removes the hooks that earlier versions wrote into the project's settings. */
  app.delete<{ Params: { id: string } }>('/api/projects/:id/hooks', async (req, reply) => {
    const project = ctx.db.getProject(req.params.id);
    if (!project) return reply.code(404).send({ error: 'Project not found' });
    const host = project.remote_host_id ? ctx.db.getRemoteHost(project.remote_host_id) : null;
    try {
      const res = host ? await removeRemoteClaudeHooks(host, project.cwd, ctx.remoteSshOpts) : removeProjectClaudeHooks(project.cwd);
      return { ok: true, projectId: project.id, path: res.filePath, removed: res.removed };
    } catch (err) {
      return reply.code(502).send({ error: err instanceof Error ? err.message : '清理失败' });
    }
  });
}
