// The home page, requirements, pipelines, pull requests and departures.

import type { FastifyInstance, FastifyReply } from 'fastify';
import { ALL_SETTINGS, EFFORT_ORDER, FLOW_AGENTS, PRIORITIES, getPermissionOptionsForAgent, isShipped, isTemplate, validateDefinition, validatePipeline, type AgentCli, type Item, type PipelineAssistRequest, type PoolLaunchChoice, type PoolLaunchRequest, type PoolLaunchResponse, type PoolState, type Priority, type SaveResult, type Task } from '@relay/shared';
import { execGit, revParse } from '../git/index.js';
import { RunnerComplianceError } from '../runners/registry.js';
import { suggestCommands } from '../scheduler/commands.js';
import { DepartError, depart, departure, fixLanePullRequest, resyncPullRequest, skipTrainStep } from '../scheduler/finish.js';
import { goByNewer } from '../scheduler/newer-pipeline.js';
import { backToPool, completeItem, handOver, switchPipeline } from '../scheduler/manual.js';
import { homeEntries, itemDetail } from '../scheduler/home.js';
import { history, openTrains, pipelineUsage, trainDetail } from '../scheduler/record.js';
import { inPool, syncIssues } from '../scheduler/issues.js';
import { applyProposal, askingNow, assist, seenTemplate, shareTemplate, templateNews, useTemplate } from '../scheduler/pipeline-ai.js';
import { beyondPipelines, definitionOf, draftOf, myBlockOf, openedNow, previewOpen } from '../scheduler/pipeline-draft.js';
import { startTrial, trialOf } from '../scheduler/trial.js';
import { poolState } from '../scheduler/rules.js';
import { launchPoolGroup, planBatch, startItems, takeable } from '../scheduler/start.js';
import { applyTidy, startTidy } from '../scheduler/tidy.js';
import { TaskAdmissionError } from '../scheduler/index.js';
import type { RouteContext } from './context.js';

const MAX_DIFF = 1_000_000;

const isPriority = (x: unknown): x is Priority => PRIORITIES.includes(x as Priority);
const strings = (x: unknown): x is string[] => Array.isArray(x) && x.every((v) => typeof v === 'string');

