import type { FastifyInstance } from 'fastify';
import type { RunLogResponse } from '@relay/shared';
import { readRunLog } from '../runners/run-log.js';
import { plainExec } from '../runners/transcript-files.js';
import type { RouteContext } from './context.js';

export function registerRunRoutes(app: FastifyInstance, ctx: RouteContext): void {
  app.get<{ Querystring: { sessionId?: string } }>('/api/runs', async (req, reply) => {
    const { sessionId } = req.query;
    if (!sessionId) return reply.code(400).send({ error: 'sessionId is required' });
    return { runs: ctx.db.flow.listRuns({ sessionId }) };
  });

  app.get<{ Params: { id: string }; Querystring: { after?: string } }>('/api/runs/:id/log', async (req, reply): Promise<RunLogResponse> => {
    const run = ctx.db.flow.getRun(req.params.id);
    if (!run) return reply.code(404).send({ error: '没有这条执行记录' });
    const after = Number(req.query.after ?? 0);
    if (!Number.isSafeInteger(after) || after < 0) return reply.code(400).send({ error: 'after 要是非负整数' });
    const owner = (run.session_id && ctx.db.getSession(run.session_id)) || ctx.db.getProject(run.project_id);
    const host = owner?.remote_host_id ? ctx.db.getRemoteHost(owner.remote_host_id) : null;
    if (owner?.remote_host_id && !host) return reply.code(410).send({ error: '执行机已经删除，日志读不到了' });
    try {
      const log = await readRunLog(plainExec(host, ctx.remoteSshOpts), run, after);
      return log ?? reply.code(404).send({ error: '日志已经不在了' });
    } catch (err) {
      return reply.code(502).send({ error: err instanceof Error ? err.message : '读不到日志' });
    }
  });
}
