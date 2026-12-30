import type { FastifyInstance } from 'fastify';
import type {
  CreateScheduleRequest,
  ScheduleDryRunResult,
  SchedulesListResponse,
  UpdateScheduleRequest,
} from '@relay/shared';
import { RunnerComplianceError } from '../runners/registry.js';
import {
  InvalidCronExpressionError,
  TaskAdmissionError,
  validateCronExpression,
} from '../scheduler/index.js';
import type { RouteContext } from './context.js';

export function registerScheduleRoutes(app: FastifyInstance, ctx: RouteContext): void {
  app.get<{ Querystring: { projectId?: string } }>(
    '/api/schedules',
    async (req): Promise<SchedulesListResponse> => {
      return { items: ctx.db.listSchedules(req.query.projectId) };
    },
  );

  app.post<{ Body: CreateScheduleRequest }>('/api/schedules', async (req, reply) => {
    // Red Line 1: Hard compliance lock — refuse schedule creation without official API Key / Bedrock / Vertex
    try {
      ctx.registry.assertUnattendedScheduleAllowed();
    } catch (err) {
      if (err instanceof RunnerComplianceError) {
        return reply.code(err.statusCode).send({ error: err.message, code: err.code });
      }
      throw err;
    }

    const body = req.body;
    if (!body || !body.project_id || !body.name?.trim() || !body.cron_expr?.trim()) {
      return reply.code(400).send({ error: 'project_id, name, and cron_expr are required' });
    }
    const project = ctx.db.getProject(body.project_id);
    if (!project) {
      return reply.code(404).send({ error: `Project not found: ${body.project_id}` });
    }

    try {
      validateCronExpression(body.cron_expr.trim(), body.timezone);
    } catch (err) {
      if (err instanceof InvalidCronExpressionError) {
        return reply.code(400).send({ error: err.message, code: err.code });
      }
      throw err;
    }

    const schedule = ctx.db.createSchedule({
      ...body,
      name: body.name.trim(),
      cron_expr: body.cron_expr.trim(),
    });
    ctx.cronScheduler.syncSchedules();
    const fresh = ctx.db.getSchedule(schedule.id) ?? schedule;
    return reply.code(201).send(fresh);
  });

  app.patch<{ Params: { id: string }; Body: UpdateScheduleRequest }>(
    '/api/schedules/:id',
    async (req, reply) => {
      const existing = ctx.db.getSchedule(req.params.id);
      if (!existing) {
        return reply.code(404).send({ error: 'Schedule not found' });
      }

      if (req.body?.enabled === true) {
        try {
          ctx.registry.assertUnattendedScheduleAllowed();
        } catch (err) {
          if (err instanceof RunnerComplianceError) {
            return reply.code(err.statusCode).send({ error: err.message, code: err.code });
          }
          throw err;
        }
      }

      if (req.body?.cron_expr !== undefined || req.body?.timezone !== undefined) {
        const nextExpr = req.body.cron_expr?.trim() || existing.cron_expr;
        const nextTz = req.body.timezone ?? existing.timezone;
        try {
          validateCronExpression(nextExpr, nextTz);
        } catch (err) {
          if (err instanceof InvalidCronExpressionError) {
            return reply.code(400).send({ error: err.message, code: err.code });
          }
          throw err;
        }
      }

      const updated = ctx.db.updateSchedule(req.params.id, req.body ?? {});
      if (!updated) {
        return reply.code(404).send({ error: 'Schedule not found' });
      }
      ctx.cronScheduler.syncSchedules();
      return reply.code(200).send(ctx.db.getSchedule(updated.id) ?? updated);
    },
  );

  app.delete<{ Params: { id: string } }>('/api/schedules/:id', async (req, reply) => {
    const deleted = ctx.db.deleteSchedule(req.params.id);
    if (!deleted) {
      return reply.code(404).send({ error: 'Schedule not found' });
    }
    ctx.cronScheduler.syncSchedules();
    return reply.code(200).send({ ok: true, id: req.params.id });
  });

  app.post<{ Params: { id: string } }>(
    '/api/schedules/:id/dry-run',
    async (req, reply): Promise<ScheduleDryRunResult | undefined> => {
      try {
        ctx.registry.assertUnattendedScheduleAllowed();
      } catch (err) {
        if (err instanceof RunnerComplianceError) {
          let preview: ScheduleDryRunResult | undefined;
          try {
            preview = ctx.cronScheduler.dryRunSchedule(req.params.id);
          } catch {
            // schedule may not exist; still return compliance error
          }
          reply.code(err.statusCode).send({
            ...(preview ?? {}),
            error: err.message,
            code: err.code,
          });
          return;
        }
        throw err;
      }

      try {
        return ctx.cronScheduler.dryRunSchedule(req.params.id);
      } catch (err) {
        if (err instanceof TaskAdmissionError) {
          reply.code(err.statusCode).send({ error: err.message, code: err.code });
          return;
        }
        throw err;
      }
    },
  );

  const runScheduleHandler = async (
    req: { params: { id: string } },
    reply: { code: (statusCode: number) => { send: (payload: unknown) => unknown } },
  ) => {
    try {
      ctx.registry.assertUnattendedScheduleAllowed();
      const result = await ctx.cronScheduler.triggerScheduleNow(req.params.id);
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
      throw err;
    }
  };

  app.post<{ Params: { id: string } }>('/api/schedules/:id/run-now', runScheduleHandler);
  app.post<{ Params: { id: string } }>('/api/schedules/:id/run', runScheduleHandler);
}
