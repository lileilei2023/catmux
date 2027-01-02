// ============================================================================
// Conversation intake: requirements dictated in a chat -> plan -> lanes
//
// No separate orchestrator session. The conversation's own agent splits the
// requirements and runs lanes with its native subagents; Relay only parses
// fenced blocks out of its replies (pure code, no extra model call).
//
// These texts travel inside user messages, never in the system prompt, and the
// notes are constant so they do not disturb the prompt cache.
// ============================================================================

import { laneAgentName, laneHelper, type LaneEffort, type LaneHelper } from './lane-model.js';
import { DEFAULT_ROUNDS, isCodexModel, type PipelineBlock } from './pipeline.js';
import type { Run } from './flow-types.js';
import type { AgentCli, FlowItem, Session } from './types.js';

/** auto: only when the message asks for changes. train: the user chose to build. plain: just talk. */
export type FlowMode = 'auto' | 'train' | 'direct' | 'plain';

const HAND_OVER = '一条 lane 可以交给 Codex 做：给它的每一项加上 "agent":"codex"。只在用户点名要 Codex，或任务边界清楚、照标题和验收标准就能做、不需要本对话的上下文时才用；其他情况不写 agent。交给 Codex 的 lane 由 Saidone 直接派给它，你不用做也不用回报。';
/** Codex would name itself: to it, "codex" is who it is, not somebody else. */
const HAND_OVER_CODEX = '各条 lane 都由本对话来做，不用写 agent。只有用户点名要另开一个 Codex 去做时，才给那条 lane 的每一项加上 "agent":"codex"；那条 lane 由 Saidone 另外派出去，你不用做也不用回报。';

const planRules = (handOver: string) => [
  '先读必要的代码，把提到的每项需求都拆出来，不遗漏、不合并；关键信息不足先提问。然后在回复末尾输出下面的代码块并结束本轮，先不要改文件。Saidone 会建好独立工作树，再把路径发给你。',
  '```relay-plan',
  '{"items":[{"title":"需求标题","accept":["可检查的验收标准"],"lane":"A","files":["要改的文件"]}]}',
  '```',
  '互不相关的需求各放一条 lane，lane 越小越好；会改同一批文件、或有先后依赖的需求放同一条 lane。',
  handOver,
].join('\n');

const notes = (rules: string): Record<FlowMode, string> => ({
  auto: `Saidone 说明（固定文本，不是用户写的）：\n只是提问、分析或闲聊就照常回答，忽略本说明。要动手改代码时：${rules}`,
  train: `Saidone 说明（固定文本，不是用户写的）：\n用户要求动手改代码。${rules}`,
  direct: 'Saidone 说明（固定文本，不是用户写的）：\n这条消息直接做，不走流水线。要改代码就在当前目录改，在这一轮里做完并验证。不要拆需求，不要登记需求，不要输出 relay-plan 代码块；之前的拆需求说明对这条消息不适用。用户没有要求就不要提交、推送、合并或发布。本说明只管这一条消息。',
  // An earlier note stays in the conversation, so leaving this one out would not be enough.
  plain: 'Saidone 说明（固定文本，不是用户写的）：\n这条消息只聊天，照常回答。不要拆需求，不要输出 relay-plan 代码块；之前的拆需求说明对这条消息不适用。本说明只管这一条消息。',
});
const NOTES = notes(planRules(HAND_OVER));
const CODEX_NOTES = notes(planRules(HAND_OVER_CODEX));
/** For a pipeline that looks into things before it splits them: the chat only says that a change is wanted. Constant, like the others. */
const RESEARCH_NOTE = [
  'Saidone 说明（固定文本，不是用户写的）：',
  '只是提问、分析或闲聊就照常回答，忽略本说明。要动手改代码时（改动再小、你觉得能直接做，也一样）：这个项目要先调研，调研和拆需求由 Saidone 安排。你现在不要改文件，不要拆需求，不要输出 relay-plan，也不要自己去调研；之前的拆需求说明以本说明为准。只输出下面的代码块并结束本轮：',
  '```relay-brief',
  '{"task":"一段简短任务：目标、限制、提到过的相关文件"}',
  '```',
  '调研的人看不到本对话，task 要让他们单独读得懂；用户原话由 Saidone 附上，不用照抄。这是对话里的第一条消息时，task 写空字符串。',
].join('\n');

