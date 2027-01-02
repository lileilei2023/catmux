// Pipelines made or changed by a model, in a chat the user can see; and
// templates that every project may take a copy of. The model is asked once:
// what the user keeps is stored, and runs without asking anybody again.

import {
  COMMAND_KEYS, FLOW_AGENTS, STARTS, asTemplate, blockLabel, buildDefinitionPrompt, buildPipelineChangePrompt, diffPlan, parseDefinitionAnswer, buildPipelinePrompt, diffBlocks, fillTemplate, hasPipelineAnswer, isShipped, isTemplate, parsePipelineAnswer, validateDefinition, validatePipeline,
  type AgentCli, type CommandSuggestions, type CreateSessionRequest, type DefinitionDraft, type Pipeline, type PipelineAssistRequest, type PipelineBrief, type PipelineDraft, type PipelineProposal, type Project, type Session,
} from '@relay/shared';
import type { RouteContext } from '../routes/context.js';
import { suggestCommands } from './commands.js';
import { definitionOf, draftOf } from './pipeline-draft.js';
import { TaskAdmissionError } from './queue.js';
import { trialOf } from './trial.js';

const ASKED = 'pipeline_asked';
const SOURCES = 'pipeline_templates';
const MAX_ASKED = 20;
export const PROPOSAL = 'pipeline_ready';

/** What a chat was last asked, by chat. */
interface Asked { base: string | null; before: PipelineDraft | null; /** The latest question is answered. */ done?: boolean; at: number; /** Opened for pipelines, not a chat somebody works in. */ own: boolean;
  /** Asked about a pipeline in three parts. */
  definition?: { id: string | null; version: number | null };
}
type AskedBy = Record<string, Asked>;
type Sources = Record<string, { template: string; updated_at: number }>;

const plain = (p: Pipeline): PipelineDraft => ({ name: p.name, description: p.description, lane: p.lane, train: p.train });
const commandsOf = (project: Project): CommandSuggestions =>
  Object.fromEntries(COMMAND_KEYS.flatMap((k) => (project.config[k]?.trim() ? [[k, project.config[k]!.trim()]] : [])));
const askedOf = (ctx: RouteContext, projectId: string): AskedBy => ctx.db.flow.getState<AskedBy>(projectId, ASKED) ?? {};
const busy = (s: Session) => s.status === 'running' || s.status === 'needs_you';

function remember(ctx: RouteContext, projectId: string, sessionId: string, asked: Asked): void {
  const all = Object.entries({ ...askedOf(ctx, projectId), [sessionId]: asked }).sort((a, b) => b[1].at - a[1].at).slice(0, MAX_ASKED);
  ctx.db.flow.setState(projectId, ASKED, Object.fromEntries(all));
}

/** What the project was last worked on with. */
function usual(ctx: RouteContext, project: Project, agent?: AgentCli): Partial<CreateSessionRequest> {
  const last = ctx.db.listSessions({ projectId: project.id })
    .filter((x) => x.runner_mode === 'native' && (agent ? x.agent_cli === agent : FLOW_AGENTS.includes(x.agent_cli ?? 'claude')) && (x.remote_host_id ?? null) === (project.remote_host_id ?? null))
    .sort((a, b) => (b.last_active_at ?? 0) - (a.last_active_at ?? 0))[0];
  return last ? { agent_cli: last.agent_cli ?? 'claude', model: last.model, effort: last.effort, permission_mode: last.permission_mode } : agent ? { agent_cli: agent } : {};
}

function failuresOf(ctx: RouteContext, projectId: string): string[] {
  return ctx.db.flow.listRuns({ status: 'failed' }).filter((x) => x.project_id === projectId && x.kind === 'block' && ['check', 'custom', 'review', 'prepare'].includes(x.block ?? ''))
    .slice(-5).map((x) => `- ${x.title}：${(x.summary ?? '').replace(/\s+/g, ' ').slice(0, 200)}`);
}

