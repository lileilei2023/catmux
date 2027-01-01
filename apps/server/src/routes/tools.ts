import type { FastifyInstance } from 'fastify';
import type { AgentCli } from '@relay/shared';
import type { RouteContext } from './context.js';

export function registerToolRoutes(app: FastifyInstance, ctx: RouteContext): void {
  app.get<{ Querystring: { hostId?: string; refresh?: string } }>('/api/tools', async (req, reply) => {
    const { hostId } = req.query;
    const host = hostId ? ctx.db.getRemoteHost(hostId) : null;
    if (hostId && !host) return reply.code(404).send({ error: '执行机不存在' });
    try {
      return await ctx.tools.check(host, req.query.refresh === '1');
    } catch (err) {
      return reply.code(502).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  /** In the folder of a chat, or of a project where a chat is about to start. */
  app.get<{ Querystring: { session?: string; project?: string; agent?: string; refresh?: string } }>('/api/commands', async (req, reply) => {
    const { session, project, refresh } = req.query;
    const at = session ? ctx.db.getSession(session) : project ? ctx.db.getProject(project) : null;
    if (!at) return reply.code(404).send({ error: '对话或项目不存在' });
    const host = at.remote_host_id ? ctx.db.getRemoteHost(at.remote_host_id) : null;
    if (at.remote_host_id && !host) return reply.code(404).send({ error: '执行机不存在' });
    return ctx.commands.list(host, (req.query.agent ?? 'claude') as AgentCli, at.cwd, refresh === '1');
  });

  app.get<{ Querystring: { hostId?: string; refresh?: string } }>('/api/models', async (req, reply) => {
    const { hostId } = req.query;
    const host = hostId ? ctx.db.getRemoteHost(hostId) : null;
    if (hostId && !host) return reply.code(404).send({ error: '执行机不存在' });
    return ctx.tools.listModels(host, req.query.refresh === '1');
  });
}