export function withResearchNote(text: string, agent: AgentCli = 'claude'): string {
  return `${text}\n\n<relay-flow>\n${RESEARCH_NOTE}${agent === 'claude' || agent === 'codex' ? `\n${RELAY_OUT_NOTE}` : ''}\n</relay-flow>`;
}

/** The chat's sign that a change is wanted, with what it wrote down of the task; null when the reply has none. */
export function parseBrief(text: string): { task: string } | null {
  const body = [...text.matchAll(/^```relay-brief[ \t]*\r?\n([\s\S]*?)^```[ \t]*$/gm)].at(-1)?.[1];
  const raw = body === undefined ? null : parseJson(body);
  return raw && typeof raw.task === 'string' ? { task: raw.task.trim().slice(0, 4000) } : null;
}

/** Sent once the person has agreed to the plan. */
export function splitText(file: string, agent: AgentCli = 'claude', mind?: string): string {
  return ['Saidone：计划已经由用户点头。现在按它拆需求。', `计划全文在这个文件里，先读它：${file}`,
    ...(mind?.trim() ? [`拆的时候注意（用户在流水线里写的）：${mind.trim()}`] : []), planRules(agent === 'codex' ? HAND_OVER_CODEX : HAND_OVER)].join('\n');
}

export const RELAY_OUT_NOTE = '要交给人看的结果请写到环境变量 RELAY_OUT 指向的目录；Saidone 会自动把里面的文件显示在「产物」。代码仍写在工作区。';

/** How a plan is talked over, as one chat is told. */
export interface DiscussBrief {
  /** Claude's side; null is the chat's own model. */
  helper: LaneHelper | null;
  codexModel?: string;
  codexEffort?: LaneEffort;
  rounds: number;
  ask: boolean;
  prompt?: string;
}

/** Only Claude chats can lead it: their subagents and `codex exec` are both followed and shown. */
export function discussBrief(block: PipelineBlock | undefined, chat: { agent_cli?: AgentCli | null; model?: string | null }): DiscussBrief | undefined {
  if (!block || (chat.agent_cli ?? 'claude') !== 'claude') return undefined;
  return {
    helper: laneHelper({ model: block.model ?? 'opus', effort: block.effort ?? 'high' }, {}, chat),
    ...(isCodexModel(block.codexModel) ? { codexModel: block.codexModel } : {}), ...(block.codexEffort ? { codexEffort: block.codexEffort } : {}),
    rounds: block.rounds ?? DEFAULT_ROUNDS, ask: block.ask !== false, ...(block.prompt ? { prompt: block.prompt } : {}),
  };
}

