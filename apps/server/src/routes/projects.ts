import type { FastifyInstance } from 'fastify';
import {
  RELAY_SERVER_HOST,
  type CreateProjectRequest,
  type ProjectsListResponse,
  type UpdateProjectRequest,
} from '@relay/shared';
import { installProjectClaudeHooks } from '../runners/native/index.js';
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
      const updated = ctx.db.updateProject(req.params.id, req.body ?? {});
      if (!updated) {
        return reply.code(404).send({ error: 'Project not found' });
      }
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
      const runner = ctx.getRunnerForSession(session);
      if (runner && ctx.isSessionActive(session.id)) {
        try {
          await runner.dispose(session.id);
        } catch {
          // ensure cascade cleanup continues even if runner dispose fails
        }
      }
      ctx.markSessionInactive(session.id);
      ctx.clearTerminalBuffer(session.id);
    }

    const { deleted, deletedSessionIds } = ctx.db.deleteProjectCascade(project.id);
    if (!deleted) {
      return reply.code(404).send({ error: 'Project not found' });
    }

    for (const sessionId of deletedSessionIds) {
      ctx.sse.broadcast({ type: 'session_deleted', data: { id: sessionId } });
    }

    return reply.code(200).send({ ok: true, id: project.id, deletedSessionIds });
  });

  app.post<{ Params: { id: string } }>(
    '/api/projects/:id/install-hooks',
    async (req, reply) => {
      const project = ctx.db.getProject(req.params.id);
      if (!project) {
        return reply.code(404).send({ error: 'Project not found' });
      }
      if (project.remote_host_id) {
        return reply.code(400).send({
          error:
            '该项目绑定了远端 SSH 主机，请调用 POST /api/remote-hosts/:id/install-hooks 安装远端 Claude Hooks。',
          remoteHostId: project.remote_host_id,
        });
      }

      const hookUrl = `http://${RELAY_SERVER_HOST}:${ctx.port}/api/hooks/claude`;
      try {
        const res = installProjectClaudeHooks(project.cwd, {
          hookUrl,
          hookToken: ctx.hookToken,
        });
        return reply.code(200).send({
          ok: true,
          projectId: project.id,
          filePath: res.filePath,
          path: res.filePath,
          updated: res.updated,
        });
      } catch (err) {
        return reply.code(500).send({
          error: err instanceof Error ? err.message : 'Failed to install project Claude hooks',
        });
      }
    },
  );
}