export async function assist(ctx: RouteContext, project: Project, req: PipelineAssistRequest, open: (payload: CreateSessionRequest) => Promise<string>): Promise<string> {
  if (req.definition) return assistDefinition(ctx, project, req, req.definition, open);
  const store = ctx.db.flow;
  const base = req.pipeline_id ? store.getPipeline(req.pipeline_id) : null;
  if (req.pipeline_id && (!base || (base.project_id && base.project_id !== project.id))) throw new TaskAdmissionError('这条流水线不存在或属于别的项目', 'NO_PIPELINE', 404);
  if (base && !req.text.trim()) throw new TaskAdmissionError('说一句要改什么', 'NO_TEXT', 400);
  // With steps before the split, all three parts are shown to the model and may change.
  if (base?.plan.some((x) => x.on)) {
    const draft = { ...base, ...req.draft, plan: req.draft?.plan ?? base.plan };
    const step = req.step && draft[req.step.column]?.[req.step.index];
    if (req.step && !step) throw new TaskAdmissionError('这一步不在了，刷新后再试', 'NO_STEP', 409);
    // Asked about one step: said in words, since the model is shown all three parts.
    const text = req.step ? `只改「${req.step.column === 'lane' ? '每条 lane' : '整趟班车'}」的第 ${req.step.index + 1} 步「${blockLabel(step!)}」：${req.text}` : req.text;
    return assistDefinition(ctx, project, { ...req, text }, { id: base.id, draft }, open);
  }
  const draft = base ? req.draft ?? plain(base) : null;
  if (draft && req.step && !draft[req.step.column]?.[req.step.index]) throw new TaskAdmissionError('这一步不在了，刷新后再试', 'NO_STEP', 409);
  const asked = askedOf(ctx, project.id);
  if (askingNow(ctx, project.id).some((x) => x.base === (base?.id ?? null))) throw new TaskAdmissionError('AI 正在处理上一条要求，等它给出结果', 'ASKED', 409);

  let chat: Session | null = null;
  if (req.session_id) {
    chat = ctx.db.getSession(req.session_id);
    if (!chat || chat.project_id !== project.id || chat.archived) throw new TaskAdmissionError('这个对话不能用了', 'NO_CHAT', 409);
    if (!FLOW_AGENTS.includes(chat.agent_cli ?? 'claude')) throw new TaskAdmissionError('自定义命令的对话读不到回复，换一个对话', 'NO_CHAT', 409);
    if (busy(chat)) throw new TaskAdmissionError('对话正在忙，等它停下再改', 'BUSY', 409);
  } else if (base) {
    // The same pipeline goes on in the chat that changed it before, which still knows why.
    const agent = req.agent_cli;
    const id = Object.entries(asked).filter(([, x]) => x.own && x.base === base.id).sort((a, b) => b[1].at - a[1].at)
      .find(([x]) => { const s = ctx.db.getSession(x); return s && !s.archived && !busy(s) && (!agent || s.agent_cli === agent); })?.[0];
    chat = id ? ctx.db.getSession(id) : null;
  }
  const tried = Object.entries(trialOf(ctx.engine, project.id).tried).slice(0, 8).map(([c, r]) => `- ${c}：${r.ok ? '通过' : '没通过'}`);
  const brief: PipelineBrief = { text: req.text, commands: commandsOf(project), failures: failuresOf(ctx, project.id), tried, again: Boolean(chat && asked[chat.id]) };
  let prompt: string;
  if (draft) prompt = buildPipelineChangePrompt(brief, draft, req.step);
  else {
    const found = await suggestCommands(ctx.engine.exec(project), project.cwd).catch(() => ({}));
    prompt = buildPipelinePrompt({ ...brief, found });
  }
  const note: Asked = { base: base?.id ?? null, before: draft, at: Date.now(), own: !req.session_id };
  if (chat) {
    remember(ctx, project.id, chat.id, { ...note, own: asked[chat.id]?.own ?? note.own });
    await ctx.deliver(chat, prompt);
    return chat.id;
  }
  const id = await open({ project_id: project.id, ...usual(ctx, project, req.agent_cli), title: base ? `改流水线：${base.name}` : '生成流水线', prompt });
  remember(ctx, project.id, id, note);
  return id;
}

