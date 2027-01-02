import type { FastifyInstance } from 'fastify';
import { canTalkTo, toSubtaskPrompt, type RunLogResponse, type StrayMessagesResponse } from '@relay/shared';
import { findStrays, readRunLog } from '../runners/run-log.js';
import { plainExec } from '../runners/transcript-files.js';
import type { RouteContext } from './context.js';
import { keepTranscriptImages } from './transcript-images.js';

export function registerRunRoutes(app: FastifyInstance, ctx: RouteContext): void {
  app.get<{ Querystring: { sessionId?: string } }>('/api/runs', async (req, reply) => {
    const { sessionId } = req.query;
    if (!sessionId) return reply.code(400).send({ error: 'sessionId is required' });
    return { runs: ctx.db.flow.listRuns({ sessionId }) };
  });

  // Messages for the chat that reached one of its subagents, with where to read on from in its log.
  app.get<{ Params: { id: string } }>('/api/sessions/:id/strays', async (req, reply): Promise<StrayMessagesResponse> => {
    const session = ctx.db.getSession(req.params.id);
    if (!session) return reply.code(404).send({ error: '没有这个对话' });
    const runs = ctx.db.flow.listRuns({ sessionId: session.id }).filter((r) => r.kind === 'subagent' && r.log_ref);
    if (!runs.length) return { strays: [] };
    const host = session.remote_host_id ? ctx.db.getRemoteHost(session.remote_host_id) : null;
    if (session.remote_host_id && !host) return { strays: [] };
    try {
      return { strays: await findStrays(plainExec(host, ctx.remoteSshOpts), runs) };
    } catch (err) {
      return reply.code(502).send({ error: err instanceof Error ? err.message : '读不到子代理的记录' });
    }
  });

  // A word for one subagent. Only its chat can reach it, so the chat is asked to pass it on.
  app.post<{ Params: { id: string }; Body: { text?: unknown } }>('/api/runs/:id/message', async (req, reply) => {
    const run = ctx.db.flow.getRun(req.params.id);
    if (!run) return reply.code(404).send({ error: '没有这条执行记录' });
    const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
    if (!text) return reply.code(400).send({ error: '先写要说什么' });
    const session = run.session_id ? ctx.db.getSession(run.session_id) : null;
    const no = canTalkTo(run, session);
    if (no) return reply.code(409).send({ error: no });
    try {
      await ctx.deliver(session!, toSubtaskPrompt(run, session!.agent_cli ?? 'claude', text), { subtask: { run_id: run.id, title: run.title, text } });
    } catch (err) {
      return reply.code(502).send({ error: err instanceof Error ? err.message : '没有发出去' });
    }
    return { ok: true };
  });

  app.get<{ Params: { id: string }; Querystring: { after?: string; before?: string } }>('/api/runs/:id/log', async (req, reply): Promise<RunLogResponse> => {
    const run = ctx.db.flow.getRun(req.params.id);
    if (!run) return reply.code(404).send({ error: '没有这条执行记录' });
    const after = Number(req.query.after ?? 0);
    if (!Number.isSafeInteger(after) || after < 0) return reply.code(400).send({ error: 'after 要是非负整数' });
    const before = req.query.before === undefined ? undefined : Number(req.query.before);
    if (before !== undefined && (!Number.isSafeInteger(before) || before < 0)) return reply.code(400).send({ error: 'before 要是非负整数' });
    const owner = (run.session_id && ctx.db.getSession(run.session_id)) || ctx.db.getProject(run.project_id);
    const host = owner?.remote_host_id ? ctx.db.getRemoteHost(owner.remote_host_id) : null;
    if (owner?.remote_host_id && !host) return reply.code(410).send({ error: '执行机已经删除，日志读不到了' });
    try {
      const log = await readRunLog(plainExec(host, ctx.remoteSshOpts), run, after, before);
      if (log) await Promise.all(log.entries.map(async entry => {
        if (run.session_id && owner && 'runner_mode' in owner) {
          if (entry.files) ctx.observeMediaPaths(owner, { files: entry.files });
          if (entry.kind === 'text' || entry.kind === 'result') ctx.observeMediaPaths(owner, { text: entry.text });
        }
        if (entry.images?.length) entry.images = run.session_id
          ? await keepTranscriptImages(ctx.db.dbPath, run.session_id, entry.images)
          : entry.images.map(({ format }) => ({ format, reason: '执行记录没有关联对话' }));
      }));
      return log ?? reply.code(404).send({ error: '日志已经不在了' });
    } catch (err) {
      return reply.code(502).send({ error: err instanceof Error ? err.message : '读不到日志' });
    }
  });
}
