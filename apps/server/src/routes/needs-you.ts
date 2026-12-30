import type { FastifyInstance } from 'fastify';
import type {
  NeedsYouKind,
  NeedsYouListResponse,
  NeedsYouStatus,
  ResolveNeedsYouRequest,
} from '@relay/shared';
import type { RouteContext } from './context.js';

export function registerNeedsYouRoutes(app: FastifyInstance, ctx: RouteContext): void {
  app.get<{
    Querystring: {
      status?: NeedsYouStatus;
      kind?: NeedsYouKind;
      sessionId?: string;
    };
  }>('/api/needs-you', async (req): Promise<NeedsYouListResponse> => {
    const items = ctx.db.listNeedsYou({
      status: req.query.status,
      kind: req.query.kind,
      sessionId: req.query.sessionId,
    });
    const pendingCount = ctx.db.countPendingNeedsYou();
    return { items, pendingCount };
  });

  app.post<{ Params: { id: string }; Body: ResolveNeedsYouRequest }>(
    '/api/needs-you/:id/resolve',
    async (req, reply) => {
      const body = req.body;
      if (!body || !body.resolution || typeof body.resolution.decision !== 'string') {
        return reply.code(400).send({ error: 'resolution.decision is required' });
      }

      const existing = ctx.db.getNeedsYou(req.params.id);
      if (!existing) {
        return reply.code(404).send({ error: 'NeedsYou item not found' });
      }

      const targetStatus = body.status ?? 'resolved';
      const updated = ctx.db.resolveNeedsYou(req.params.id, body.resolution, targetStatus);
      if (!updated) {
        return reply.code(404).send({ error: 'NeedsYou item not found' });
      }

      ctx.sse.broadcast({ type: 'needs_you', data: updated });

      const wokePromise = ctx.resolvePendingNeedsYou(updated.id, body.resolution);

      let retriedTask: unknown;
      let retryError: string | undefined;
      if (
        existing.kind === 'blocked' &&
        body.resolution.decision === 'retry' &&
        existing.task_id
      ) {
        try {
          const started = await ctx.orchestrator.startTask(existing.task_id);
          retriedTask = started.task;
        } catch (err) {
          retryError = err instanceof Error ? err.message : String(err);
        }
      }

      let wroteNativeTerminal = false;
      const session = ctx.db.getSession(updated.session_id);
      if (session && session.runner_mode === 'native' && ctx.isSessionActive(session.id)) {
        const runner = ctx.getRunnerForSession(session);
        if (runner?.writeTerminal) {
          try {
            if (existing.kind === 'permission') {
              if (
                body.resolution.decision === 'approve' ||
                body.resolution.decision === 'accept'
              ) {
                await runner.writeTerminal(session.id, 'y\r');
                wroteNativeTerminal = true;
              } else if (
                body.resolution.decision === 'deny' ||
                body.resolution.decision === 'dismiss'
              ) {
                await runner.writeTerminal(session.id, 'n\r');
                wroteNativeTerminal = true;
              }
            } else if (
              existing.kind === 'question' &&
              typeof body.resolution.answer === 'string' &&
              body.resolution.answer.length > 0
            ) {
              await runner.writeTerminal(session.id, `${body.resolution.answer}\r`);
              wroteNativeTerminal = true;
            }
          } catch {
            // PTY may already have exited; never crash resolve endpoint
          }
        }
      }

      if (
        session &&
        session.status === 'needs_you' &&
        ctx.db.countPendingNeedsYou(session.id) === 0
      ) {
        const nextStatus = wokePromise || wroteNativeTerminal ? 'running' : 'idle';
        const updatedSession = ctx.db.updateSession(session.id, { status: nextStatus });
        if (updatedSession) {
          ctx.sse.broadcast({ type: 'session', data: updatedSession });
        }
      }

      return reply.code(200).send({
        ...updated,
        ...(retriedTask ? { retriedTask } : {}),
        ...(retryError ? { retryError } : {}),
      });
    },
  );
}
