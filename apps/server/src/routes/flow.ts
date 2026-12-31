// The home page, requirements, pipelines, pull requests and departures.

import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { BLOCK_INFO, PRIORITIES, validatePipeline, type Item, type PipelineBlock, type PipelineDraft, type PoolState, type Priority } from '@relay/shared';
import { execGit, revParse } from '../git/index.js';
import { RunnerComplianceError } from '../runners/registry.js';
import { suggestCommands } from '../scheduler/commands.js';
import { DepartError, depart, departure, fixLanePullRequest, resyncPullRequest } from '../scheduler/finish.js';
import { homeEntries, itemDetail } from '../scheduler/home.js';
import { history, openTrains, pipelineUsage, trainDetail } from '../scheduler/record.js';
import { inPool, syncIssues } from '../scheduler/issues.js';
import { poolState } from '../scheduler/rules.js';
import { startItems, takeable } from '../scheduler/start.js';
import { TaskAdmissionError } from '../scheduler/index.js';
import type { RouteContext } from './context.js';

const MAX_DIFF = 1_000_000;

const isPriority = (x: unknown): x is Priority => PRIORITIES.includes(x as Priority);
const strings = (x: unknown): x is string[] => Array.isArray(x) && x.every((v) => typeof v === 'string');

function draftOf(body: unknown): PipelineDraft | null {
  const b = body as Partial<PipelineDraft> | null;
  const ok = (list: unknown): list is PipelineBlock[] => Array.isArray(list) && list.length <= 30 &&
    list.every((x) => x && typeof x === 'object' && typeof x.kind === 'string' && x.kind in BLOCK_INFO && typeof x.on === 'boolean');
  if (!b || typeof b.name !== 'string' || !ok(b.lane) || !ok(b.train)) return null;
  // A custom step keeps its id for life: that is how its runs are found again.
  const ids = new Set<string>();
  const idOf = (x: PipelineBlock) => {
    const id = typeof x.id === 'string' && /^[\w-]{1,40}$/.test(x.id) && !ids.has(x.id) ? x.id : randomUUID().slice(0, 8);
    ids.add(id);
    return id;
  };
  const pick = (x: PipelineBlock): PipelineBlock => ({
    kind: x.kind, on: x.on,
    ...(x.kind === 'custom' ? { id: idOf(x), name: typeof x.name === 'string' ? x.name.trim().slice(0, 40) : '' } : {}),
    ...(typeof x.command === 'string' && x.command.trim() ? { command: x.command.trim() } : {}),
    ...(['same', 'claude', 'codex'].includes(x.agent ?? '') ? { agent: x.agent } : {}),
    ...(x.onFail === 'stop' || x.onFail === 'fix_once' ? { onFail: x.onFail } : {}),
    ...(strings(x.labels) && x.labels.length ? { labels: x.labels.map((l) => l.trim()).filter(Boolean) } : {}),
  });
  return { name: b.name.slice(0, 80), description: typeof b.description === 'string' ? b.description.slice(0, 400) : '', lane: b.lane.map(pick), train: b.train.map(pick) };
}

