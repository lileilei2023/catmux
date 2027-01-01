import { listRemoteDirectories } from '../runners/remote/directories.js';
import type { FastifyInstance } from 'fastify';
import {
  ORIGIN_HOST_ID,
  type AgentCli,
  type CreateRemoteHostRequest,
  type RemoteHost,
  type RemoteHostProbeResult,
  type RemoteHostsListResponse,
  type UpdateRemoteHostRequest,
} from '@relay/shared';
import {
  closeControlMaster,
  probeRemoteHost,
  validateRemoteHost,
} from '../runners/remote/index.js';
import { shellExec } from '../runners/tmux.js';
import type { RouteContext } from './context.js';

const VALID_AGENT_CLIS = new Set<AgentCli>(['claude', 'codex', 'agy', 'custom']);

function validateAgentConfigFields(input: {
  claude_bin?: unknown;
  codex_bin?: unknown;
  agy_bin?: unknown;
  default_agent?: unknown;
}): string | null {
  if (input.claude_bin !== undefined && typeof input.claude_bin !== 'string') {
    return 'claude_bin must be a string';
  }
  if (input.codex_bin !== undefined && typeof input.codex_bin !== 'string') {
    return 'codex_bin must be a string';
  }
  if (input.agy_bin !== undefined && typeof input.agy_bin !== 'string') {
    return 'agy_bin must be a string';
  }
  if (
    input.default_agent !== undefined &&
    (typeof input.default_agent !== 'string' ||
      !VALID_AGENT_CLIS.has(input.default_agent as AgentCli))
  ) {
    return 'default_agent must be one of claude, codex, agy, custom';
  }
  return null;
}

function buildCandidateHost(
  input: CreateRemoteHostRequest | (RemoteHost & UpdateRemoteHostRequest),
): RemoteHost {
  const now = Date.now();
  return {
    id: 'id' in input ? input.id : 'host_preview',
    name: input.name,
    host: input.host,
    port: input.port ?? 22,
    username: input.username,
    identity_file: input.identity_file ?? null,
    proxy_jump: input.proxy_jump ?? null,
    default_cwd: input.default_cwd ?? null,
    claude_bin: input.claude_bin !== undefined ? input.claude_bin : 'claude',
    codex_bin: input.codex_bin !== undefined ? input.codex_bin : 'codex',
    agy_bin: input.agy_bin !== undefined ? input.agy_bin : 'agy',
    default_agent: input.default_agent !== undefined ? input.default_agent : 'claude',
    lease_generation: 'lease_generation' in input ? input.lease_generation : 1,
    status: 'status' in input ? input.status : 'unknown',
    last_seen_at: 'last_seen_at' in input ? input.last_seen_at : null,
    last_error: 'last_error' in input ? input.last_error : null,
    created_at: 'created_at' in input ? input.created_at : now,
    updated_at: now,
  };
}

