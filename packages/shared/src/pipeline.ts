// ============================================================================
// Pipelines: two ordered lists of blocks, stored as data. Every lane walks the
// first list on its own; the whole train walks the second one once.
// ============================================================================

import type { LaneEffort, LaneModelChoice } from './lane-model.js';
import type { WorkflowTemplate } from './types.js';

export type BlockKind =
  | 'discuss' | 'prepare' | 'develop' | 'check' | 'review' | 'open_pr' | 'merge' | 'confirm' | 'release' | 'custom';

export interface PipelineBlock {
  kind: BlockKind;
  on: boolean;
  /** custom: tells it apart from the others and ties its runs to it, also after it was moved or renamed. */
  id?: string;
  /** custom: what the user calls it. */
  name?: string;
  /** prepare: install command. check: extra command. release: publish command. custom: the command itself. */
  command?: string;
  /** develop / review: who does it. "same" is the chat's own agent. */
  agent?: 'same' | 'claude' | 'codex';
  /** develop, in Claude chats: the model and effort of the subagent that builds a lane. Left out: as the project has it. discuss: those of Claude's side. */
  model?: LaneModelChoice;
  effort?: LaneEffort;
  /** discuss: Codex's side; left out, as its own settings have it. */
  codexModel?: string;
  codexEffort?: LaneEffort;
  /** discuss: how often each side speaks at most; DEFAULT_ROUNDS when left out. */
  rounds?: number;
  /** discuss: false goes on with the plan without asking. */
  ask?: false;
  /** continue: written down as failed, but nothing waits for it. Custom steps and reviews only. */
  onFail?: 'fix_once' | 'stop' | 'continue';
  /** With fix_once: how often it is sent back before a person is asked; 1 when left out. */
  fixes?: number;
  /** check / custom: run again this often before it counts as failed. Costs no tokens. */
  retry?: number;
  /** custom: minutes before it is ended; 120 when left out. */
  timeoutMin?: number;
  /** custom / review: only when the change touches a file that matches. "!" in front leaves files out. */
  paths?: string[];
  /** discuss / develop / review: what to mind, in the user's words; goes along with the request. */
  prompt?: string;
  /** open_pr: labels to put on the pull request at GitHub. */
  labels?: string[];
}

export interface Pipeline {
  id: string;
  /** null for the ones that ship with Relay; those cannot be edited, only copied. */
  project_id: string | null;
  name: string;
  description: string;
  /** The steps before requirements are split; empty: a message is split at once. */
  plan: PlanCell[];
  lane: PipelineBlock[];
  train: PipelineBlock[];
  created_at: number;
  updated_at: number;
}

/** plan left out when saving over one: it stays as it is. */
export type PipelineDraft = Pick<Pipeline, 'name' | 'lane' | 'train'> & { description?: string; plan?: PlanCell[] };

/** What the editor and the timeline show for each block. */
export const BLOCK_INFO: Record<BlockKind, { label: string; hint: string; tokens: 'no' | 'yes' | 'conflict' }> = {
  discuss: { label: '讨论计划', hint: '拆需求之前，Claude 和 Codex 各出方案、互相挑错，写成一份计划', tokens: 'yes' },
  prepare: { label: '准备', hint: '从最新的班车分支建工作树，跑安装命令', tokens: 'no' },
  develop: { label: '开发', hint: '完成需求，每项一个提交', tokens: 'yes' },
  check: { label: '检查', hint: '跑项目的检查命令，看退出码', tokens: 'no' },
  review: { label: '审查', hint: '让另一个 agent 看改动、列出问题', tokens: 'yes' },
  open_pr: { label: '开 PR', hint: '在本地记一份，有 GitHub 就同步过去', tokens: 'no' },
  merge: { label: '合并', hint: '先试合并重新检查，通过才推进', tokens: 'conflict' },
  confirm: { label: '确认', hint: '停下来等你点一次', tokens: 'no' },
  release: { label: '发布', hint: '在干净的工作树里跑项目的发布命令', tokens: 'no' },
  custom: { label: '自定义步骤', hint: '跑一条你写的命令，退出码为 0 才算通过', tokens: 'no' },
};