/** The same asking for a pipeline in three parts: the same chats, the same card, nothing saved before it is agreed to. */
async function assistDefinition(ctx: RouteContext, project: Project, req: PipelineAssistRequest, target: NonNullable<PipelineAssistRequest['definition']>,
  open: (payload: CreateSessionRequest) => Promise<string>): Promise<string> {
  const saved = target.id ? ctx.db.flow.getPipeline(target.id) : null;
  if (target.id && (!saved || (saved.project_id && saved.project_id !== project.id))) throw new TaskAdmissionError('这条流水线不存在或属于别的项目', 'NO_PIPELINE', 404);
  if (!req.text.trim()) throw new TaskAdmissionError('说一句要改什么', 'NO_TEXT', 400);
  const base = saved?.id ?? null;
  if (askingNow(ctx, project.id).some((x) => x.base === base)) throw new TaskAdmissionError('AI 正在处理上一条要求，等它给出结果', 'ASKED', 409);
  const asked = askedOf(ctx, project.id);
  // Asked in a chat, or the chat that changed it before, which still knows why.
  let again = req.session_id ? ctx.db.getSession(req.session_id) : null;
  if (req.session_id) {
    if (!again || again.project_id !== project.id || again.archived) throw new TaskAdmissionError('这个对话不能用了', 'NO_CHAT', 409);
    if (!FLOW_AGENTS.includes(again.agent_cli ?? 'claude')) throw new TaskAdmissionError('自定义命令的对话读不到回复，换一个对话', 'NO_CHAT', 409);
    if (busy(again)) throw new TaskAdmissionError('对话正在忙，等它停下再改', 'BUSY', 409);
  } else if (base) {
    again = Object.entries(asked).filter(([, x]) => x.own && x.base === base).sort((a, b) => b[1].at - a[1].at)
      .map(([x]) => ctx.db.getSession(x)).find((s) => s && !s.archived && !busy(s) && (!req.agent_cli || s.agent_cli === req.agent_cli)) ?? null;
  }
  const prompt = buildDefinitionPrompt({ text: req.text, commands: commandsOf(project), failures: failuresOf(ctx, project.id) }, target.draft);
  const note: Asked = { base, before: target.draft as PipelineDraft, at: Date.now(), own: !req.session_id, definition: { id: saved?.id ?? null, version: saved?.updated_at ?? null } };
  if (again) {
    remember(ctx, project.id, again.id, note);
    await ctx.deliver(again, prompt);
    return again.id;
  }
  const id = await open({ project_id: project.id, ...usual(ctx, project, req.agent_cli), title: `改流水线：${target.draft.name}`, prompt });
  remember(ctx, project.id, id, note);
  return id;
}

/** A card of an earlier answer gives way to the new one. */
function offer(ctx: RouteContext, project: Project, sessionId: string, proposal: PipelineProposal, title: string): void {
  for (const old of proposalsOf(ctx, project.id).filter((x) => x.session_id === sessionId || (x.payload.proposal as PipelineProposal).base === proposal.base)) {
    const data = ctx.db.resolveNeedsYou(old.id, { decision: 'dismiss', note: '有了新的一版' }, 'dismissed');
    if (data) ctx.sse.broadcast({ type: 'needs_you', data });
  }
  const data = ctx.db.createNeedsYou({ session_id: sessionId, kind: 'blocked', title, payload: { reason: PROPOSAL, projectId: project.id, proposal } });
  ctx.sse.broadcast({ type: 'needs_you', data });
  ctx.engine.note(sessionId, '流水线放在「设置 → 流水线」等你确认，现在什么都没改。');
}

