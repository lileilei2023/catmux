import type { FastifyInstance } from 'fastify';
import type {
  NeedsYouItem,
  NeedsYouKind,
  NeedsYouListResponse,
  NeedsYouStatus,
  ResolveNeedsYouRequest,
  Session,
} from '@relay/shared';
import { isAsked, MenuError } from '../runners/menu-watcher.js';
import { depart } from '../scheduler/finish.js';
import type { RouteContext } from './context.js';
import { isChoice } from './batches.js';

async function answerInTerminal(ctx: RouteContext, item: NeedsYouItem, session: Session, choice: { index: number } | { allow: boolean }): Promise<void> {
  // After a restart an idle chat is not attached until someone needs it.
  if (!ctx.isSessionActive(session.id)) await ctx.reattach(session);
  if (!ctx.isSessionActive(session.id)) throw new MenuError('这个对话已经不在运行，不用再答复了。可以忽略这一条。');
  if (await ctx.menus.answer(item, choice)) return;
  // A menu Relay cannot read, or none at all: only a plain yes or no is possible, and only while Claude asks.
  if ('allow' in choice) await ctx.getRunnerForSession(session)!.answerPermission!(session.id, choice.allow);
}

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

  app.post<{ Params: { id: string }; Body: Partial<ResolveNeedsYouRequest> }>(
    '/api/needs-you/:id/resolve',
    async (req, reply) => {
      const body = { ...req.body } as ResolveNeedsYouRequest;
      if (typeof body.answer === 'string') body.resolution = { decision: 'answer', answer: body.answer };
      if (!body.resolution || typeof body.resolution.decision !== 'string') {
        return reply.code(400).send({ error: 'resolution.decision is required' });
      }

      const existing = ctx.db.getNeedsYou(req.params.id);
      if (!existing) {
        return reply.code(404).send({ error: 'NeedsYou item not found' });
      }

      // Settled in the terminal in the meantime: typing now would go into the next message.
      if (existing.status !== 'pending' && isAsked(existing)) return reply.code(200).send(existing);

      // A plan's card. Only its button lets the batch go on, and an old card lets nothing through.
      if (existing.payload.reason === 'batch_approve') {
        const { decision } = body.resolution;
        if (existing.status !== 'pending') {
          if (existing.status === 'resolved' && existing.resolution?.decision === decision) return reply.code(200).send(existing);
          const now = ctx.engine.batches.view(String(existing.payload.batchId))?.status;
          const why = now === 'cancelled' ? '这一批已经取消' : existing.status === 'dismissed' ? '计划已经换了新版本' : '这份计划已经处理过了';
          return reply.code(409).send({ error: `${why}，这张卡片不再有效` });
        }
        if (decision === 'dismiss' || decision === 'deny') ctx.engine.batches.cancel(String(existing.payload.batchId));
        else if (decision !== 'accept' && decision !== 'approve') return reply.code(400).send({ error: '只能确认或忽略' });
        else {
          try { await ctx.engine.batches.approve(existing); } catch (err) {
            return reply.code(409).send({ error: err instanceof Error ? err.message : String(err) });
          }
        }
        return reply.code(200).send(ctx.db.getNeedsYou(req.params.id));
      }

      // A card of a step with no result: the button picks what happens, and the card is closed by that.
      if (existing.payload.reason === 'batch_step' && body.resolution.decision !== 'dismiss') {
        const { decision, answer } = body.resolution;
        const choice = decision === 'retry' ? 'retry' : answer;
        if (!isChoice(choice)) return reply.code(400).send({ error: '要选：重试、换一方做，或只用现有的' });
        try {
          await ctx.engine.batches.choose(String(existing.payload.batchId), String(existing.payload.stepId), Number(existing.payload.attempt), choice);
        } catch (err) {
          return reply.code(409).send({ error: err instanceof Error ? err.message : String(err) });
        }
        return reply.code(200).send(ctx.db.getNeedsYou(req.params.id));
      }

      let wroteNativeTerminal = false;
      const asking = isAsked(existing) ? ctx.db.getSession(existing.session_id) : null;
      const answered = asking?.runner_mode === 'native' && Boolean(ctx.getRunnerForSession(asking)?.answerPermission);
      if (answered) {
        // Answer first: a request that could not be answered stays open.
        const { decision, answer } = body.resolution;
        try {
          if (decision === 'dismiss') ctx.menus.ignore(existing);
          else await answerInTerminal(ctx, existing, asking!, decision === 'answer' ? { index: Number(answer) } : { allow: decision !== 'deny' });
        } catch (err) {
          return reply.code(err instanceof MenuError ? 409 : 503).send({ error: err instanceof Error ? err.message : '没能把答复送到终端' });
        }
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
        (existing.task_id || typeof existing.payload.trainId === 'string')
      ) {
        try {
          if (!existing.task_id) await depart(ctx.engine, String(existing.payload.trainId));
          else retriedTask = ctx.db.getTask(existing.task_id)?.block_index != null
            ? await ctx.engine.retryLane(existing.task_id)
            : (await ctx.orchestrator.startTask(existing.task_id)).task;
        } catch (err) {
          retryError = err instanceof Error ? err.message : String(err);
        }
      }

      const session = ctx.db.getSession(updated.session_id);
      if (!answered && session && session.runner_mode === 'native' && ctx.isSessionActive(session.id)) {
        const runner = ctx.getRunnerForSession(session);
        if (runner?.writeTerminal && !runner.answerPermission) {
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

      if (answered) ctx.releaseAnswer(existing.session_id);
      else if (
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
