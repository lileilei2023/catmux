import type { FastifyInstance } from 'fastify';
import type { InsightsResponse } from '@relay/shared';
import type { RouteContext } from './context.js';

export function registerInsightsRoutes(app: FastifyInstance, ctx: RouteContext): void {
  app.get<{ Querystring: { projectId?: string } }>(
    '/api/insights/today',
    async (req): Promise<InsightsResponse> => {
      return ctx.db.getInsightsToday(req.query.projectId);
    },
  );
}
