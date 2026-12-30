import type { FastifyInstance } from 'fastify';
import { RELAY_SERVER_HOST, type HealthResponse } from '@relay/shared';
import type { RouteContext } from './context.js';

export function registerHealthRoutes(app: FastifyInstance, ctx: RouteContext): void {
  app.get('/api/health', async (): Promise<HealthResponse> => {
    return {
      ok: true,
      version: '0.1.0',
      pid: process.pid,
      startedAt: ctx.startedAt,
      runners: ctx.registry.getRunnerInfos(),
      hookEndpoint: `http://${RELAY_SERVER_HOST}:${ctx.port}/api/hooks/claude`,
    };
  });
}
