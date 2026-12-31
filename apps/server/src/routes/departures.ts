// The times trains leave. Unlike schedules these start no agent, so they need
// no API key and work for projects behind SSH as well.

import type { FastifyInstance } from 'fastify';
import type { DepartureTime } from '@relay/shared';
import { departNow, departures, nextAfter } from '../scheduler/departures.js';
import { enabled } from '../scheduler/engine.js';
import { InvalidCronExpressionError, validateCronExpression } from '../scheduler/index.js';
import type { RouteContext } from './context.js';

type Body = Partial<Pick<DepartureTime, 'project_id' | 'cron_expr' | 'timezone' | 'missed_policy' | 'enabled'>>;

export function registerDepartureRoutes(app: FastifyInstance, ctx: RouteContext): void {
  const { db, engine } = ctx;
  const store = db.flow;

  /** What is wrong with it, or null. */
  function problem(x: Body): string | null {
    if (x.missed_policy !== undefined && x.missed_policy !== 'skip' && x.missed_policy !== 'run_once') return '错过时只能跳过或补发一次';
    if (x.enabled !== undefined && typeof x.enabled !== 'boolean') return 'enabled 只能是 true 或 false';
    try { validateCronExpression(String(x.cron_expr ?? ''), x.timezone); } catch (err) {
      if (err instanceof InvalidCronExpressionError) return '看不懂这个时间，请检查 Cron 表达式和时区';
      throw err;
    }
    return null;
  }
  /** Trains that were only waiting for a time that no longer comes. */
  const release = (projectId: string) => { for (const x of db.listTrains(projectId)) if (!engine.trainOver(x)) void engine.kickTrain(x.id); };

  app.get<{ Querystring: { projectId?: string } }>('/api/departures', async (req, reply) =>
    (req.query.projectId && db.getProject(req.query.projectId) ? departures(engine, req.query.projectId) : reply.code(404).send({ error: '项目不存在' })));

  app.post<{ Body: Body }>('/api/departures', async (req, reply) => {
    const body = req.body ?? {};
    const project = body.project_id ? db.getProject(body.project_id) : null;
    if (!project) return reply.code(404).send({ error: '项目不存在' });
    const wrong = problem(body);
    if (wrong) return reply.code(400).send({ error: wrong });
    if (!enabled(store.pipelineFor(project).train).length) return reply.code(409).send({ error: '这个项目的流水线没有「整趟班车」的步骤，不用定时发车' });
    const time = { cron_expr: body.cron_expr!.trim(), timezone: body.timezone || 'Asia/Shanghai' };
    return reply.code(201).send(store.createDeparture({ project_id: project.id, ...time, missed_policy: body.missed_policy ?? 'skip', enabled: body.enabled ?? true, next_run_at: nextAfter(time, Date.now()) }));
  });

  app.patch<{ Params: { id: string }; Body: Body }>('/api/departures/:id', async (req, reply) => {
    const old = store.getDeparture(req.params.id);
    if (!old) return reply.code(404).send({ error: '这个发车时间不存在' });
    const { cron_expr, timezone, missed_policy, enabled: on } = req.body ?? {};
    const next = { ...old, ...(cron_expr !== undefined ? { cron_expr: String(cron_expr).trim() } : {}), ...(timezone ? { timezone } : {}), ...(missed_policy !== undefined ? { missed_policy } : {}), ...(on !== undefined ? { enabled: on } : {}) };
    const wrong = problem(next);
    if (wrong) return reply.code(400).send({ error: wrong });
    // Counted from now: a time that passed while it was off is not made up for.
    const saved = store.updateDeparture(old.id, { ...next, next_run_at: nextAfter(next, Date.now()) });
    if (old.enabled && !next.enabled) release(old.project_id);
    return saved;
  });

  app.delete<{ Params: { id: string } }>('/api/departures/:id', async (req, reply) => {
    const old = store.getDeparture(req.params.id);
    if (!old) return reply.code(404).send({ error: '这个发车时间不存在' });
    store.deleteDeparture(old.id);
    release(old.project_id);
    return { ok: true, id: old.id };
  });

  app.post<{ Params: { id: string } }>('/api/departures/:id/run', async (req, reply) => {
    const time = store.getDeparture(req.params.id);
    if (!time) return reply.code(404).send({ error: '这个发车时间不存在' });
    departNow(engine, time);
    return departures(engine, time.project_id);
  });
}