export function registerFlowRoutes(app: FastifyInstance, ctx: RouteContext): void {
  const { db, engine } = ctx;
  const store = db.flow;
  const missing = (reply: FastifyReply, what: string) => reply.code(404).send({ error: `${what}不存在` });
  const failed = (reply: FastifyReply, err: unknown) => {
    if (err instanceof TaskAdmissionError || err instanceof RunnerComplianceError) return reply.code(err.statusCode).send({ error: err.message, code: err.code });
    if (err instanceof DepartError) return reply.code(409).send({ error: err.message, problems: err.problems });
    return reply.code(409).send({ error: err instanceof Error ? err.message : String(err) });
  };

  // ---- Home and requirements ----

  app.get<{ Querystring: { projectId?: string } }>('/api/home', async (req) => ({ entries: homeEntries(engine, req.query.projectId) }));

  /** What is over, newest first; q looks for words, "#12", a commit or a pull request. */
  app.get<{ Querystring: { projectId?: string; q?: string; limit?: string } }>('/api/history', async (req) => history(engine, {
    projectId: req.query.projectId, query: req.query.q, limit: Math.min(500, Math.max(1, Math.floor(Number(req.query.limit)) || 30)),
  }));

  app.get<{ Params: { id: string } }>('/api/items/:id', async (req, reply) => {
    const item = store.getItem(req.params.id);
    return item ? itemDetail(engine, item) : missing(reply, '事项');
  });

  app.post<{ Params: { id: string } }>('/api/items/:id/seen', async (req, reply) => {
    const item = store.markSeen(req.params.id);
    if (!item) return missing(reply, '事项');
    ctx.sse.broadcast({ type: 'item', data: item });
    return item;
  });

  app.post<{ Body: { project_id?: string; title?: string; accept?: unknown; source?: unknown; priority?: unknown } }>('/api/items', async (req, reply) => {
    const { project_id, title, accept, source, priority } = req.body ?? {};
    if (!project_id || !db.getProject(project_id)) return missing(reply, '项目');
    if (typeof title !== 'string' || !title.trim() || (accept !== undefined && !strings(accept))) return reply.code(400).send({ error: '请填写标题' });
    if (priority !== undefined && !isPriority(priority)) return reply.code(400).send({ error: '优先级只能是 P00、P0、P1、P2' });
    const item = store.createItem({ project_id, title: title.trim().slice(0, 200), source: source === 'chat' ? 'chat' : 'manual',
      ...(priority ? { priority, priority_by: 'user' as const } : {}), accept: strings(accept) ? accept.map((x) => x.trim()).filter(Boolean) : [] });
    ctx.sse.broadcast({ type: 'item', data: item });
    ctx.automation?.wake();
    return reply.code(201).send(item);
  });

  app.patch<{ Params: { id: string }; Body: { title?: unknown; accept?: unknown; status?: unknown; priority?: unknown; confirmed?: unknown } }>('/api/items/:id', async (req, reply) => {
    const item = store.getItem(req.params.id);
    if (!item) return missing(reply, '事项');
    const { title, accept, status, priority, confirmed } = req.body ?? {};
    if (priority !== undefined && !isPriority(priority)) return reply.code(400).send({ error: '优先级只能是 P00、P0、P1、P2' });
    if ((priority !== undefined || confirmed) && !inPool(engine, item)) return reply.code(409).send({ error: '已经开始了，不能再改优先级或确认' });
    if ((title !== undefined && (typeof title !== 'string' || !title.trim())) || (accept !== undefined && !strings(accept)) ||
        (status !== undefined && status !== 'cancelled' && status !== 'todo')) return reply.code(400).send({ error: '标题、验收标准或状态不对' });
    if (status && (item.status === 'ready' || item.status === 'done')) return reply.code(409).send({ error: '已经上车或完成，不能取消' });
    if (status === 'todo' && item.status === 'doing') return reply.code(409).send({ error: '正在做，请先取消' });
    const patch: Partial<Item> = {
      ...(isPriority(priority) ? { priority, priority_by: 'user' as const } : {}), ...(confirmed === true && item.external ? { confirmed_at: Date.now() } : {}),
      ...(typeof title === 'string' ? { title: title.trim().slice(0, 200) } : {}), ...(strings(accept) ? { accept } : {}),
      ...(status === 'cancelled' ? { status, note: '你取消了' } : status === 'todo' ? { status, task_id: null, train_id: null, note: null, verify: null, commit_sha: null } : {}),
    };
    const lane = item.task_id ? db.getTask(item.task_id) : null;
    const next = engine.setItem(item.id, patch);
    ctx.automation?.wake();
    if (status && lane) {
      if (!engine.laneItems(lane).length) {
        // Nothing left to build; the worktree stays for whoever wants to look.
        if (lane.status !== 'done') engine.setTask(lane.id, { status: 'interrupted' });
        engine.settleCards({ taskId: lane.id });
        if (lane.train_id) void engine.kickTrain(lane.train_id);
      } else void engine.kickLane(lane.id);
    }
    return next;
  });

  // ---- The pool ----

  app.get<{ Params: { id: string } }>('/api/projects/:id/pool', async (req, reply): Promise<PoolState | undefined> => {
    const project = db.getProject(req.params.id);
    if (!project) return missing(reply, '项目');
    return poolState(ctx, project);
  });

  app.post<{ Params: { id: string } }>('/api/projects/:id/sync-issues', async (req, reply) => {
    const project = db.getProject(req.params.id);
    if (!project) return missing(reply, '项目');
    const result = await syncIssues(engine, project);
    ctx.automation?.wake();
    return result.error ? reply.code(502).send({ error: result.error }) : result;
  });

  app.post<{ Body: { ids?: unknown; session_id?: string } }>('/api/items/start', async (req, reply) => {
    const { ids, session_id } = req.body ?? {};
    try {
      const chosen = takeable(ctx, strings(ids) ? ids : []);
      const session = session_id ? db.getSession(session_id) : null;
      const blocked = session && (session.archived ? '对话已归档' : ctx.flow.blocker(session));
      if (session_id && (!session || blocked)) return reply.code(409).send({ error: blocked ?? '对话不存在' });
      return reply.code(202).send(await startItems(ctx, chosen, session));
    } catch (err) { return failed(reply, err); } finally { ctx.automation?.wake(); }
  });

  app.post<{ Params: { id: string } }>('/api/tasks/:id/retry', async (req, reply) => {
    if (!db.getTask(req.params.id)) return missing(reply, '任务');
    try { return await engine.retryLane(req.params.id); } catch (err) { return failed(reply, err); }
  });

  app.post<{ Params: { id: string } }>('/api/tasks/:id/skip-review', async (req, reply) => {
    if (!db.getTask(req.params.id)) return missing(reply, '任务');
    try { return engine.skipReview(req.params.id); } catch (err) { return failed(reply, err); }
  });

  // ---- Pipelines ----

  const announce = (projectId: string | null) => ctx.sse.broadcast({ type: 'pipelines', data: { projectId } });

  app.get<{ Querystring: { projectId?: string } }>('/api/pipelines', async (req) => ({ pipelines: store.listPipelines(req.query.projectId) }));

  app.get<{ Params: { id: string } }>('/api/pipelines/:id/usage', async (req, reply) =>
    (store.getPipeline(req.params.id) ? pipelineUsage(engine, req.params.id) : missing(reply, '流水线')));

  app.post<{ Body: { project_id?: string | null } }>('/api/pipelines', async (req, reply) => {
    const draft = draftOf(req.body); const projectId = req.body?.project_id ?? null;
    if (projectId && !db.getProject(projectId)) return missing(reply, '项目');
    const problems = draft ? validatePipeline(draft) : ['流水线的内容不完整'];
    if (!draft || problems.length) return reply.code(400).send({ error: problems.join('；'), problems });
    const made = store.createPipeline(projectId, draft);
    announce(projectId);
    return reply.code(201).send(made);
  });

  app.put<{ Params: { id: string } }>('/api/pipelines/:id', async (req, reply) => {
    const old = store.getPipeline(req.params.id);
    if (!old) return missing(reply, '流水线');
    if (old.id.startsWith('builtin:')) return reply.code(409).send({ error: '自带的流水线不能改，请复制一份', problems: ['自带的流水线不能改，请复制一份'] });
    const draft = draftOf(req.body);
    const problems = draft ? validatePipeline(draft) : ['流水线的内容不完整'];
    if (!draft || problems.length) return reply.code(400).send({ error: problems.join('；'), problems });
    const saved = store.updatePipeline(old.id, draft);
    announce(old.project_id);
    return saved;
  });

  app.delete<{ Params: { id: string } }>('/api/pipelines/:id', async (req, reply) => {
    const old = store.getPipeline(req.params.id);
    if (!old) return missing(reply, '流水线');
    if (old.id.startsWith('builtin:')) return reply.code(409).send({ error: '自带的流水线不能删' });
    store.deletePipeline(old.id);
    announce(old.project_id);
    return { ok: true, id: old.id };
  });

  app.get<{ Params: { id: string } }>('/api/projects/:id/suggested-commands', async (req, reply) => {
    const project = db.getProject(req.params.id);
    if (!project) return missing(reply, '项目');
    try { return await suggestCommands(engine.exec(project), project.cwd); }
    catch (err) { return reply.code(502).send({ error: err instanceof Error ? err.message : '读不到项目文件' }); }
  });

  // ---- Pull requests and trains ----

  app.get<{ Params: { id: string } }>('/api/pull-requests/:id', async (req, reply) => {
    const pr = store.getPullRequest(req.params.id);
    if (!pr) return missing(reply, 'PR');
    try {
      const project = engine.project(pr.project_id); const o = engine.git(project);
      const task = pr.task_id ? db.getTask(pr.task_id) : null;
      const head = (task?.worktree_path ? await revParse(task.worktree_path, 'HEAD', o) : null) ?? pr.head_sha;
      const base = pr.merge_sha ? await revParse(project.cwd, `${pr.merge_sha}^1`, o)
        : await revParse(project.cwd, `refs/heads/${pr.base_branch}`, o) ?? await revParse(project.cwd, `refs/remotes/origin/${pr.base_branch}`, o);
      const out = head && base ? await execGit(project.cwd, ['diff', '--no-color', '--no-ext-diff', `${base}...${head}`], o) : null;
      return { pull_request: pr, diff: (out?.exitCode === 0 ? out.stdout : '').slice(0, MAX_DIFF) };
    } catch (err) { return failed(reply, err); }
  });

  app.post<{ Params: { id: string } }>('/api/pull-requests/:id/sync', async (req, reply) => {
    const pr = store.getPullRequest(req.params.id);
    if (!pr) return missing(reply, 'PR');
    try { return await resyncPullRequest(engine, pr); } catch (err) { return reply.code(502).send({ error: err instanceof Error ? err.message : '同步失败' }); }
  });

  app.post<{ Params: { id: string } }>('/api/pull-requests/:id/fix', async (req, reply) => {
    const pr = store.getPullRequest(req.params.id);
    if (!pr) return missing(reply, 'PR');
    try { return pr.kind === 'train' ? await ctx.orchestrator.autoFixTrainPr(pr.train_id!) : await fixLanePullRequest(engine, pr); }
    catch (err) { return failed(reply, err); }
  });

  app.get<{ Querystring: { projectId?: string } }>('/api/trains/open', async (req) => ({ trains: openTrains(engine, req.query.projectId) }));

  app.get<{ Params: { id: string } }>('/api/trains/:id', async (req, reply) => {
    const train = db.getTrain(req.params.id);
    return train ? trainDetail(engine, train) : missing(reply, '班车');
  });

  app.get<{ Params: { id: string } }>('/api/trains/:id/departure', async (req, reply) => {
    const train = db.getTrain(req.params.id);
    if (!train) return missing(reply, '班车');
    try { return await departure(engine, train); } catch (err) { return failed(reply, err); }
  });

  app.post<{ Params: { id: string }; Body?: { release?: 'done' | 'again' } }>('/api/trains/:id/depart', async (req, reply) => {
    if (!db.getTrain(req.params.id)) return missing(reply, '班车');
    const answer = req.body?.release;
    if (answer !== undefined && answer !== 'done' && answer !== 'again') return reply.code(400).send({ error: 'release 只能是 done 或 again' });
    try { return await depart(engine, req.params.id, answer); } catch (err) { return failed(reply, err); }
  });
}
