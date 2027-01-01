import os from 'node:os';
import type { FastifyInstance } from 'fastify';
import type { PlaceInfo } from '@relay/shared';
import { unfinishedSteps, type Place } from '../place/index.js';
import type { RouteContext } from './context.js';

export function registerPlaceRoutes(app: FastifyInstance, ctx: RouteContext, place: Place | null, env: NodeJS.ProcessEnv): void {
  const here = os.hostname().replace(/\.(local|lan|localdomain)$/i, '');
  // Asked by the computer that put it here, before it takes the data back.
  app.get('/api/place', async (): Promise<PlaceInfo & { unfinished: number }> => ({
    ...(place?.info() ?? { mode: env.SAIDONE_RESIDENT === '1' ? 'resident' as const : 'light' as const, here, device: null, link: null, move: null, can_move: false }),
    unfinished: unfinishedSteps(ctx.db),
  }));
  for (const what of ['check', 'move']) {
    app.post(`/api/place/${what}`, async (req, reply) => {
      if (!place) return reply.code(409).send({ error: '要在装它过来的那台电脑上切换' });
      const { code, body } = await place.answer('POST', req.url, req.body);
      return reply.code(code).send(body);
    });
  }
}