/** What a block is called: a custom one by the name its owner gave it. */
export const blockLabel = (b: Pick<PipelineBlock, 'kind' | 'name'>): string => (b.kind === 'custom' && b.name?.trim()) || BLOCK_INFO[b.kind].label;

export const PIPELINE_LIMITS = { rounds: 5, fixes: 5, retry: 5, timeoutMin: 24 * 60, paths: 20, prompt: 2000 } as const;
export const DEFAULT_TIMEOUT_MIN = 120;
export const DEFAULT_ROUNDS = 3;
export const isCodexModel = (x: unknown): x is string => typeof x === 'string' && /^[a-z0-9][a-z0-9._-]{0,79}$/i.test(x);
/** The steps a lane itself walks through: talking the plan over happens once, before there are lanes. */
export const laneSteps = (blocks: PipelineBlock[]): PipelineBlock[] => blocks.filter((x) => x.on && x.kind !== 'discuss');
/** The step that has the plan talked over, when the pipeline has one. */
export const discussStep = (p: Pick<Pipeline, 'lane'> | null | undefined): PipelineBlock | undefined => p?.lane.find((x) => x.on && x.kind === 'discuss');
export const mayContinue = (kind: BlockKind): boolean => kind === 'custom' || kind === 'review';

function globPattern(glob: string): RegExp {
  let g = glob.trim().replace(/^\.?\//, '');
  if (g.endsWith('/')) g += '**';
  // Without a folder it means the file's name, wherever it is.
  if (!g.includes('/')) g = `**/${g}`;
  let out = ''; let depth = 0;
  for (let i = 0; i < g.length; i += 1) {
    const c = g[i];
    if (c === '*' && g[i + 1] === '*') {
      if (g[i + 2] === '/') { out += '(?:.*/)?'; i += 2; } else { out += '.*'; i += 1; }
    } else if (c === '*') out += '[^/]*';
    else if (c === '?') out += '[^/]';
    else if (c === '{' && g.indexOf('}', i) > 0) { out += '(?:'; depth += 1; }
    else if (c === '}' && depth) { out += ')'; depth -= 1; }
    else if (c === ',' && depth) out += '|';
    else out += c.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');
  }
  return new RegExp(`^${out}$`);
}

/** Whether any of the files is meant by these patterns. Only "!" patterns: everything else is meant. */
export function touches(files: string[], patterns: string[]): boolean {
  const out = patterns.filter((x) => x.startsWith('!')).map((x) => globPattern(x.slice(1)));
  const on = patterns.filter((x) => !x.startsWith('!')).map(globPattern);
  return files.some((f) => (!on.length || on.some((x) => x.test(f))) && !out.some((x) => x.test(f)));
}

/** Whether a run belongs to this block. Custom steps share a kind, so they are told apart by id. */
export const isRunOf = (run: { block: BlockKind | null; block_id?: string | null }, b: Pick<PipelineBlock, 'kind' | 'id'>): boolean =>
  run.block === b.kind && (b.kind !== 'custom' || (run.block_id ?? null) === (b.id ?? null));

const b = (kind: BlockKind, extra: Partial<PipelineBlock> = {}): PipelineBlock => ({
  kind, on: true,
  ...(kind === 'check' || kind === 'review' || kind === 'merge' ? { onFail: 'fix_once' as const } : {}),
  ...(kind === 'develop' ? { agent: 'same' as const } : {}),
  ...(kind === 'discuss' ? { model: 'opus' as const, effort: 'high' as const } : {}),
  ...extra,
});

export const BUILTIN_PIPELINES: Pipeline[] = [
  {
    id: 'builtin:train', name: '班车', description: '每条 lane 一个 PR，攒成一趟车，确认后合进主干并发布',
    lane: [b('prepare'), b('develop'), b('check'), b('open_pr'), b('merge')],
    train: [b('check'), b('confirm'), b('merge'), b('release')],
  },
  {
    id: 'builtin:discuss', name: '先讨论再做', description: '独立的 Claude 和 Codex 先讨论出一份计划，你点头后再拆需求，之后和班车一样',
    lane: [b('discuss'), b('prepare'), b('develop'), b('check'), b('open_pr'), b('merge')],
    train: [b('check'), b('confirm'), b('merge'), b('release')],
  },
  {
    id: 'builtin:direct_pr', name: '独立 PR', description: '每条 lane 开一个 PR，由你自己合并',
    lane: [b('prepare'), b('develop'), b('check'), b('open_pr')], train: [],
  },
  {
    id: 'builtin:project_train', name: '项目自带班车', description: '开好带标签的 PR，确认后运行项目自己的发布脚本，由它合并',
    lane: [b('prepare'), b('develop'), b('check'), b('open_pr', { labels: ['train'] })],
    train: [b('confirm'), b('release')],
  },
  {
    id: 'builtin:changes_only', name: '只改不发', description: '改完并检查，留在工作树里等你看',
    lane: [b('prepare'), b('develop'), b('check')], train: [],
  },
].map((p) => ({ plan: [] as PlanCell[], ...p, project_id: null, created_at: 0, updated_at: 0 }));

export function pipelineIdForTemplate(template: WorkflowTemplate): string {
  return template === 'custom' ? 'builtin:changes_only' : `builtin:${template}`;
}

const LANE_KINDS = new Set<BlockKind>(['prepare', 'develop', 'check', 'review', 'open_pr', 'merge', 'custom']);
const TRAIN_KINDS = new Set<BlockKind>(['check', 'review', 'confirm', 'merge', 'release', 'custom']);

/** Reasons a pipeline cannot be saved, in plain words. Empty when it is fine. */
export function validatePipeline(p: Pick<Pipeline, 'name' | 'lane' | 'train'>, /** A template may leave commands open. */ template = false): string[] {
  const problems: string[] = [];
  const lane = laneSteps(p.lane).map((x) => x.kind);
  const talks = p.lane.filter((x) => x.on).flatMap((x, i) => (x.kind === 'discuss' ? [i] : []));
  const train = p.train.filter((x) => x.on).map((x) => x.kind);
  const say = (kind: BlockKind) => `「${BLOCK_INFO[kind].label}」`;
  if (!p.name.trim()) problems.push('给流水线起个名字');
  if (talks.length > 1) problems.push('「讨论计划」只能有一个');
  if (talks.some((i) => i > 0)) problems.push('「讨论计划」要放在最前面');
  for (const kind of lane) if (!LANE_KINDS.has(kind)) problems.push(`${say(kind)}只能放在整趟班车里`);
  for (const kind of train) if (!TRAIN_KINDS.has(kind)) problems.push(`${say(kind)}只能放在每条 lane 里`);
  if (lane.filter((k) => k === 'develop').length !== 1) problems.push('每条 lane 要有且只有一个「开发」');
  if (lane[0] !== 'prepare') problems.push('每条 lane 要从「准备」开始');
  for (const kind of ['prepare', 'open_pr', 'merge'] as const) {
    if (lane.filter((k) => k === kind).length > 1) problems.push(`每条 lane 只能有一个${say(kind)}`);
  }
  for (const kind of ['confirm', 'merge', 'release'] as const) {
    if (train.filter((k) => k === kind).length > 1) problems.push(`整趟班车只能有一个${say(kind)}`);
  }
  const develop = lane.indexOf('develop');
  for (const kind of ['check', 'review', 'open_pr', 'merge'] as const) {
    const at = lane.indexOf(kind);
    if (at >= 0 && at < develop) problems.push(`${say(kind)}要放在「开发」后面`);
  }
  const laneMerge = lane.indexOf('merge');
  if (laneMerge >= 0 && !lane.slice(0, laneMerge).includes('check')) problems.push('「合并」前面要有「检查」');
  if (laneMerge >= 0 && laneMerge !== lane.length - 1) problems.push('「合并」要放在每条 lane 的最后');
  if (train.includes('merge') && laneMerge < 0) problems.push('整趟班车要「合并」，每条 lane 就得先「合并」上车');
  if (laneMerge >= 0 && !train.includes('merge')) problems.push('每条 lane 合并上车后，整趟班车也要有「合并」才能进主干');
  const release = train.indexOf('release');
  if (release >= 0 && release !== train.length - 1) problems.push(train.slice(release).includes('custom') ? '「发布」要放在最后，发布之后要跑的写进发布命令里' : '「发布」要放在最后');
  const confirm = train.indexOf('confirm');
  if (confirm >= 0 && train.some((k, i) => i < confirm && (k === 'merge' || k === 'release'))) {
    problems.push('「确认」要放在「合并」和「发布」前面');
  }
  problems.push(...customProblems(p.lane.filter((x) => x.on), p.train.filter((x) => x.on), template));
  // Without a merge of its own, the project's script lands the pull requests.
  if (release >= 0 && !train.includes('merge') && !lane.includes('open_pr')) {
    problems.push('由项目脚本合并时，每条 lane 要先「开 PR」');
  }
  return [...new Set(problems)];
}

function customProblems(lane: PipelineBlock[], train: PipelineBlock[], template: boolean): string[] {
  const problems: string[] = [];
  for (const x of [...lane, ...train]) if (x.onFail === 'continue' && !mayContinue(x.kind)) problems.push(`「${blockLabel(x)}」没通过时不能照样往下走`);
  const custom = [...lane, ...train].filter((x) => x.kind === 'custom');
  if (custom.some((x) => !x.name?.trim())) problems.push('给自定义步骤起个名字');
  if (!template) for (const x of custom) if (!x.command?.trim()) problems.push(`「${blockLabel(x)}」还没有写命令`);
  const names = custom.map((x) => x.name?.trim()).filter(Boolean);
  for (const name of new Set(names.filter((x, i) => names.indexOf(x) !== i))) problems.push(`有两个步骤都叫「${name}」，换个名字才分得清`);
  const develop = lane.findIndex((x) => x.kind === 'develop');
  for (const [i, x] of lane.entries()) {
    if (x.kind === 'custom' && i < develop) problems.push(`「${blockLabel(x)}」要放在「开发」后面：这时还没有改动，安装之类的准备写进「准备」`);
  }
  const merge = train.findIndex((x) => x.kind === 'merge');
  for (const [i, x] of train.entries()) {
    if (x.kind !== 'custom' || x.onFail !== 'fix_once') continue;
    if (merge < 0) problems.push(`「${blockLabel(x)}」不能设成发回去修：整趟班车不由 Saidone 合并，修好的改动上不了车`);
    else if (i > merge) problems.push(`「${blockLabel(x)}」不能设成发回去修：它在「合并」后面，改动已经进了主干，只能停下来`);
  }
  return problems;
}

/** Something worth knowing before, or after, it happens. warn: may surprise you. */
export interface Caution {
  level: 'warn' | 'info';
  text: string;
}

/** What this pipeline will do that its owner may not expect. */
export function pipelineCautions(
  p: Pick<Pipeline, 'lane' | 'train'>,
  project: { hasChecks: boolean; releaseCmd?: string | null; branch: string; /** Leaves by the timetable. */ timed?: boolean },
): Caution[] {
  const lane = p.lane.filter((x) => x.on);
  const train = p.train.filter((x) => x.on);
  const out: Caution[] = [];
  const has = (list: PipelineBlock[], kind: BlockKind) => list.some((x) => x.kind === kind);
  const talk = discussStep(p);
  if (talk) out.push({ level: 'info', text: `每批需求先讨论一次计划，最多 ${talk.rounds ?? DEFAULT_ROUNDS} 轮，Claude 和 Codex 的额度都会用。只在 Claude 对话里进行，从需求池直接开始的不讨论` });
  const release = train.find((x) => x.kind === 'release');
  const command = release && (release.command?.trim() || project.releaseCmd?.trim());

  if (!has(lane, 'check')) out.push({ level: 'warn', text: '没有「检查」，改动不会被检查' });
  else if (!project.hasChecks && !lane.some((x) => x.kind === 'check' && x.command?.trim())) {
    out.push({ level: 'warn', text: '没有配置检查命令，改动会标成「未检查」' });
  }
  if (!has(train, 'confirm') && (has(train, 'merge') || command)) {
    const custom = train.filter((x) => x.kind === 'custom').map((x) => `跑「${blockLabel(x)}」`);
    const what = [...custom, has(train, 'merge') && `合进 ${project.branch}`, command && '运行发布命令'].filter(Boolean).join(' 并');
    out.push({ level: 'warn', text: `没有「确认」，${project.timed ? '到了发车时间' : '全部上车后'}会自动${what}，不会先问你` });
  }
  const confirm = train.findIndex((x) => x.kind === 'confirm');
  const early = train.slice(0, Math.max(0, confirm)).filter((x) => x.kind === 'custom');
  if (early.length) out.push({ level: 'info', text: `${early.map((x) => `「${blockLabel(x)}」`).join('、')}在「确认」前面，全部上车后就会自动跑` });
  if (release && !command) out.push(has(train, 'merge')
    ? { level: 'info', text: `没有配置发布命令，走到「发布」会跳过，只合进 ${project.branch}` }
    : { level: 'warn', text: `没有配置发布命令，这条流水线自己也不「合并」，PR 开好后要由你合进 ${project.branch}` });
  if (!train.length) {
    out.push({ level: 'info', text: has(lane, 'open_pr') ? 'PR 开好后由你合并' : `改完留在工作树里，由你合并；合进 ${project.branch} 后 Saidone 会认出来并收尾` });
  }
  return out;
}

// ============================================================================
// The three parts of a pipeline: before the split, every lane, the whole
// train. Only the first part can do things side by side, one level deep.
// The rules here are the only copy; the editor and the server both use them.
// ============================================================================

/** The blocks of the part before requirements are split. */
export type PlanKind = 'ask' | 'wait' | 'split';

export const PLAN_INFO: Record<PlanKind, { label: string; hint: string; tokens: 'no' | 'yes' }> = {
  ask: { label: '让 AI 做一件事', hint: '按你写的要求做一件事，交一份结果', tokens: 'yes' },
  wait: { label: '停下来等我', hint: '停下来等你点一次', tokens: 'no' },
  split: { label: '拆成需求', hint: '按前面的结果拆成需求，交给每条 lane', tokens: 'yes' },
};

/** Who does a step of the plan, and how. */
export type PlanWorker = Pick<PipelineBlock, 'agent' | 'model' | 'effort' | 'codexModel' | 'codexEffort' | 'prompt'>;

export interface PlanStep extends PlanWorker {
  /** Stays the same when the step is moved or renamed. */
  id: string;
  kind: PlanKind;
  on: boolean;
  name?: string;
}

/** Brings the results of a group together; a step of its own, so that it can be run again alone. */
export interface PlanGather extends PlanWorker {
  id: string;
  /** What the gathered result is called. */
  name?: string;
}

/** Steps done side by side. It holds steps only: there are no groups in groups. */
export interface PlanGroup {
  id: string;
  kind: 'group';
  on: boolean;
  steps: PlanStep[];
  gather: PlanGather;
}

/** One place in the order before the split. */
export type PlanCell = PlanStep | PlanGroup;

export interface DefinitionContent {
  plan: PlanCell[];
  lane: PipelineBlock[];
  train: PipelineBlock[];
}

export type DefinitionDraft = DefinitionContent & { name: string; description?: string };

export const PLAN_LIMITS = { cells: 30, parallel: 4 } as const;
/** What may stand in a group. The others wait for a person or change what comes after. */
export const PARALLEL_KINDS: readonly PlanKind[] = ['ask'];

export const isPlanKind = (x: unknown): x is PlanKind => typeof x === 'string' && Object.hasOwn(PLAN_INFO, x);
const isBlockKind = (x: unknown): x is BlockKind => typeof x === 'string' && Object.hasOwn(BLOCK_INFO, x);

/** What any block or group is called, also one that stands where it must not. */
export function cellLabel(x: { kind?: unknown; name?: unknown }): string {
  if (x.kind === 'group') return '同时做';
  if (x.kind === 'gather') return '汇总';
  if (isPlanKind(x.kind)) return (typeof x.name === 'string' && x.name.trim()) || PLAN_INFO[x.kind].label;
  if (isBlockKind(x.kind)) return blockLabel({ kind: x.kind, name: typeof x.name === 'string' ? x.name : undefined });
  return String(x.kind);
}

/** The settings each block, group and gathering may have. */
export const BLOCK_SETTINGS: Readonly<Record<string, readonly string[] | undefined>> = {
  discuss: ['agent', 'model', 'effort', 'codexModel', 'codexEffort', 'rounds', 'ask', 'prompt', 'onFail', 'fixes'],
  prepare: ['command', 'onFail', 'fixes'],
  develop: ['agent', 'model', 'effort', 'prompt', 'onFail', 'fixes'],
  check: ['command', 'retry', 'onFail', 'fixes'],
  review: ['agent', 'paths', 'prompt', 'onFail', 'fixes'],
  open_pr: ['labels', 'onFail', 'fixes'],
  merge: ['onFail', 'fixes'],
  confirm: ['onFail'],
  release: ['command', 'onFail', 'fixes'],
  custom: ['name', 'command', 'retry', 'timeoutMin', 'paths', 'onFail', 'fixes'],
};

const WORKER = ['agent', 'model', 'effort', 'codexModel', 'codexEffort', 'prompt'];
export const ALL_SETTINGS: Readonly<Record<string, readonly string[] | undefined>> = {
  ...BLOCK_SETTINGS,
  ask: ['name', ...WORKER], wait: ['name', 'prompt'], split: ['name', 'prompt'],
  group: [], gather: ['name', ...WORKER],
};

const SHAPE = new Set(['kind', 'on', 'id', 'steps', 'gather']);
type Loose = Record<string, unknown>;
const isObject = (x: unknown): x is Loose => Boolean(x) && typeof x === 'object' && !Array.isArray(x);
const filled = (x: unknown) => x !== undefined && x !== null && x !== '';

/** Blocks and settings there are none of. Takes anything, as it arrived, so that nothing gets lost unnoticed. */
export function closedProblems(content: { plan?: unknown; lane?: unknown; train?: unknown }, opened = ALL_SETTINGS): string[] {
  const problems: string[] = [];
  const one = (x: unknown, kind?: string, depth = 0): void => {
    if (!isObject(x)) return;
    const k = kind ?? String(x.kind);
    const label = cellLabel({ kind: k, name: x.name });
    const settings = Object.hasOwn(opened, k) ? opened[k] : undefined;
    if (!settings) problems.push(`「${label}」不认识，存不了`);
    else for (const key of Object.keys(x)) {
      if (!SHAPE.has(key) && filled(x[key]) && !settings.includes(key)) problems.push(`「${label}」的设置「${key}」不认识`);
    }
    // Groups do not nest; one level further is enough to say what is in there.
    if (depth > 1) return;
    if (x.steps !== undefined) {
      if (k !== 'group') problems.push(`「${label}」的设置「steps」不认识`);
      else if (Array.isArray(x.steps)) x.steps.forEach((s) => one(s, undefined, depth + 1));
    }
    if (x.gather !== undefined) {
      if (k !== 'group') problems.push(`「${label}」的设置「gather」不认识`);
      else one(x.gather, 'gather', depth + 1);
    }
  };
  for (const list of [content.plan, content.lane, content.train]) if (Array.isArray(list)) list.forEach((x) => one(x));
  return [...new Set(problems)];
}

/** Reasons a definition cannot be saved, in plain words. Takes blocks in any place, to say why they are wrong there. */
export function validateDefinition(d: DefinitionDraft, /** A template may leave commands and requests open. */ template = false): string[] {
  const problems: string[] = [];
  type Cell = { id?: string; kind: string; on: boolean; name?: string; prompt?: string; steps?: Cell[]; gather?: { id?: string } };
  const plan = d.plan as unknown as Cell[];
  const ids: string[] = [];
  const seen = (x: { id?: string }) => { if (x.id) ids.push(x.id); };
  const asks: Cell[] = [];

  for (const cell of plan) {
    seen(cell);
    if (cell.kind === 'group') {
      const steps = cell.steps ?? [];
      for (const s of steps) {
        seen(s);
        if (s.kind === 'group') problems.push('「同时做」的组里不能再套组');
        else if (!(PARALLEL_KINDS as readonly string[]).includes(s.kind)) problems.push(`「${cellLabel(s)}」不能放进「同时做」的组里`);
      }
      if (cell.gather) seen(cell.gather);
      if (!cell.on) continue;
      const on = steps.filter((s) => s.on);
      if (on.length < 2) problems.push('「同时做」的组里至少要放两件事');
      if (on.length > PLAN_LIMITS.parallel) problems.push(`「同时做」的组里最多放 ${PLAN_LIMITS.parallel} 件事`);
      if (!cell.gather) problems.push('「同时做」的组要有「汇总」');
      const names = on.map((s) => s.name?.trim()).filter(Boolean);
      if (new Set(names).size < names.length) problems.push('「同时做」的组里名字不能重复，不然分不清是谁的结果');
      asks.push(...on.filter((s) => s.kind === 'ask'));
    } else if (!isPlanKind(cell.kind)) {
      problems.push(`「${cellLabel(cell)}」不能放在拆需求前`);
    } else if (cell.on && cell.kind === 'ask') asks.push(cell);
  }
  if (!template) for (const x of asks) if (!x.prompt?.trim()) problems.push(`「${cellLabel(x)}」还没有写要它做什么`);

  const on = plan.filter((x) => x.on);
  if (on.length) {
    const splits = on.flatMap((x, i) => (x.kind === 'split' ? [i] : []));
    if (!splits.length) problems.push('拆需求前的最后一步要是「拆成需求」');
    if (splits.length > 1) problems.push('「拆成需求」只能有一个');
    if (splits.length === 1 && splits[0] !== on.length - 1) problems.push('「拆成需求」要放在拆需求前的最后');
    if (d.lane.some((x) => x.on && x.kind === 'discuss')) problems.push('用了拆需求前的步骤，就不能再放「讨论计划」');
  }

  const rest = (list: PipelineBlock[]) => list.filter((x) => {
    seen(x);
    if (isBlockKind(x.kind)) return true;
    const kind = (x as { kind: string }).kind;
    if (kind === 'group') problems.push('「同时做」现在只能放在拆需求前');
    else if (isPlanKind(kind)) problems.push(`「${cellLabel(x)}」只能放在拆需求前`);
    else problems.push(`不认识的积木「${kind}」`);
    return false;
  });
  const lane = rest(d.lane);
  const train = rest(d.train);
  if (new Set(ids).size < ids.length) problems.push('有两块用了同一个编号');
  problems.push(...validatePipeline({ name: d.name, lane, train }, template));
  return [...new Set(problems)];
}