const checkDefinition = (raw: unknown, template = false) => definitionOf(raw, { template });

function readDefinition(ctx: RouteContext, project: Project, sessionId: string, asked: Asked, text: string): boolean {
  const answer = parseDefinitionAnswer(text, draftOf, checkDefinition);
  if (!answer?.pipeline) {
    ctx.engine.note(sessionId, answer ? `给出的流水线还不能用：${answer.problems.join('；')}。回一句「按这些问题改」就会重新给。` : '流水线的格式无法识别，什么都没改。请让它重新输出 relay-pipeline 代码块。', 'warn');
    return true;
  }
  const before = asked.before as unknown as DefinitionDraft;
  const next = answer.pipeline;
  remember(ctx, project.id, sessionId, { ...asked, done: true });
  if (diffPlan(before.plan, next.plan).every((x) => x.how === 'same') && (['lane', 'train'] as const).every((c) => diffBlocks(before[c], next[c]).every((x) => x.how === 'same'))) {
    ctx.engine.note(sessionId, `看过了，流水线不用改。${answer.notes.join(' ')}`.trim());
    return true;
  }
  offer(ctx, project, sessionId, { base: asked.base, before: asked.before, definition: asked.definition, commands: {}, notes: answer.notes, pipelines: [next] },
    `流水线「${before.name}」的改动，你同意才生效`);
  return true;
}

function applyDefinition(ctx: RouteContext, project: Project, proposal: PipelineProposal): string {
  const store = ctx.db.flow;
  const { why, ...next } = proposal.pipelines[0];
  const id = proposal.definition!.id;
  const old = id ? store.getPipeline(id) : null;
  if (id && !old) throw new TaskAdmissionError('这条流水线已经删除了', 'NO_PIPELINE', 409);
  if (old && old.updated_at !== proposal.definition!.version) throw new TaskAdmissionError('AI 处理期间这条流水线被改过，请重新让它改', 'CHANGED', 409);
  const shipped = Boolean(old && isShipped(old));
  const owner = old && !shipped ? old.project_id : project.id;
  const { draft, problems } = checkDefinition({ ...next, description: why }, owner === null);
  if (!draft) throw new TaskAdmissionError(problems.join('；'), 'BAD_PIPELINE', 409);
  if (old && !shipped) return store.updatePipeline(old.id, draft)!.id;
  // A new one does not take the name of another.
  const names = store.listPipelines(project.id).map((x) => x.name);
  const made = store.createPipeline(project.id, { ...draft, name: freeName(names, draft.name) }).id;
  if (old && store.pipelineFor(project).id === old.id) ctx.db.updateProject(project.id, { pipeline_id: made });
  return made;
}

/** Chats that are working on a pipeline right now. */
export const askingNow = (ctx: RouteContext, projectId: string): Array<{ session_id: string; base: string | null }> =>
  Object.entries(askedOf(ctx, projectId)).flatMap(([session_id, x]) => { const s = ctx.db.getSession(session_id); return !x.done && s && !s.archived && busy(s) ? [{ session_id, base: x.base }] : []; });