export function registerRemoteHostRoutes(app: FastifyInstance, ctx: RouteContext): void {
  app.get('/api/remote-hosts', async (): Promise<RemoteHostsListResponse> => {
    return { items: ctx.db.listRemoteHosts() };
  });

  app.post<{ Body: CreateRemoteHostRequest & { path: string } }>(
    '/api/remote-hosts/directories', async (req, reply) => {
      const { host, username, port, identity_file, proxy_jump, path } = req.body ?? {};
      if (typeof host !== 'string' || typeof username !== 'string' ||
          (port != null && !Number.isInteger(port)) ||
          (identity_file != null && typeof identity_file !== 'string') ||
          (proxy_jump != null && typeof proxy_jump !== 'string') ||
          typeof path !== 'string' || path.length > 4096 || /[\x00-\x1f\x7f]/.test(path) ||
          !/^(?:\/|~(?:\/|$))/.test(path)) {
        return reply.code(400).send({ error: '请检查 SSH 配置，路径应以 / 或 ~ 开头' });
      }
      const candidate = buildCandidateHost({ name: 'preview', host, username, port, identity_file, proxy_jump });
      try {
        validateRemoteHost(candidate);
      } catch {
        return reply.code(400).send({ error: '请检查 SSH 配置' });
      }
      try {
        return await listRemoteDirectories(candidate, path, ctx.remoteSshOpts);
      } catch (err) {
        return reply.code(502).send({ error: err instanceof Error ? err.message : '读取远端目录失败' });
      }
    },
  );

  app.post<{ Body: CreateRemoteHostRequest }>('/api/remote-hosts', async (req, reply) => {
    const body = req.body;
    if (
      !body ||
      typeof body.name !== 'string' ||
      body.name.trim().length === 0 ||
      typeof body.host !== 'string' ||
      body.host.trim().length === 0 ||
      typeof body.username !== 'string' ||
      body.username.trim().length === 0
    ) {
      return reply.code(400).send({ error: 'name, host, and username are required' });
    }

    const fieldErr = validateAgentConfigFields(body);
    if (fieldErr) {
      return reply.code(400).send({ error: fieldErr });
    }

    try {
      validateRemoteHost(buildCandidateHost(body));
    } catch (err) {
      return reply.code(400).send({
        error: err instanceof Error ? err.message : 'Invalid remote host configuration',
      });
    }

    const created = ctx.db.createRemoteHost({
      ...body,
      name: body.name.trim(),
      host: body.host.trim(),
      username: body.username.trim(),
      ...(body.claude_bin !== undefined ? { claude_bin: body.claude_bin.trim() || 'claude' } : {}),
      ...(body.codex_bin !== undefined ? { codex_bin: body.codex_bin.trim() || 'codex' } : {}),
      ...(body.agy_bin !== undefined ? { agy_bin: body.agy_bin.trim() || 'agy' } : {}),
      ...(body.default_agent !== undefined ? { default_agent: body.default_agent } : {}),
    });
    return reply.code(201).send(created);
  });

  app.patch<{ Params: { id: string }; Body: UpdateRemoteHostRequest }>(
    '/api/remote-hosts/:id',
    async (req, reply) => {
      // It keeps the place of this computer's own projects until Saidone is back there.
      if (req.params.id === ORIGIN_HOST_ID) return reply.code(409).send({ error: '这是装 Saidone 过来的那台电脑，切回轻量模式前不能改也不能删' });
      const existing = ctx.db.getRemoteHost(req.params.id);
      if (!existing) {
        return reply.code(404).send({ error: 'Remote host not found' });
      }

      const patch = req.body ?? {};
      const fieldErr = validateAgentConfigFields(patch);
      if (fieldErr) {
        return reply.code(400).send({ error: fieldErr });
      }

      const merged = buildCandidateHost({
        ...existing,
        ...patch,
        name: patch.name !== undefined ? patch.name : existing.name,
        host: patch.host !== undefined ? patch.host : existing.host,
        port: patch.port !== undefined ? patch.port : existing.port,
        username: patch.username !== undefined ? patch.username : existing.username,
        identity_file:
          patch.identity_file !== undefined ? patch.identity_file : existing.identity_file,
        proxy_jump: patch.proxy_jump !== undefined ? patch.proxy_jump : existing.proxy_jump,
        default_cwd: patch.default_cwd !== undefined ? patch.default_cwd : existing.default_cwd,
        claude_bin: patch.claude_bin !== undefined ? patch.claude_bin : existing.claude_bin,
        codex_bin: patch.codex_bin !== undefined ? patch.codex_bin : existing.codex_bin,
        agy_bin: patch.agy_bin !== undefined ? patch.agy_bin : existing.agy_bin,
        default_agent:
          patch.default_agent !== undefined ? patch.default_agent : existing.default_agent,
      });

      try {
        validateRemoteHost(merged);
      } catch (err) {
        return reply.code(400).send({
          error: err instanceof Error ? err.message : 'Invalid remote host configuration',
        });
      }

      const normalizedPatch: UpdateRemoteHostRequest = {
        ...patch,
        ...(patch.claude_bin !== undefined
          ? { claude_bin: patch.claude_bin.trim() || 'claude' }
          : {}),
        ...(patch.codex_bin !== undefined
          ? { codex_bin: patch.codex_bin.trim() || 'codex' }
          : {}),
        ...(patch.agy_bin !== undefined ? { agy_bin: patch.agy_bin.trim() || 'agy' } : {}),
        ...(patch.default_agent !== undefined ? { default_agent: patch.default_agent } : {}),
      };

      const updated = ctx.db.updateRemoteHost(req.params.id, normalizedPatch);
      return reply.code(200).send(updated);
    },
  );

  app.delete<{ Params: { id: string } }>('/api/remote-hosts/:id', async (req, reply) => {
    // It keeps the place of this computer's own projects until Saidone is back there.
    if (req.params.id === ORIGIN_HOST_ID) return reply.code(409).send({ error: '这是装 Saidone 过来的那台电脑，切回轻量模式前不能改也不能删' });
    const existing = ctx.db.getRemoteHost(req.params.id);
    if (!existing) {
      return reply.code(404).send({ error: 'Remote host not found' });
    }

    // Best-effort ControlMaster teardown before deletion
    try {
      await closeControlMaster(existing, ctx.remoteSshOpts);
    } catch {
      // Ignore socket errors when master is not running
    }

    ctx.db.deleteRemoteHost(req.params.id);
    return reply.code(200).send({ ok: true, id: req.params.id });
  });

  /** Whether the device answers now, without the versions and all that a probe reads. */
  const looking = new Map<string, Promise<RemoteHost | null>>();
  app.get<{ Params: { id: string } }>('/api/remote-hosts/:id/status', async (req, reply) => {
    const { id } = req.params;
    const host = ctx.db.getRemoteHost(id);
    if (!host) return reply.code(404).send({ error: 'Remote host not found' });
    let work = looking.get(id);
    if (!work) {
      work = shellExec(host, ctx.remoteSshOpts)('echo @@here', { timeoutMs: 12_000 }).then((res) => {
        const here = res.stdout.includes('@@here');
        return ctx.db.updateRemoteHost(id, {
          status: here ? 'online' : 'offline',
          last_seen_at: here ? Date.now() : ctx.db.getRemoteHost(id)?.last_seen_at ?? null,
          last_error: here ? null : res.stderr.trim().slice(0, 300) || '没有回应',
        });
      }).finally(() => looking.delete(id));
      looking.set(id, work);
    }
    return (await work) ?? reply.code(404).send({ error: 'Remote host not found' });
  });

  app.post<{ Params: { id: string } }>('/api/remote-hosts/:id/probe', async (req, reply) => {
    const existing = ctx.db.getRemoteHost(req.params.id);
    if (!existing) {
      return reply.code(404).send({ error: 'Remote host not found' });
    }

    const result: RemoteHostProbeResult = await probeRemoteHost(
      existing,
      ctx.remoteSshOpts,
    );

    ctx.db.updateRemoteHost(existing.id, {
      status: result.reachable ? 'online' : 'offline',
      last_seen_at: result.reachable ? result.checkedAt : existing.last_seen_at,
      last_error: result.reachable ? null : (result.error ?? 'Probe failed'),
      ...(result.reachable ? { lease_generation: existing.lease_generation + 1 } : {}),
    });

    return reply.code(200).send(result);
  });

  // Hooks now come with every start (`claude --settings`); nothing is written into the project.
  app.post<{ Params: { id: string } }>('/api/remote-hosts/:id/install-hooks', async (req, reply) => {
    const existing = ctx.db.getRemoteHost(req.params.id);
    if (!existing) return reply.code(404).send({ error: 'Remote host not found' });
    return { ok: true, hostId: existing.id, updated: false, message: '不用安装：提醒会随每次启动自动带上，不再写入项目文件。' };
  });
}
