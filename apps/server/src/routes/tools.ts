import type { FastifyInstance } from 'fastify';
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

  app.get<{ Querystring: { hostId?: string; refresh?: string } }>('/api/models', async (req, reply) => {
    const { hostId } = req.query;
    const host = hostId ? ctx.db.getRemoteHost(hostId) : null;
    if (hostId && !host) return reply.code(404).send({ error: '执行机不存在' });
    return ctx.tools.listModels(host, req.query.refresh === '1');
  });
}
