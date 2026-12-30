import type { FastifyInstance } from 'fastify';
import type { LimitsResponse } from '@relay/shared';
import type { RouteContext } from './context.js';

export function registerLimitsRoutes(app: FastifyInstance, ctx: RouteContext): void {
  app.get('/api/limits', async (): Promise<LimitsResponse> => ({ limits: ctx.limits.list() }));
}