/** The answer becomes a question to the user; nothing is stored before it is answered. */
export function readProposal(ctx: RouteContext, sessionId: string, text: string): boolean {
  if (!hasPipelineAnswer(text)) return false;
  const projectId = ctx.db.getSession(sessionId)?.project_id;
  const project = projectId ? ctx.db.getProject(projectId) : null;
  const asked = projectId ? askedOf(ctx, projectId)[sessionId] : undefined;
  // Only what was asked for; the format may also come up in passing.
  if (!project || !asked) return false;
  if (asked.definition) return readDefinition(ctx, project, sessionId, asked, text);
  const answer = parsePipelineAnswer(text, draftOf);
  if (!answer || !answer.pipelines.length) {
    ctx.engine.note(sessionId, answer ? `给出的流水线还不能用：${answer.problems.join('；')}。回一句「按这些问题改」就会重新给。` : '流水线的格式无法识别，什么都没改。请让它重新输出 relay-pipeline 代码块。', 'warn');
    return true;
  }
  const now = commandsOf(project);
  const commands = Object.fromEntries(Object.entries(answer.commands).filter(([k, v]) => v !== now[k as keyof CommandSuggestions])) as CommandSuggestions;
  const pipelines = asked.base ? answer.pipelines.slice(0, 1) : answer.pipelines;
  const before = asked.before;
  remember(ctx, project.id, sessionId, { ...asked, done: true });
  if (before && !Object.keys(commands).length && (['lane', 'train'] as const).every((c) => diffBlocks(before[c], pipelines[0][c]).every((x) => x.how === 'same'))) {
    ctx.engine.note(sessionId, `看过了，流水线不用改。${answer.notes.join(' ')}`.trim());
    return true;
  }
  const proposal: PipelineProposal = { base: asked.base, before, commands, notes: [...answer.notes, ...answer.problems.map((x) => `有一条没能用上：${x}`)], pipelines };
  const title = asked.base ? `流水线「${before?.name ?? ''}」的改动，你同意才生效` : `给「${project.name}」配了 ${pipelines.length} 条流水线，选一条用`;
  offer(ctx, project, sessionId, proposal, title);
  return true;
}

const proposalsOf = (ctx: RouteContext, projectId: string) =>
  ctx.db.listNeedsYou({ status: 'pending' }).filter((x) => x.payload.reason === PROPOSAL && x.payload.projectId === projectId);

const freeName = (names: string[], base: string): string => {
  let name = base;
  for (let n = 2; names.includes(name); n += 1) name = `${base} ${n}`;
  return name;
};

/** keep: which of the new ones to store. use: which of them the project goes on with. */
export function applyProposal(ctx: RouteContext, project: Project, needId: string, pick: { keep: number[]; use: number | null; commands: boolean }): { pipeline_id: string | null } {
  const card = proposalsOf(ctx, project.id).find((x) => x.id === needId);
  if (!card) throw new TaskAdmissionError('这份结果已经处理过了', 'NO_PROPOSAL', 409);
  const store = ctx.db.flow;
  const { base, before, commands, pipelines } = card.payload.proposal as PipelineProposal;
  const names = () => store.listPipelines(project.id).map((x) => x.name);
  let id: string | null = null;
  store.atomic(() => {
    if (card.payload.proposal && (card.payload.proposal as PipelineProposal).definition) {
      id = applyDefinition(ctx, project, card.payload.proposal as PipelineProposal);
    } else if (base) {
      const old = store.getPipeline(base); const next = pipelines[0];
      if (!old) throw new TaskAdmissionError('这条流水线已经删除了', 'NO_PIPELINE', 409);
      const draft: PipelineDraft = { name: next.name, description: old.description, lane: next.lane, train: next.train, plan: old.plan };
      const own = !isShipped(old);
      const problems = validateDefinition({ ...draft, plan: old.plan }, isTemplate(old));
      if (problems.length) throw new TaskAdmissionError(problems.join('；'), 'BAD_PIPELINE', 409);
      const inUse = store.pipelineFor(project).id === old.id;
      id = own ? store.updatePipeline(old.id, draft)!.id : store.createPipeline(project.id, { ...draft, name: freeName(names(), before?.name === draft.name ? `${draft.name}（我的）` : draft.name) }).id;
      if (!own && inUse) ctx.db.updateProject(project.id, { pipeline_id: id });
    } else {
      const wanted = [...new Set([...pick.keep, ...(pick.use === null ? [] : [pick.use])])].filter((i) => pipelines[i]);
      if (!wanted.length) throw new TaskAdmissionError('至少留一条', 'NOTHING_KEPT', 400);
      for (const i of wanted) {
        const { why, ...draft } = pipelines[i];
        const made = store.createPipeline(project.id, { ...draft, description: why, name: freeName(names(), draft.name) });
        if (i === pick.use) { id = made.id; ctx.db.updateProject(project.id, { pipeline_id: made.id }); }
      }
    }
    if (pick.commands && Object.keys(commands).length) {
      const config = ctx.db.getProject(project.id)!.config;
      ctx.db.updateProject(project.id, { config: { ...config, ...commands, commandsReviewed: true } });
    }
  });
  const data = ctx.db.resolveNeedsYou(needId, { decision: 'accept' }, 'resolved');
  if (data) ctx.sse.broadcast({ type: 'needs_you', data });
  return { pipeline_id: id };
}