/** The chat leads and passes files on; neither side sees the chat, nor the other one before its own first answer. */
export function discussNote(d: DiscussBrief): string {
  const codex = `${d.codexModel ? ` -m ${d.codexModel}` : ''}${d.codexEffort ? ` -c model_reasoning_effort=${d.codexEffort}` : ''} --skip-git-repo-check`;
  return [
    '这条流水线要先讨论计划：拆需求、输出 relay-plan 之前，让一个独立的 Claude 和一个独立的 Codex 讨论出共识，写成计划文档。',
    '只有这两种情况跳过讨论，并说一句为什么：改动很小、没有可选的做法；或者这批需求已经讨论过，用户现在是同意或小改。',
    '你只主持和转达，不先给自己的方案，也不替任何一方说话。步骤：',
    '1. 读必要的代码，关键信息不足先提问。建目录 <讨论目录>＝$RELAY_OUT/讨论/<短名>（下面都写成绝对路径），把 任务.md 写进去：用户原话、目标、限制、相关文件，不写你倾向的做法。',
    `2. 第一轮，两边同时做，互相看不到对方，都要自己读代码，只出方案、不改项目文件：
   - Claude：新开一个后台子代理，描述写「讨论计划：Claude」，${d.helper ? helperArgs(d.helper, false) : '不要写 model 和 effort 参数'}。让它读 任务.md，把方案写进 <讨论目录>/claude-1.md，只回复一句话。
   - Codex：在后台运行 codex exec --json -s read-only${codex} -C <项目目录> -o <讨论目录>/codex-1.md - < <讨论目录>/任务.md，输出存到临时文件，从里面的 thread.started 取 thread_id。`,
    `3. 之后每一轮，把对方上一轮文件的路径交给原来那两位，让他们读过以后逐条写同意或不同意，理由要有代码或事实依据，不要为了凑一致而让步，再给出改好的方案，最后单独一行写「还有分歧：无」或列出分歧。结果写进 claude-2.md、codex-2.md，以此类推。
   - Claude：用 SendMessage 发给同一个子代理。
   - Codex：把要说的话写进 <讨论目录>/给codex-2.md，在项目目录里后台运行 codex exec -o <讨论目录>/codex-2.md resume --json${codex} -c 'sandbox_mode="read-only"' <thread_id> - < <讨论目录>/给codex-2.md。`,
    d.rounds > 1 ? `4. 两边都写「还有分歧：无」，而且方案确实一致，就结束；最多 ${d.rounds} 轮，第一轮也算。` : '4. 只进行第一轮，不做第 3 步，由你对照两份方案，找出一致和不一致的地方。',
    '5. 写计划文档 $RELAY_OUT/计划-<短名>.md：目标、定下来的方案、分步任务和每步的验收标准、风险、放弃了哪些做法和原因、没谈拢的地方（双方理由和你的建议）。两边都明确同意的才能叫共识。',
    `6. ${d.ask ? '用两三句话告诉用户结论和没谈拢的地方，给出文档路径，再用提问工具问：按计划开始做、先改计划，还是只要计划。用户同意做才拆需求。' : '用两三句话告诉用户结论，给出文档路径，接着拆需求。还有没谈拢的地方，就先用提问工具让用户定。'}拆的时候，每项 accept 的第一条写「按计划文档 <绝对路径> 里对应的部分做」。`,
    'Codex 用不了（没装、没登录或额度用完）就照实告诉用户，问是只用 Claude 出计划还是先停下；不要自己扮演 Codex。',
    ...(d.prompt ? [`讨论时重点考虑（写进 任务.md）：${d.prompt}`] : []),
  ].join('\n');
}
const NO_DISCUSSION = '之前说的「先讨论计划」不再需要，直接拆需求。';

/** Constant per agent, so that it does not disturb the prompt cache. `discuss`: null calls off what was said earlier. */
export function flowNote(mode: FlowMode, agent: AgentCli = 'claude', discuss?: DiscussBrief | null): string {
  return (agent === 'codex' ? CODEX_NOTES : NOTES)[mode] + (discuss ? '\n' + discussNote(discuss) : discuss === null ? '\n' + NO_DISCUSSION : '') + (agent === 'claude' || agent === 'codex' ? '\n' + RELAY_OUT_NOTE : '');
}

export function withOutputNote(text: string): string {
  if (!text.trim() || text.trimStart().startsWith('/') || text.includes(RELAY_OUT_NOTE)) return text;
  if (/<\/relay-flow>\s*$/.test(text)) return text.replace(/<\/relay-flow>\s*$/, RELAY_OUT_NOTE + '\n</relay-flow>');
  return `${text}\n\n<relay-flow>\n${RELAY_OUT_NOTE}\n</relay-flow>`;
}

/** Agents whose replies Relay reads, so that what they split can be recorded. */
export const FLOW_AGENTS: readonly AgentCli[] = ['claude', 'codex', 'agy'];
export const canPlan = (agent: AgentCli | null | undefined): boolean => FLOW_AGENTS.includes(agent ?? 'claude');

export function withFlowNote(text: string, mode: FlowMode, agent?: AgentCli, discuss?: DiscussBrief | null): string {
  return `${text}\n\n<relay-flow>\n${flowNote(mode, agent, discuss)}\n</relay-flow>`;
}

export function stripFlowNote(text: string): string {
  return text.replace(/\s*<relay-flow>[\s\S]*?<\/relay-flow>\s*$/, '');
}

/**
 * Comparison key for a message Relay sent and its echo in the CLI transcript.
 * Claude Code wraps long pastes in <pasted_content> tags and may break lines.
 */
export function messageKey(text: string): string {
  // Tags first: a long paste can be split in the middle of the note itself.
  return stripFlowNote(text.replace(/\s*<\/?pasted_content[^>]*>\s*/g, '').replace(/\s+/g, ''));
}

export interface PlannedItem {
  title: string;
  accept: string[];
  lane?: string;
  /** Files the lane expects to change, relative to the repository. */
  files?: string[];
  /** Who builds its lane; left out, the pipeline decides. */
  agent?: LaneAgent;
}

