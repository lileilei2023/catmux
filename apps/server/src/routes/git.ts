import type { FastifyInstance } from 'fastify';
import type { GitState } from '@relay/shared';
import type { RouteContext } from './context.js';

export function registerGitRoutes(app: FastifyInstance, ctx: RouteContext): void {
  app.get<{ Params: { id: string } }>('/api/sessions/:id/git', async (req, reply): Promise<GitState> => {
    const session = ctx.db.getSession(req.params.id);
    return session ? ctx.git.read(session) : reply.code(404).send({ error: 'Session not found' });
  });
  app.get<{ Params: { id: string } }>('/api/projects/:id/git', async (req, reply): Promise<GitState> => {
    const project = ctx.db.getProject(req.params.id);
    return project ? ctx.git.read(project) : reply.code(404).send({ error: 'Project not found' });
  });
}