// ---- Templates ----

export function shareTemplate(ctx: RouteContext, from: Pipeline): Pipeline {
  const store = ctx.db.flow;
  const names = store.listPipelines().filter((x) => x.project_id === null).map((x) => x.name);
  const made = store.createPipeline(null, { ...asTemplate({ ...plain(from), plan: from.plan }), name: freeName(names, from.name.replace(/（我的）$/, '')) });
  // The one it was made from counts as a copy of it: what changes there later is news for this project too.
  if (from.project_id) remembered(ctx, from.project_id, from.id, made);
  return made;
}

function remembered(ctx: RouteContext, projectId: string, pipelineId: string, template: Pipeline): void {
  const all = ctx.db.flow.getState<Sources>(projectId, SOURCES) ?? {};
  ctx.db.flow.setState(projectId, SOURCES, { ...all, [pipelineId]: { template: template.id, updated_at: template.updated_at } });
}

/** `open` names the steps that have no command here yet; they are switched off. */
export async function useTemplate(ctx: RouteContext, project: Project, template: Pipeline): Promise<{ pipeline: Pipeline; open: string[] }> {
  const store = ctx.db.flow;
  const found: CommandSuggestions = await suggestCommands(ctx.engine.exec(project), project.cwd).catch(() => ({}));
  const own = store.listPipelines(project.id).filter((x) => x.project_id === project.id);
  const { draft, open } = fillTemplate({ ...plain(template), plan: template.plan }, own.flatMap((x) => [...x.lane, ...x.train]), { ...found, ...commandsOf(project) });
  const problems = validatePipeline(draft);
  if (problems.length) throw new Error(problems.join('；'));
  const pipeline = store.createPipeline(project.id, { ...draft, name: freeName(store.listPipelines(project.id).filter((x) => x.id !== template.id).map((x) => x.name), template.name) });
  remembered(ctx, project.id, pipeline.id, template);
  ctx.db.updateProject(project.id, { pipeline_id: pipeline.id });
  return { pipeline, open };
}

/** Pipelines of this project whose template was changed after they were made, and what it would look like here. */
export function templateNews(ctx: RouteContext, projectId: string): Record<string, { template: string; draft: PipelineDraft }> {
  const store = ctx.db.flow;
  const project = ctx.db.getProject(projectId)!;
  const out: Record<string, { template: string; draft: PipelineDraft }> = {};
  for (const [id, source] of Object.entries(store.getState<Sources>(projectId, SOURCES) ?? {})) {
    const mine = store.getPipeline(id); const template = store.getPipeline(source.template);
    if (!mine || mine.project_id !== projectId || !template || template.updated_at <= source.updated_at) continue;
    const { draft } = fillTemplate(plain(template), [...mine.lane, ...mine.train], commandsOf(project));
    out[id] = { template: template.name, draft: { ...draft, name: mine.name, description: mine.description } };
  }
  return out;
}

/** Looked at, taken over or not. */
export function seenTemplate(ctx: RouteContext, projectId: string, pipelineId: string): void {
  const source = ctx.db.flow.getState<Sources>(projectId, SOURCES)?.[pipelineId];
  const template = source && ctx.db.flow.getPipeline(source.template);
  if (template) remembered(ctx, projectId, pipelineId, template);
}