export type LaneAgent = 'claude' | 'codex';

export interface ReportedItem {
  id: number;
  status: 'done' | 'blocked';
  verify: string;
}

export type FlowBlock =
  | { kind: 'plan'; items: PlannedItem[] }
  | { kind: 'report'; items: ReportedItem[]; lane?: string };

export interface ReviewIssue { file: string; line?: number; problem: string }
export interface ReviewResult { lane?: string; issues: ReviewIssue[] }

const MAX_ITEMS = 50;
const BLOCK_RE = /^```relay-(plan|report)[ \t]*\r?\n([\s\S]*?)^```[ \t]*$/gm;
const REVIEW_RE = /^```relay-review[ \t]*\r?\n([\s\S]*?)^```[ \t]*$/gm;

function clean(value: unknown, max: number): string {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, max) : '';
}

function cleanList(value: unknown, maxLength: number, maxCount: number): string[] {
  return (Array.isArray(value) ? value : [value]).map((x) => clean(x, maxLength)).filter(Boolean).slice(0, maxCount);
}

function agentOf(value: unknown): LaneAgent | undefined {
  const name = clean(value, 20).toLowerCase();
  return name === 'codex' || name === 'claude' ? name : undefined;
}

function parseJson(body: string): Record<string, unknown> | null {
  try {
    const raw: unknown = JSON.parse(body);
    return raw && typeof raw === 'object' ? raw as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

export function parseFlowBody(kind: string, body: string): FlowBlock | null {
  const raw = parseJson(body);
  const list = raw?.items;
  if (!Array.isArray(list) || !list.length || list.length > MAX_ITEMS) return null;
  const rows = list.filter((x): x is Record<string, unknown> => !!x && typeof x === 'object');
  if (kind === 'plan') {
    const items = rows.map((x): PlannedItem => {
      const files = cleanList(x.files, 300, 30);
      return {
        title: clean(x.title, 200),
        accept: cleanList(x.accept, 400, 20),
        lane: clean(x.lane, 20) || undefined,
        ...(agentOf(x.agent) ? { agent: agentOf(x.agent) } : {}),
        ...(files.length ? { files } : {}),
      };
    }).filter((x) => x.title);
    // A malformed entry must not silently drop one of the user's requirements.
    return items.length === list.length ? { kind: 'plan', items } : null;
  }
  const items = rows.flatMap((x): ReportedItem[] => {
    const id = Number(typeof x.id === 'string' ? x.id.replace(/^#/, '') : x.id);
    if (!Number.isInteger(id) || id < 1) return [];
    return [{ id, status: x.status === 'done' ? 'done' : 'blocked', verify: clean(x.verify, 1000) }];
  });
  const lane = clean(raw?.lane, 20).replace(/^lane\s+/i, '');
  return items.length ? { kind: 'report', items, ...(lane ? { lane } : {}) } : null;
}

/** Every valid block in a reply; lanes may be reported one by one. */
export function parseFlowBlocks(text: string): FlowBlock[] {
  return [...text.matchAll(BLOCK_RE)].flatMap((m) => parseFlowBody(m[1], m[2]) ?? []);
}

/** The last valid block in a reply. */
export function parseFlowBlock(text: string): FlowBlock | null {
  return parseFlowBlocks(text).at(-1) ?? null;
}

/** null when the reviewer gave no readable verdict, which is not the same as "no issues". */
export function parseReview(text: string): ReviewResult | null {
  const body = [...text.matchAll(REVIEW_RE)].at(-1)?.[1];
  const raw = body === undefined ? null : parseJson(body);
  if (!Array.isArray(raw?.issues)) return null;
  const issues = raw.issues.slice(0, 20).map((x: Record<string, unknown> | null): ReviewIssue => {
    const line = Number(x?.line);
    return { file: clean(x?.file, 300), problem: clean(x?.problem, 600), ...(Number.isInteger(line) && line > 0 ? { line } : {}) };
  });
  const lane = clean(raw.lane, 20);
  return issues.every((x) => x.problem) ? { issues, ...(lane ? { lane } : {}) } : null;
}

export interface PlannedLane { key: string; files: string[]; items: PlannedItem[]; agent?: LaneAgent }

/**
 * Groups by the agent's own lane names. Past `max`, an item joins a lane only when they change the same files:
 * unrelated work never shares a lane, it waits for a free slot instead (see FlowEngine.flush). A lane has one
 * builder: the first one named in it. What was meant for one builder never ends up with another.
 */
export function planLanes(planned: PlannedItem[], max: number): PlannedLane[] {
  const lanes: PlannedLane[] = [];
  const keyOf = (x: PlannedItem) => x.lane?.replace(/^lane\s+/i, '') || planned[0].lane || 'A';
  const builders = new Map<string, LaneAgent>();
  for (const x of planned) if (x.agent && !builders.has(keyOf(x))) builders.set(keyOf(x), x.agent);
  for (const item of planned) {
    const key = keyOf(item);
    const agent = builders.get(key);
    let lane = lanes.find((x) => x.key === key);
    if (!lane && lanes.length >= Math.max(1, max)) {
      lane = lanes
        .filter((x) => x.agent === agent)
        .map((x) => ({ x, shared: x.files.filter((f) => item.files?.includes(f)).length }))
        .filter((x) => x.shared > 0)
        .sort((a, b) => b.shared - a.shared || a.x.items.length - b.x.items.length)[0]?.x;
    }
    if (!lane) lanes.push(lane = { key, files: [], items: [], ...(agent ? { agent } : {}) });
    lane.items.push(item);
    lane.files = [...new Set([...lane.files, ...item.files ?? []])];
  }
  return lanes;
}

// ---- Messages Relay writes into the chat ----

export interface LaneBrief {
  key: string;
  worktree: string;
  branch: string | null;
  files: string[];
  /** The agent cannot commit from its sandbox; Relay does it. */
  noCommit?: boolean;
  /** A subagent with this model builds it, also when there is only one lane. */
  helper?: LaneHelper;
  /** Extra context that is not a requirement of its own. */
  detail?: string;
  items: Array<{ number: number; title: string; accept: string[]; note?: string | null }>;
}

const LANE_RULES = [
  '只改这个工作树里的文件，不要改主目录，也不要推送、合并或发布。',
  '每项都要做完并实际验证（跑测试、构建或直接操作一遍），不要跳过测试或删断言。',
].join('\n');
const COMMIT_RULE = '每项单独提交，提交信息最后一行写 `Relay-Item: <编号>`。';
const NO_COMMIT_RULE = '不用提交，Saidone 会替你提交。';

const REPORT_RULES = [
  '```relay-report',
  '{"lane":"A","items":[{"id":1,"status":"done","verify":"运行了什么、结果如何"}]}',
  '```',
  'id 是需求编号，这条 lane 的每一项都要出现；做不了的写 "status":"blocked"，在 verify 里说明卡在哪、需要什么。',
].join('\n');

function laneSection(lane: LaneBrief): string {
  return [
    `工作树：${lane.worktree}`,
    ...(lane.branch ? [`分支：${lane.branch}`] : []),
    ...(lane.files.length ? [`要改的文件：${lane.files.join('、')}`] : []),
    ...lane.items.flatMap((x) => [`#${x.number} ${x.title}`, ...x.accept.map((a) => `   - 验收：${a}`)]),
    ...(lane.detail ? [lane.detail] : []),
    LANE_RULES + (lane.noCommit ? NO_COMMIT_RULE : COMMIT_RULE),
  ].join('\n');
}

/** lane: what builds requirements; Saidone then asks again by itself. */
function helperArgs(x: LaneHelper, lane = true): string {
  if (!x.exact) return `调用时 model 参数写 ${x.model}，effort 参数写 ${x.effort}`;
  return `调用时 subagent_type 参数写 ${laneAgentName(x.exact)}，effort 参数写 ${x.effort}，不要写 model 参数（提示没有这个类型时，不要换别的类型或型号，也不要自己做：${lane ? '也不要回报对应的项，说一句后结束本轮，Saidone 会再派一次' : '停下，把报错原样告诉用户'}）`;
}

/** Why a person cannot talk to this subagent; null when it works. */
export function canTalkTo(run: Pick<Run, 'kind' | 'external_id'>, session: Pick<Session, 'archived' | 'status' | 'runner_mode'> | null | undefined): string | null {
  if (run.kind !== 'subagent') return '只有子任务能直接对话';
  if (!session) return '它所在的对话已经不在了';
  if (session.archived) return '它所在的对话已归档，取消归档后再说';
  if (session.runner_mode !== 'native' || !run.external_id) return '这个子任务还没有编号，稍后再试';
  return session.status === 'needs_you' ? '主对话正在等你回答，先回答它再跟子任务说话' : null;
}

/** A person's words for one subagent: the chat passes them on, since only the chat can reach it. */
export function toSubtaskPrompt(run: { title: string; external_id: string | null; agent: string | null }, chatAgent: string, text: string): string {
  const how = run.agent !== 'codex' ? `用 SendMessage 发给它，to 写 ${run.external_id}`
    : chatAgent === 'codex' ? `用给子代理发消息的工具（followup_task 或 send_message）发给它，它的 thread id 是 ${run.external_id}`
    : `它是你用 codex exec 启动的：在后台运行 codex exec resume ${run.external_id} -，内容从标准输入传入，工作目录和权限参数跟上次一样；它还在运行就先等它结束`;
  return [`用户要直接跟子任务「${run.title}」说话。把 <to-subtask> 里的内容原样转给它：${how}。不要改写，不要自己去做，发完只回一句「已转达」。它回复以后也不用复述，用户会在子任务里看到。`,
    '<to-subtask>', text, '</to-subtask>'].join('\n');
}

/** Goes before what a lane is told to repair. strong: what the weaker model did not get right, the chat's own model does. */
export function viaHelper(lane: Pick<LaneBrief, 'key'>, helper: LaneHelper, strong: boolean, text: string): string {
  return [strong
    ? `lane ${lane.key} 上次没修好，这次换强一点的模型：新开一个子代理，不要写 model 和 effort 参数，它就和你用同一个模型。你自己不要改代码，把下面这段原样给它：`
    : `把下面这段交给做 lane ${lane.key} 的那个子代理接着做（用 SendMessage）；它不在了就新开一个，${helperArgs(helper)}。你自己不要改代码：`, '', text].join('\n');
}

/** Sent once the worktrees exist. Several lanes are built by subagents, and so is a single one that another model is to build. */
export function buildLanesPrompt(lanes: LaneBrief[]): string {
  const count = lanes.reduce((n, x) => n + x.items.length, 0);
  if (lanes.length === 1) {
    const { helper, key } = lanes[0];
    return [`Saidone 已登记 ${count} 项需求，现在开始做（lane ${key}）。`,
      ...(helper ? [`用一个后台子代理做，${helperArgs(helper)}，子代理描述以「lane ${key}」开头。把下面这一段原样给它，你自己不用读代码，也不要改代码：`] : []), '', laneSection(lanes[0]),
      ...(helper ? ['做完只回复每项的编号、结果和验证方式，几句话即可，不贴代码和过程。'] : []), '',
      '全部做完后输出：', REPORT_RULES].join('\n');
  }
  return [
    `Saidone 已登记 ${count} 项需求，分成 ${lanes.length} 条 lane，现在开始做。`,
    `每条 lane 用一个后台子代理同时做，${lanes[0].helper ? `${helperArgs(lanes[0].helper)}，` : ''}子代理描述以「lane 名」开头，把它那一段原样给它，不用自己先读代码。`,
    '',
    ...lanes.flatMap((x) => [`=== lane ${x.key} ===`, laneSection(x), '做完只回复每项的编号、结果和验证方式，几句话即可，不贴代码和过程。', '']),
    '哪条 lane 先做完，就先为它输出一个代码块，不用等其他 lane：', REPORT_RULES,
  ].join('\n');
}

const REPEAT_REPORT = '然后重新输出这条 lane 的 relay-report（包含全部条目）。';

/** A lane that still has open requirements: missing evidence, commit, or an interrupted turn. */
export function buildLaneContinuePrompt(lane: LaneBrief): string {
  return [
    `lane ${lane.key} 还没完成，请继续：`,
    ...lane.items.map((x) => `#${x.number} ${x.title}${x.note ? `：${x.note}` : ''}`),
    `工作树：${lane.worktree}`,
    REPEAT_REPORT,
  ].join('\n');
}

/** Everything a fix needs: what failed, in which files, and where. */
export function buildFixPrompt(lane: Pick<LaneBrief, 'key' | 'worktree' | 'noCommit'>, problem: string): string {
  return [`lane ${lane.key} ${problem}`, `工作树：${lane.worktree}`,
    `${lane.noCommit ? '修好（不用提交）' : '修好并提交'}，不要跳过测试或删断言，${REPEAT_REPORT}再次失败会停下来等人处理。`].join('\n');
}

export const REVIEW_FORMAT = [
  '只读，不要改文件，不要做大范围试验。最后输出：',
  '```relay-review',
  '{"lane":"A","issues":[{"file":"src/a.ts","line":1,"problem":"问题和原因"}]}',
  '```',
  '没有问题就让 issues 为空数组。',
].join('\n');

const REVIEW_SCOPE = [
  '最多 3 个问题，只列正常使用就会遇到的：没满足验收标准、结果算错、报错或崩溃、弄坏现有功能、安全漏洞。',
  '不要列风格、可选的改进、需求没提的功能，以及现实里几乎不会出现的极端输入。',
].join('\n');

/** With `earlier`, the second look only settles those points: a reviewer who starts over always finds something. */
export function buildReviewPrompt(lane: Pick<LaneBrief, 'key' | 'items'>, change: string, earlier: ReviewIssue[] = []): string {
  return [`审查 lane ${lane.key} 的改动。`, '需求和验收标准：',
    ...lane.items.flatMap((x) => [`#${x.number} ${x.title}`, ...x.accept.map((a) => `   - ${a}`)]),
    change,
    ...(earlier.length
      ? ['上次审查提出了下面的问题，作者已经处理。只核对它们，外加这次修改有没有弄坏别的；其他一律不列：',
        ...earlier.map((x) => `- ${x.file}${x.line ? `:${x.line}` : ''} ${x.problem}`)]
      : [REVIEW_SCOPE]),
    REVIEW_FORMAT].join('\n');
}

// ---- Requirements kept inside a task, from before they had their own table ----

export function unfinishedItems(items: FlowItem[]): FlowItem[] {
  return items.filter((x) => x.status !== 'done');
}

export function buildContinuePrompt(items: FlowItem[]): string {
  return [
    '以下需求还没有完成或没有验证结果，请继续：',
    ...unfinishedItems(items).map((x) => `#${x.id} ${x.title}`),
    '', '全部做完后输出：', REPORT_RULES,
  ].join('\n');
}

// ---- Attachments ----

export interface MessageAttachment {
  label: string;
  path: string;
  name: string;
  /** Relay's own copy, used for thumbnails. */
  url: string;
  image: boolean;
  /** A long text that was pasted into the message box. */
  pasted?: boolean;
}

/** From here on a pasted text goes along as a file instead of filling the message box. */
const PASTE_LINES = 25;
const PASTE_CHARS = 2000;
export const pastedLines = (text: string): number => text.replace(/\s+$/, '').split(/\r\n?|\n/).length;
export const isLongPaste = (text: string): boolean => text.length >= PASTE_CHARS || pastedLines(text) >= PASTE_LINES;
export const pastedName = (text: string): string => `粘贴的文本_${pastedLines(text)}行.txt`;
export const isPastedName = (name: string): boolean => /^粘贴的文本_\d+行\.txt$/.test(name);

const ATTACHMENT_RE = /^(?:\[((?:图|附件)\d+)\] )?(\/[^\n]*\/(relay-upload[.-][\w-]+)\/([^/\n]+))$/gm;

/** Split a sent message into the visible text and its labelled attachments. */
export const ATTACHMENT_MAX_COUNT = 9;
export const ATTACHMENT_MAX_BYTES = 100 * 1024 * 1024;

export function splitAttachments(text: string): { body: string; files: MessageAttachment[] } {
  const files: MessageAttachment[] = [];
  let images = 0;
  let others = 0;
  const body = text.replace(ATTACHMENT_RE, (_line, label: string | undefined, path: string, token: string, name: string) => {
    const image = /\.(png|jpe?g|gif|webp)$/i.test(name);
    const fallback = image ? `图${(images += 1)}` : `附件${(others += 1)}`;
    files.push({
      label: label ?? fallback, path, name, image, ...(isPastedName(name) ? { pasted: true } : {}),
      url: `/api/attachments/${encodeURIComponent(token)}/${encodeURIComponent(name)}`,
    });
    return '';
  });
  if (!files.length) return { body: text, files };
  return { body: body.replace(/\n*(附件（编号对应正文标记）：|请读取以下附件：)\s*$/, '').trimEnd(), files };
}
