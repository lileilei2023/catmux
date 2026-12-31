import type { FastifyInstance } from 'fastify';
import type { RelaySettings, SuggestionsResponse } from '@relay/shared';
import type { RouteContext } from './context.js';

export function registerSettingsRoutes(app: FastifyInstance, ctx: RouteContext): void {
  app.get('/api/settings', async (): Promise<RelaySettings> => ctx.settings.get());

  app.patch<{ Body: Partial<RelaySettings> }>('/api/settings', async (req, reply) => {
    const on = req.body?.prompt_suggestions;
    if (typeof on !== 'boolean') return reply.code(400).send({ error: 'prompt_suggestions must be true or false' });
    const changed = ctx.settings.get().prompt_suggestions !== on;
    const next = ctx.settings.update({ prompt_suggestions: on });
    if (changed) {
      ctx.suggestions.clear();
      ctx.restartClaudeLater();
    }
    return next;
  });

  /** What Claude suggests to say next, by chat. */
  app.get('/api/suggestions', async (): Promise<SuggestionsResponse> => ({ suggestions: ctx.suggestions.list() }));
}