function launchChoice(raw: unknown): PoolLaunchChoice | null {
  const x = raw as PoolLaunchChoice | null | undefined;
  if (!x || !FLOW_AGENTS.includes(x.agent_cli) || (x.effort !== 'default' && !EFFORT_ORDER.includes(x.effort)) || typeof x.fast_mode !== 'boolean' ||
      !(x.pipeline_id == null || (typeof x.pipeline_id === 'string' && x.pipeline_id.length <= 100)) ||
      !(x.model === null || (typeof x.model === 'string' && x.model.trim().length > 0 && x.model.length <= 200 && !/[\x00-\x1f\x7f]/.test(x.model))) ||
      !getPermissionOptionsForAgent(x.agent_cli).some(opt => opt.mode === x.permission_mode)) return null;
  return { ...x, model: x.model?.trim() ?? null };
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
        if (lane.status !== 'done') engine.setTask(lane.id, { status: store.listItems({ taskId: lane.id }).some((x) => x.status === 'done') ? 'done' : 'interrupted' });
        engine.settleCards({ taskId: lane.id });
        if (lane.train_id) void engine.kickTrain(lane.train_id);
      } else void engine.kickLane(lane.id);
    }
    return next;
  });

  /** By hand, whatever the lane is doing. */
  app.post<{ Params: { id: string }; Body: { note?: unknown; commit?: unknown; anyway?: unknown } }>('/api/items/:id/complete', async (req, reply) => {
    if (!store.getItem(req.params.id)) return missing(reply, '事项');
    const { note, commit, anyway } = req.body ?? {};
    try {
      return await completeItem(engine, req.params.id, { note: typeof note === 'string' ? note : '', commit: typeof commit === 'string' ? commit : '', anyway: anyway === true });
    } catch (err) { return failed(reply, err); }
  });

  app.post<{ Params: { id: string }; Body: { note?: unknown } }>('/api/items/:id/release', async (req, reply) => {
    if (!store.getItem(req.params.id)) return missing(reply, '事项');
    try {
      const item = backToPool(engine, req.params.id, typeof req.body?.note === 'string' ? req.body.note : '');
      ctx.automation?.wake();
      return item;
    } catch (err) { return failed(reply, err); }
  });

  /** Without a session_id the lane gets a chat of its own. */
  app.post<{ Params: { id: string }; Body: { session_id?: unknown; note?: unknown } }>('/api/items/:id/handover', async (req, reply) => {
    if (!store.getItem(req.params.id)) return missing(reply, '事项');
    const { session_id, note } = req.body ?? {};
    if (session_id != null && typeof session_id !== 'string') return reply.code(400).send({ error: '对话不对，请重新选择' });
    try { return await handOver(ctx, req.params.id, { sessionId: session_id || null, note: typeof note === 'string' ? note : '' }); }
    catch (err) { return failed(reply, err); }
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

  app.post<{ Body: { ids?: unknown; session_id?: string; origin_session_id?: string } }>('/api/items/start', async (req, reply) => {
    const { ids, session_id, origin_session_id } = req.body ?? {};
    try {
      const chosen = takeable(ctx, strings(ids) ? ids : []);
      const session = session_id ? db.getSession(session_id) : null;
      const blocked = session && (session.archived ? '对话已归档' : ctx.flow.blocker(session));
      if (session_id && (!session || blocked)) return reply.code(409).send({ error: blocked ?? '对话不存在' });
      const from = typeof origin_session_id === 'string' && db.getSession(origin_session_id)?.project_id === chosen[0].project_id ? origin_session_id : null;
      const started = await startItems(ctx, chosen, session, from);
      ctx.automation?.settle(chosen[0].project_id);
      return reply.code(202).send(started);
    } catch (err) { return failed(reply, err); }
  });

  /** How these would be spread over chats. Counting only: nothing is started, no model is asked. */
  app.post<{ Body: { ids?: unknown } }>('/api/items/plan-batch', async (req, reply) => {
    try { return planBatch(ctx, takeable(ctx, strings(req.body?.ids) ? req.body.ids : [])); } catch (err) { return failed(reply, err); }
  });

  /** Every group in a chat of its own, as the user has arranged them. */
  app.post<{ Body: { groups?: unknown; launch?: unknown } }>('/api/items/start-batch', async (req, reply) => {
    const { groups, launch } = req.body ?? {};
    if (launch !== undefined) {
      const choice = launchChoice(launch);
      const validGroups = (x: unknown): x is PoolLaunchRequest['groups'] => Array.isArray(x) && x.length > 0 && x.length <= 50 &&
        x.every(g => g && strings(g.ids) && g.ids.length && typeof g.prompt === 'string' && g.prompt.length <= 60_000);
      if (!choice || !validGroups(groups)) return reply.code(400).send({ error: '分组、模型或权限配置无效，请检查后重试' });
      const ids = groups.flatMap(g => g.ids);
      if (new Set(ids).size !== ids.length) return reply.code(400).send({ error: '同一条需求不能放在两组里' });
      const records = ids.map(id => store.getItem(id));
      const projectId = records.find(x => x)?.project_id;
      if (records.some(x => x && x.project_id !== projectId)) return reply.code(400).send({ error: '请选择同一项目里的事项' });
      const result: PoolLaunchResponse = { tasks: [], sessions: [], failed: [] };
      for (const group of groups) {
        try {
          const started = await launchPoolGroup(ctx, group.ids, choice, group.prompt);
          result.tasks.push(...started.tasks);
          if (started.session) result.sessions.push(started.session);
        } catch (err) {
          const items = group.ids.map(id => store.getItem(id)).map(x => x && `#${x.number}`).filter(Boolean);
          result.failed.push({ ids: group.ids, error: `${items.length ? items.join('、') : '所选需求'}：${err instanceof Error ? err.message : String(err)}`,
            ...(err instanceof TaskAdmissionError ? { code: err.code } : {}) });
        }
      }
      if (projectId && result.tasks.length) ctx.automation?.settle(projectId);
      if (result.failed.length) result.problems = result.failed.map(x => x.error);
      return reply.code(result.tasks.length ? 202 : 409).send(result);
    }

    if (!Array.isArray(groups) || !groups.length || groups.length > 50 || !groups.every((x) => strings(x) && x.length)) return reply.code(400).send({ error: '分组不对，请刷新后重试' });
    const all = (groups as string[][]).flat();
    if (new Set(all).size !== all.length) return reply.code(400).send({ error: '同一条需求不能放在两组里' });
    let projectId: string;
    try { projectId = takeable(ctx, all)[0].project_id; } catch (err) { return failed(reply, err); }
    const tasks: Task[] = []; const problems: string[] = [];
    // One that cannot start does not hold the others up; it stays in the pool or stops as its own lane.
    for (const ids of groups as string[][]) {
      try { tasks.push(...(await startItems(ctx, takeable(ctx, ids))).tasks); } catch (err) { problems.push(err instanceof Error ? err.message : String(err)); }
    }
    ctx.automation?.settle(projectId);
    return reply.code(tasks.length ? 202 : 409).send({ tasks, ...(problems.length ? { problems, error: problems.join('；') } : {}) });
  });

  /** Asks a model to sort the pool. Only ever after a click: it costs tokens. */
  app.post<{ Params: { id: string } }>('/api/projects/:id/tidy', async (req, reply) => {
    const project = db.getProject(req.params.id);
    if (!project) return missing(reply, '项目');
    try {
      const session = await startTidy(ctx, project, async (prompt) => {
        const res = await app.inject({ method: 'POST', url: '/api/sessions', payload: { project_id: project.id, agent_cli: 'claude', title: '整理需求池', prompt } });
        const body = res.json() as { session?: { id: string }; error?: string };
        if (!body.session) throw new Error(body.error ?? '没能打开对话');
        return body.session.id;
      });
      ctx.automation?.settle(project.id);
      return reply.code(202).send({ session_id: session });
    } catch (err) { return failed(reply, err); }
  });

  /** What the user kept of the suggestions. */
  app.post<{ Params: { id: string }; Body: { need_id?: string; skip?: unknown } }>('/api/projects/:id/tidy/apply', async (req, reply) => {
    const project = db.getProject(req.params.id);
    if (!project) return missing(reply, '项目');
    try { return applyTidy(ctx, project, String(req.body?.need_id ?? ''), strings(req.body?.skip) ? req.body.skip : []); }
    catch (err) { return failed(reply, err); } finally { ctx.automation?.settle(project.id); }
  });

  app.post<{ Params: { id: string } }>('/api/tasks/:id/retry', async (req, reply) => {
    if (!db.getTask(req.params.id)) return missing(reply, '任务');
    try { return await engine.retryLane(req.params.id); } catch (err) { return failed(reply, err); }
  });

  app.post<{ Params: { id: string }; Body: { pipeline_id?: unknown } }>('/api/tasks/:id/pipeline', async (req, reply) => {
    const wanted = req.body?.pipeline_id;
    if (typeof wanted !== 'string' || !wanted) return reply.code(400).send({ error: '请选择一条流水线' });
    try { return await switchPipeline(ctx, req.params.id, wanted); } catch (err) { return failed(reply, err); }
  });

  app.post<{ Body: { task_ids?: unknown } }>('/api/tasks/newer-pipeline', async (req, reply) => {
    const ids = req.body?.task_ids;
    if (!strings(ids) || !ids.length) return reply.code(400).send({ error: '没有选择 lane' });
    try { return await goByNewer(engine, [...new Set(ids)]); } catch (err) { return failed(reply, err); }
  });

  /** skip-review is what pages from before call it. */
  for (const path of ['/api/tasks/:id/skip-step', '/api/tasks/:id/skip-review']) app.post<{ Params: { id: string } }>(path, async (req, reply) => {
    if (!db.getTask(req.params.id)) return missing(reply, '任务');
    try { return engine.skipStep(req.params.id); } catch (err) { return failed(reply, err); }
  });

  app.post<{ Params: { id: string } }>('/api/trains/:id/skip-step', async (req, reply) => {
    if (!db.getTrain(req.params.id)) return missing(reply, '班车');
    try { return skipTrainStep(engine, req.params.id); } catch (err) { return failed(reply, err); }
  });

  // ---- Pipelines ----

  const announce = (projectId: string | null) => ctx.sse.broadcast({ type: 'pipelines', data: { projectId } });

  app.get<{ Querystring: { projectId?: string } }>('/api/pipelines', async (req) => ({ pipelines: store.listPipelines(req.query.projectId) }));

  app.get<{ Params: { id: string } }>('/api/pipelines/:id/usage', async (req, reply) =>
    (store.getPipeline(req.params.id) ? pipelineUsage(engine, req.params.id) : missing(reply, '流水线')));

  app.post<{ Body: { project_id?: string | null } }>('/api/pipelines', async (req, reply) => {
    const closed = beyondPipelines(req.body);
    if (closed.length) return reply.code(400).send({ error: closed.join('；'), problems: closed });
    const draft = draftOf(req.body); const projectId = req.body?.project_id ?? null;
    if (projectId && !db.getProject(projectId)) return missing(reply, '项目');
    const problems = draft ? validatePipeline(draft, projectId === null) : ['流水线的内容不完整'];
    if (!draft || problems.length) return reply.code(400).send({ error: problems.join('；'), problems });
    const made = store.createPipeline(projectId, draft);
    announce(projectId);
    return reply.code(201).send(made);
  });

  app.put<{ Params: { id: string } }>('/api/pipelines/:id', async (req, reply) => {
    const old = store.getPipeline(req.params.id);
    if (!old) return missing(reply, '流水线');
    if (isShipped(old)) return reply.code(409).send({ error: '自带的流水线不能改，请复制一份', problems: ['自带的流水线不能改，请复制一份'] });
    const closed = beyondPipelines(req.body);
    if (closed.length) return reply.code(400).send({ error: closed.join('；'), problems: closed });
    const draft = draftOf(req.body);
    const problems = draft ? validatePipeline(draft, isTemplate(old)) : ['流水线的内容不完整'];
    if (!draft || problems.length) return reply.code(400).send({ error: problems.join('；'), problems });
    const saved = store.updatePipeline(old.id, draft);
    announce(old.project_id);
    return saved;
  });

  app.delete<{ Params: { id: string } }>('/api/pipelines/:id', async (req, reply) => {
    const old = store.getPipeline(req.params.id);
    if (!old) return missing(reply, '流水线');
    if (isShipped(old)) return reply.code(409).send({ error: '自带的流水线不能删' });
    store.deletePipeline(old.id);
    announce(old.project_id);
    return { ok: true, id: old.id };
  });

  // ---- Definitions and the user's own blocks: saved by name, in tables of their own ----

  /** Whose it is: a project's, or with none, every project's. */
  const owner = (body: unknown): { projectId: string | null; id?: string } | null => {
    const b = (body ?? {}) as { project_id?: unknown; id?: unknown };
    const projectId = b.project_id ?? null;
    if (projectId !== null && (typeof projectId !== 'string' || !db.getProject(projectId))) return null;
    return { projectId, id: typeof b.id === 'string' && b.id ? b.id : undefined };
  };
  const answer = <T>(reply: FastifyReply, result: SaveResult<T>, what: string) => {
    if (result.status === 'gone') return missing(reply, what);
    if (result.status === 'choose') return reply.code(409).send({ error: `已经有 ${result.choices.length} 个同名的${what}，选一个来更新，或换个名字`, choices: result.choices });
    return reply.code(result.status === 'created' ? 201 : 200).send(result.saved);
  };

  app.get<{ Querystring: { projectId?: string } }>('/api/definitions', async (req) => ({ definitions: store.definitions.list(req.query.projectId) }));

  app.post('/api/definitions', async (req, reply) => {
    const to = owner(req.body);
    if (!to) return missing(reply, '项目');
    const { draft, problems } = definitionOf(req.body, { opened: openedNow(), template: to.projectId === null });
    if (!draft) return reply.code(400).send({ error: problems.join('；'), problems });
    return answer(reply, store.definitions.save(to.projectId, draft, to.id), '流水线');
  });

  app.get<{ Querystring: { projectId?: string } }>('/api/my-blocks', async (req) => ({ blocks: store.definitions.listBlocks(req.query.projectId) }));

  app.post('/api/my-blocks', async (req, reply) => {
    const to = owner(req.body);
    if (!to) return missing(reply, '项目');
    const { draft, problems } = myBlockOf(req.body, { opened: openedNow() });
    if (!draft) return reply.code(400).send({ error: problems.join('；'), problems });
    return answer(reply, store.definitions.saveBlock(to.projectId, draft.name, draft.block, to.id), '积木');
  });

  app.delete<{ Params: { id: string } }>('/api/my-blocks/:id', async (req, reply) => {
    if (!previewOpen()) return reply.code(409).send({ error: '还没有开放' });
    return store.definitions.deleteBlock(req.params.id) ? { ok: true } : missing(reply, '积木');
  });

  /** Whether the test switch for pipelines in three parts is on; the page shows nothing of them otherwise. */
  app.get('/api/pipeline-preview', async () => ({ open: previewOpen() }));

  /** Which pipeline in three parts a project goes by; null: one of the old ones. */
  app.get<{ Params: { id: string } }>('/api/projects/:id/definition', async (req, reply) => {
    const project = db.getProject(req.params.id);
    if (!project) return missing(reply, '项目');
    return { definition_id: store.definitions.chosen(project)?.id ?? null };
  });

  /** null goes back to the old pipeline the project had, which was left as it was all along. */
  app.put<{ Params: { id: string }; Body: { definition_id?: unknown } }>('/api/projects/:id/definition', async (req, reply) => {
    const project = db.getProject(req.params.id);
    if (!project) return missing(reply, '项目');
    const wanted = req.body?.definition_id ?? null;
    if (wanted !== null) {
      if (!previewOpen()) return reply.code(409).send({ error: '拆需求前的步骤还没有开放' });
      const found = typeof wanted === 'string' ? store.definitions.get(wanted) : null;
      if (!found || (found.project_id && found.project_id !== project.id)) return missing(reply, '流水线');
      // A template may leave things open; what a project runs may not.
      const problems = validateDefinition(found);
      if (problems.length) return reply.code(400).send({ error: problems.join('；'), problems });
    }
    store.definitions.choose(project, wanted as string | null);
    announce(project.id);
    return { definition_id: wanted };
  });

  app.get<{ Params: { id: string } }>('/api/projects/:id/suggested-commands', async (req, reply) => {
    const project = db.getProject(req.params.id);
    if (!project) return missing(reply, '项目');
    try { return await suggestCommands(engine.exec(project), project.cwd); }
    catch (err) { return reply.code(502).send({ error: err instanceof Error ? err.message : '读不到项目文件' }); }
  });

  // ---- Pipelines written by a model, templates, and trying commands out ----

  /** Costs tokens, so only ever after a click. Opens a chat for it, or asks in the one that was named. */
  app.post<{ Params: { id: string }; Body: Partial<PipelineAssistRequest> }>('/api/projects/:id/pipelines/assist', async (req, reply) => {
    const project = db.getProject(req.params.id);
    if (!project) return missing(reply, '项目');
    const b = req.body ?? {};
    const text = typeof b.text === 'string' ? b.text.slice(0, 4000) : '';
    let definition: PipelineAssistRequest['definition'];
    if (b.definition !== undefined) {
      if (!previewOpen()) return reply.code(409).send({ error: '拆需求前的步骤还没有开放' });
      const parsed = definitionOf(b.definition?.draft, { opened: ALL_SETTINGS, template: true });
      if (!parsed.draft) return reply.code(400).send({ error: parsed.problems.join('；'), problems: parsed.problems });
      definition = { draft: parsed.draft, ...(typeof b.definition.id === 'string' && b.definition.id ? { id: b.definition.id } : {}) };
    }
    if (b.agent_cli !== undefined && !FLOW_AGENTS.includes(b.agent_cli as AgentCli)) return reply.code(400).send({ error: '这个引擎不能用来改流水线' });
    const draft = b.draft ? draftOf(b.draft) : undefined;
    if (draft === null) return reply.code(400).send({ error: '流水线的内容不完整' });
    try {
      const session_id = await assist(ctx, project, { ...b, text, draft, definition }, async (payload) => {
        const res = await app.inject({ method: 'POST', url: '/api/sessions', payload });
        const body = res.json() as { session?: { id: string }; error?: string };
        if (!body.session) throw new Error(body.error ?? '没能打开对话');
        return body.session.id;
      });
      return reply.code(202).send({ session_id });
    } catch (err) { return failed(reply, err); }
  });

  app.post<{ Params: { id: string }; Body: { need_id?: string; keep?: unknown; use?: number | null; commands?: boolean } }>('/api/projects/:id/pipelines/apply', async (req, reply) => {
    const project = db.getProject(req.params.id);
    if (!project) return missing(reply, '项目');
    const { need_id, keep, use, commands } = req.body ?? {};
    try {
      const done = applyProposal(ctx, project, String(need_id ?? ''), {
        keep: Array.isArray(keep) ? keep.filter((x): x is number => Number.isInteger(x)) : [], use: Number.isInteger(use) ? use! : null, commands: commands === true });
      return { ...done, project: db.getProject(project.id) };
    } catch (err) { return failed(reply, err); } finally { announce(project.id); }
  });

  app.post<{ Params: { id: string } }>('/api/pipelines/:id/share', async (req, reply) => {
    const old = store.getPipeline(req.params.id);
    if (!old) return missing(reply, '流水线');
    const made = shareTemplate(ctx, old);
    announce(null);
    return reply.code(201).send(made);
  });

  /** A project works with its own copy, so that a change to the template does not reach into what is running. */
  app.post<{ Params: { id: string }; Body: { project_id?: string } }>('/api/pipelines/:id/use', async (req, reply) => {
    const template = store.getPipeline(req.params.id); const project = db.getProject(String(req.body?.project_id ?? ''));
    if (!template || !isTemplate(template)) return missing(reply, '模板');
    if (!project) return missing(reply, '项目');
    try { return { ...await useTemplate(ctx, project, template), project: db.getProject(project.id) }; } catch (err) { return failed(reply, err); } finally { announce(project.id); }
  });

  app.get<{ Params: { id: string } }>('/api/projects/:id/pipeline-extras', async (req, reply) => {
    const project = db.getProject(req.params.id);
    if (!project) return missing(reply, '项目');
    return { ...trialOf(engine, project.id), news: templateNews(ctx, project.id), asking: askingNow(ctx, project.id) };
  });

  app.post<{ Params: { id: string }; Body: { pipeline_id?: string } }>('/api/projects/:id/template-seen', async (req, reply) => {
    if (!db.getProject(req.params.id)) return missing(reply, '项目');
    seenTemplate(ctx, req.params.id, String(req.body?.pipeline_id ?? ''));
    return { ok: true };
  });

  app.post<{ Params: { id: string }; Body: { commands?: unknown } }>('/api/projects/:id/trial', async (req, reply) => {
    const project = db.getProject(req.params.id);
    if (!project) return missing(reply, '项目');
    const list = (Array.isArray(req.body?.commands) ? req.body.commands : []) as Array<{ command?: unknown; label?: unknown }>;
    const commands = list.flatMap((x) => (typeof x?.command === 'string' && x.command.trim() ? [{ command: x.command.trim().slice(0, 2000), label: typeof x.label === 'string' ? x.label.slice(0, 60) : x.command.slice(0, 60) }] : []));
    try { return reply.code(202).send(startTrial(engine, project, commands)); } catch (err) { return failed(reply, err); }
  });

  /** The user does not want to wait for the quota this time. */
  app.post<{ Params: { id: string } }>('/api/projects/:id/quota-go', async (req, reply) => {
    const project = db.getProject(req.params.id);
    if (!project) return missing(reply, '项目');
    engine.ignoreQuota(project);
    return { ok: true };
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
