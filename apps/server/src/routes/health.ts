import os from 'node:os';
import type { FastifyInstance } from 'fastify';
import { RELAY_SERVER_HOST, type HealthResponse } from '@relay/shared';
import type { RouteContext } from './context.js';

export function registerHealthRoutes(app: FastifyInstance, ctx: RouteContext): void {
  app.get('/api/health', async (): Promise<HealthResponse> => {
    // The first look takes a moment; health must not wait long for it.
    const local = ctx.registry.get('native')?.needsCli
      ? await Promise.race([
          ctx.tools.check(null).catch(() => null),
          new Promise<null>((resolve) => { setTimeout(() => resolve(null), 3000).unref(); }),
        ]) : null;
    return {
      ok: true,
      version: '0.1.0',
      pid: process.pid,
      startedAt: ctx.startedAt,
      hostname: os.hostname().replace(/\.(local|lan|localdomain)$/i, ''),
      runners: ctx.registry.getRunnerInfos(local?.tools ?? null),
      hookEndpoint: `http://${RELAY_SERVER_HOST}:${ctx.port}/api/hooks/claude`,
    };
  });
}
