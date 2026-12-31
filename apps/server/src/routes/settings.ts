import type { FastifyInstance } from 'fastify';
import type { RelaySettings, SuggestionsResponse } from '@relay/shared';
import type { RouteContext } from './context.js';

export function registerSettingsRoutes(app: FastifyInstance, ctx: RouteContext): void {
  app.get('/api/settings', async (): Promise<RelaySettings> => ctx.settings.get());

  app.patch<{ Body: Partial<RelaySettings> }>('/api/settings', async (req, reply) => {
    const body = req.body ?? {};
    const keys = (['prompt_suggestions', 'auto_compact'] as const).filter((k) => k in body);
    if (!keys.length) return reply.code(400).send({ error: 'nothing to change' });
    for (const k of keys) if (typeof body[k] !== 'boolean') return reply.code(400).send({ error: `${k} must be true or false` });
    const changed = keys.includes('prompt_suggestions') && ctx.settings.get().prompt_suggestions !== body.prompt_suggestions;
    const next = ctx.settings.update(Object.fromEntries(keys.map((k) => [k, body[k]])));
    if (changed) {
      ctx.suggestions.clear();
      ctx.restartClaudeLater();
    }
    return next;
  });

  /** What Claude suggests to say next, by chat. */
  app.get('/api/suggestions', async (): Promise<SuggestionsResponse> => ({ suggestions: ctx.suggestions.list() }));
}
