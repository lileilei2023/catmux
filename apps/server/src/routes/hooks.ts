import { timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { ClaudeHookPayload } from '@relay/shared';
import type { RouteContext } from './context.js';

function isLoopbackIp(ip: string | undefined): boolean {
  if (!ip) return false;
  return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
}

function tokensEqual(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export function registerHookRoutes(app: FastifyInstance, ctx: RouteContext): void {
  const refused = (req: FastifyRequest): { code: number; error: string } | null => {
    const remoteIp = req.ip ?? req.socket.remoteAddress;
    if (!isLoopbackIp(remoteIp)) return { code: 403, error: 'Hooks endpoint only accepts loopback traffic' };
    const headerToken = req.headers['x-relay-hook-token'];
    const token = Array.isArray(headerToken) ? headerToken[0] : headerToken;
    return typeof token === 'string' && tokensEqual(token, ctx.hookToken) ? null : { code: 401, error: 'Invalid or missing X-Relay-Hook-Token' };
  };

  /** From the relay-items command. Answers in plain words, for the agent that ran it. */
  app.post<{ Body: string }>('/api/hooks/items', async (req, reply) => {
    const no = refused(req);
    if (no) return reply.code(no.code).send({ error: no.error });
    if (!ctx.intake) return reply.code(503).send({ error: 'Saidone is starting' });
    const { state, text } = ctx.intake.take(typeof req.body === 'string' ? req.body : '', { host: String(req.headers['x-relay-host'] ?? '') });
    return reply.code(state === 'ok' ? 200 : state === 'bad' ? 400 : 404).type('text/plain; charset=utf-8').send(text);
  });

  app.post<{ Body: ClaudeHookPayload }>('/api/hooks/claude', async (req, reply) => {
    const no = refused(req);
    if (no) return reply.code(no.code).send({ error: no.error });

    const payload = req.body;
    if (!payload || typeof payload.hook_event_name !== 'string') {
      return reply.code(400).send({ error: 'Invalid Claude hook payload' });
    }

    const claudeSessionId = payload.session_id;
    const session = claudeSessionId
      ? ctx.db.getSessionByClaudeSessionId(claudeSessionId)
      : null;

    if (!session) {
      return reply.code(200).send({ ok: true, matched: false });
    }

    const runner = ctx.getRunnerForSession(session);
    if (runner?.handleHookEvent && runner.persistent && !session.archived && !ctx.isSessionActive(session.id)) {
      // Claude moved on while Relay was not attached, e.g. a background task finished.
      void ctx.reattach(session).then(() => runner.handleHookEvent?.(session.id, payload)).catch(() => {});
      return reply.code(200).send({ ok: true, matched: true, delegated: true });
    }
    if (runner?.handleHookEvent) {
      runner.handleHookEvent(session.id, payload);
      return reply.code(200).send({ ok: true, matched: true, delegated: true });
    }

    // Default deterministic hook handling (0-Token)
    switch (payload.hook_event_name) {
      case 'PermissionRequest': {
        const item = ctx.db.createNeedsYou({
          session_id: session.id,
          task_id: session.task_id,
          kind: 'permission',
          title:
            payload.title ||
            (payload.tool_name ? `请求授权工具：${payload.tool_name}` : 'Claude 请求权限授权'),
          payload: {
            hookEvent: payload.hook_event_name,
            toolName: payload.tool_name,
            toolInput: payload.tool_input,
            message: payload.message,
            cwd: payload.cwd ?? session.cwd,
          },
        });
        const updated = ctx.db.updateSession(session.id, { status: 'needs_you' });
        if (updated) ctx.sse.broadcast({ type: 'session', data: updated });
        ctx.sse.broadcast({ type: 'needs_you', data: item });
        break;
      }

      case 'Notification': {
        const isPerm = payload.notification_type === 'permission_prompt';
        const item = ctx.db.createNeedsYou({
          session_id: session.id,
          task_id: session.task_id,
          kind: isPerm ? 'permission' : 'question',
          title: payload.title || payload.message || 'Claude 等待您的回应',
          payload: {
            hookEvent: payload.hook_event_name,
            notificationType: payload.notification_type,
            message: payload.message,
          },
        });
        const updated = ctx.db.updateSession(session.id, { status: 'needs_you' });
        if (updated) ctx.sse.broadcast({ type: 'session', data: updated });
        ctx.sse.broadcast({ type: 'needs_you', data: item });
        break;
      }

      case 'Stop': {
        const updated = ctx.db.updateSession(session.id, {
          status: 'idle',
          active_subagents: 0,
          last_active_at: Date.now(),
        });
        if (updated) ctx.sse.broadcast({ type: 'session', data: updated });
        break;
      }

      case 'SubagentStart': {
        const nextCount = session.active_subagents + 1;
        const ev = ctx.db.appendEvent({
          session_id: session.id,
          kind: 'subagent',
          payload: {
            agentId: payload.agent_id,
            agentType: payload.agent_type,
            state: 'started',
          },
        });
        const updated = ctx.db.updateSession(session.id, {
          status: 'running',
          active_subagents: nextCount,
        });
        ctx.sse.broadcast({ type: 'event', data: ev });
        if (updated) ctx.sse.broadcast({ type: 'session', data: updated });
        break;
      }

      case 'SubagentStop': {
        const nextCount = Math.max(0, session.active_subagents - 1);
        const ev = ctx.db.appendEvent({
          session_id: session.id,
          kind: 'subagent',
          payload: {
            agentId: payload.agent_id,
            agentType: payload.agent_type,
            state: 'completed',
          },
        });
        const updated = ctx.db.updateSession(session.id, {
          active_subagents: nextCount,
        });
        ctx.sse.broadcast({ type: 'event', data: ev });
        if (updated) ctx.sse.broadcast({ type: 'session', data: updated });
        break;
      }

      default: {
        const ev = ctx.db.appendEvent({
          session_id: session.id,
          kind: 'system',
          payload: {
            level: 'info',
            code: `HOOK_${payload.hook_event_name.toUpperCase()}`,
            message: `Received Claude hook: ${payload.hook_event_name}`,
            meta: payload,
          },
        });
        ctx.sse.broadcast({ type: 'event', data: ev });
        break;
      }
    }

    return reply.code(200).send({ ok: true, matched: true, delegated: false });
  });
}
