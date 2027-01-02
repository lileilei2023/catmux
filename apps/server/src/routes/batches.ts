// The batches that run the steps before requirements are split: what each side
// is doing, and what a person can do about it.

import type { FastifyInstance, FastifyReply } from 'fastify';
import type { BatchChoice } from '@relay/shared';
import type { RouteContext } from './context.js';

export const isChoice = (x: unknown): x is BatchChoice => x === 'retry' || x === 'switch' || x === 'skip';

export function registerBatchRoutes(app: FastifyInstance, ctx: RouteContext): void {
  const batches = () => ctx.engine.batches;
  const missing = (reply: FastifyReply, what: string) => reply.code(404).send({ error: `${what}不存在` });
  /** What the batch is like afterwards, or why it could not be done. */
  const after = async (reply: FastifyReply, id: string, act: () => unknown) => {
    if (!batches().view(id)) return missing(reply, '这一批');
    try { await act(); } catch (err) { return reply.code(409).send({ error: err instanceof Error ? err.message : String(err) }); }
    return batches().view(id);
  };

  app.get<{ Querystring: { projectId?: string; sessionId?: string; open?: string } }>('/api/batches', async (req) => ({
    batches: ctx.db.flow.definitions.listBatches({ projectId: req.query.projectId, sessionId: req.query.sessionId, open: req.query.open === '1' })
      .map((x) => batches().view(x.id)),
  }));

  app.get<{ Params: { id: string } }>('/api/batches/:id', async (req, reply) => batches().view(req.params.id) ?? missing(reply, '这一批'));

  /** Starts one by hand, with a definition, for a chat. */
  app.post<{ Body: { sessionId?: unknown; definitionId?: unknown; request?: unknown } }>('/api/batches', async (req, reply) => {
    const { sessionId, definitionId, request } = req.body ?? {};
    const session = typeof sessionId === 'string' ? ctx.db.getSession(sessionId) : null;
    if (!session) return missing(reply, '对话');
    const project = ctx.db.getProject(session.project_id)!;
    const definition = typeof definitionId === 'string' ? ctx.db.flow.definitions.get(definitionId) : ctx.db.flow.definitions.chosen(project);
    if (!definition || (definition.project_id && definition.project_id !== project.id)) return missing(reply, '流水线');
    if (!definition.plan.some((x) => x.on)) return reply.code(409).send({ error: '这条流水线没有拆需求前的步骤' });
    if (typeof request !== 'string' || !request.trim()) return reply.code(400).send({ error: '要写清楚做什么' });
    const batch = batches().create(project.id, session.id, definition, { request: request.trim() });
    return reply.code(201).send(batches().view(batch.id));
  });

  app.post<{ Params: { id: string }; Body: { stepId?: unknown } }>('/api/batches/:id/retry', async (req, reply) =>
    after(reply, req.params.id, () => batches().retry(req.params.id, String(req.body?.stepId ?? ''))));

  app.post<{ Params: { id: string }; Body: { stepId?: unknown; attempt?: unknown; choice?: unknown } }>('/api/batches/:id/choose', async (req, reply) => {
    const { stepId, attempt, choice } = req.body ?? {};
    if (typeof stepId !== 'string' || typeof attempt !== 'number' || !isChoice(choice)) return reply.code(400).send({ error: '要写明哪一步、第几次、选什么' });
    return after(reply, req.params.id, () => batches().choose(req.params.id, stepId, attempt, choice));
  });

  app.post<{ Params: { id: string } }>('/api/batches/:id/cancel', async (req, reply) =>
    after(reply, req.params.id, () => batches().cancel(req.params.id)));
}
