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

const SHIPPING = () => ({ lane: [b('prepare'), b('develop'), b('check'), b('open_pr'), b('merge')], train: [b('check'), b('confirm'), b('merge'), b('release')] });
const look = (id: string, agent: 'claude' | 'codex', name: string, prompt: string): PlanStep => ({ id, kind: 'ask', on: true, name, agent, prompt });
const CODE = () => look('code', 'claude', '代码现状', '调研现有代码是怎么做的，哪些地方会受影响');
const READ_AND_SPLIT = (): PlanCell[] => [{ id: 'look', kind: 'wait', on: true, name: '看计划', prompt: '方案和要花的时间' }, { id: 'split', kind: 'split', on: true }];

export const BUILTIN_PIPELINES: Pipeline[] = [
  { id: 'builtin:train', name: '直接做', description: '不调研，一句话直接拆需求开工', ...SHIPPING() },
  { id: 'builtin:research', name: '先调研再做', description: '开工前先看一遍代码，写出计划给你看', plan: [CODE(), ...READ_AND_SPLIT()], ...SHIPPING() },
  {
    id: 'builtin:research_both', name: '两家同时调研再做', description: 'Claude 和 Codex 同时调研，汇总成计划给你看',
    plan: [{ id: 'both', kind: 'group' as const, on: true, steps: [CODE(), look('options', 'codex', '可选方案', '调研可选方案和别人的做法，写出各自的代价')], gather: { id: 'sum', name: '计划' } }, ...READ_AND_SPLIT()],
    ...SHIPPING(),
  },
  {
    id: 'builtin:changes_only', name: '只改不发', description: '改完并检查，留在工作树里等你看',
    lane: [b('prepare'), b('develop'), b('check')], train: [],
  },
  {
    id: 'builtin:discuss', name: '先讨论再做', description: '独立的 Claude 和 Codex 先讨论出一份计划，你点头后再拆需求，之后和「直接做」一样',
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
  // The three offered when a new one is made. None of them asks before it merges and publishes.
  {
    id: 'builtin:quick', name: '快速开发', description: '小改动：每条 lane 检查一次就合并发布，中途不停下来',
    lane: SHIPPING().lane, train: [b('merge'), b('release')],
  },
  {
    id: 'builtin:breakdown', name: '复杂需求拆解', description: '大需求：Claude 先读代码写出怎么拆，你看过才拆成需求',
    plan: [look('breakdown', 'claude', '拆解方案', '读现有代码，写出要拆成哪些小块、它们的先后依赖，以及每一块怎么算做完'), ...READ_AND_SPLIT()],
    lane: SHIPPING().lane, train: [b('check'), b('merge'), b('release')],
  },
  {
    id: 'builtin:research_split', name: '先调研再拆解', description: 'Claude 和 Codex 同时调研，汇总成计划，你看过才拆成需求',
    plan: [{ id: 'both', kind: 'group' as const, on: true, steps: [CODE(), look('options', 'codex', '可选方案', '调研可选方案和别人的做法，写出各自的代价')], gather: { id: 'sum', name: '计划' } }, ...READ_AND_SPLIT()],
    lane: SHIPPING().lane, train: [b('check'), b('merge'), b('release')],
  },
].map((p) => ({ plan: [] as PlanCell[], ...p, project_id: null, created_at: 0, updated_at: 0 }));

/** The ones offered when a new pipeline is made. */
export const TEMPLATE_IDS = ['builtin:quick', 'builtin:breakdown', 'builtin:research_split'];

export function pipelineIdForTemplate(template: WorkflowTemplate): string {
  return template === 'custom' ? 'builtin:changes_only' : `builtin:${template}`;
}

const LANE_KINDS = new Set<BlockKind>(['prepare', 'develop', 'check', 'review', 'open_pr', 'merge', 'custom']);
const TRAIN_KINDS = new Set<BlockKind>(['check', 'review', 'confirm', 'merge', 'release', 'custom']);

/**
 * A reason for not saving, and the step it is about: the part, its place in that part's list, and for a step
 * inside a group its id. Without a place it is about the whole part, without a part about the pipeline.
 */
export interface Problem { text: string; part?: 'plan' | 'lane' | 'train'; index?: number; id?: string }

const texts = (list: Problem[]): string[] => [...new Set(list.map((x) => x.text))];

/** Reasons a pipeline cannot be saved, in plain words. Empty when it is fine. */
export const validatePipeline = (p: Pick<Pipeline, 'name' | 'lane' | 'train'>, /** A template may leave commands open. */ template = false): string[] =>
  texts(blockProblems(p, template));

function blockProblems(p: Pick<Pipeline, 'name' | 'lane' | 'train'>, template: boolean): Problem[] {
  const problems: Problem[] = [];
  const on = (list: PipelineBlock[]) => list.map((x, index) => ({ x, index })).filter((e) => e.x.on);
  const lane = on(p.lane).filter((e) => e.x.kind !== 'discuss');
  const talks = on(p.lane);
  const train = on(p.train);
  const say = (kind: BlockKind) => `「${BLOCK_INFO[kind].label}」`;
  const kinds = (list: typeof lane) => list.map((e) => e.x.kind);
  const [L, T] = [kinds(lane), kinds(train)];
  /** On the step of that kind, the last one unless said; on the part when it has none. */
  const add = (part: 'lane' | 'train', text: string, kind?: BlockKind, at?: number) => {
    const list = part === 'lane' ? talks : train;
    const index = at ?? (kind ? list.filter((e) => e.x.kind === kind).at(-1)?.index : undefined);
    problems.push({ text, part, ...(index === undefined ? {} : { index }) });
  };
  if (!p.name.trim()) problems.push({ text: '给流水线起个名字' });
  const discuss = talks.flatMap((e, i) => (e.x.kind === 'discuss' ? [{ i, index: e.index }] : []));
  if (discuss.length > 1) add('lane', '「讨论计划」只能有一个', 'discuss');
  if (discuss.some((d) => d.i > 0)) add('lane', '「讨论计划」要放在最前面', 'discuss');
  for (const e of lane) if (!LANE_KINDS.has(e.x.kind)) add('lane', `${say(e.x.kind)}只能放在整趟班车里`, undefined, e.index);
  for (const e of train) if (!TRAIN_KINDS.has(e.x.kind)) add('train', `${say(e.x.kind)}只能放在每条 lane 里`, undefined, e.index);
  if (L.filter((k) => k === 'develop').length !== 1) add('lane', '每条 lane 要有且只有一个「开发」', 'develop');
  if (L[0] !== 'prepare') add('lane', '每条 lane 要从「准备」开始', 'prepare');
  for (const kind of ['prepare', 'open_pr', 'merge'] as const) {
    if (L.filter((k) => k === kind).length > 1) add('lane', `每条 lane 只能有一个${say(kind)}`, kind);
  }
  for (const kind of ['confirm', 'merge', 'release'] as const) {
    if (T.filter((k) => k === kind).length > 1) add('train', `整趟班车只能有一个${say(kind)}`, kind);
  }
  const develop = L.indexOf('develop');
  for (const kind of ['check', 'review', 'open_pr', 'merge'] as const) {
    const at = L.indexOf(kind);
    if (at >= 0 && at < develop) add('lane', `${say(kind)}要放在「开发」后面`, undefined, lane[at].index);
  }
  const laneMerge = L.indexOf('merge');
  if (laneMerge >= 0 && !L.slice(0, laneMerge).includes('check')) add('lane', '「合并」前面要有「检查」', 'merge');
  if (laneMerge >= 0 && laneMerge !== L.length - 1) add('lane', '「合并」要放在每条 lane 的最后', 'merge');
  if (T.includes('merge') && laneMerge < 0) add('train', '整趟班车要「合并」，每条 lane 就得先「合并」上车', 'merge');
  if (laneMerge >= 0 && !T.includes('merge')) add('train', '每条 lane 合并上车后，整趟班车也要有「合并」才能进主干');
  const release = T.indexOf('release');
  if (release >= 0 && release !== T.length - 1) add('train', T.slice(release).includes('custom') ? '「发布」要放在最后，发布之后要跑的写进发布命令里' : '「发布」要放在最后', 'release');
  const confirm = T.indexOf('confirm');
  if (confirm >= 0 && T.some((k, i) => i < confirm && (k === 'merge' || k === 'release'))) {
    add('train', '「确认」要放在「合并」和「发布」前面', 'confirm');
  }
  problems.push(...customProblems(talks, train, template));
  // Without a merge of its own, the project's script lands the pull requests.
  if (release >= 0 && !T.includes('merge') && !L.includes('open_pr')) {
    add('lane', '由项目脚本合并时，每条 lane 要先「开 PR」');
  }
  return problems;
}

type Placed = { x: PipelineBlock; index: number };
function customProblems(lane: Placed[], train: Placed[], template: boolean): Problem[] {
  const problems: Problem[] = [];
  const all = [...lane.map((e) => ({ ...e, part: 'lane' as const })), ...train.map((e) => ({ ...e, part: 'train' as const }))];
  const add = (e: (typeof all)[number], text: string) => problems.push({ text, part: e.part, index: e.index });
  for (const e of all) if (e.x.onFail === 'continue' && !mayContinue(e.x.kind)) add(e, `「${blockLabel(e.x)}」没通过时不能照样往下走`);
  const custom = all.filter((e) => e.x.kind === 'custom');
  for (const e of custom) if (!e.x.name?.trim()) add(e, '给自定义步骤起个名字');
  if (!template) for (const e of custom) if (!e.x.command?.trim()) add(e, `「${blockLabel(e.x)}」还没有写命令`);
  const names = custom.map((e) => e.x.name?.trim()).filter(Boolean);
  for (const name of new Set(names.filter((x, i) => names.indexOf(x) !== i))) {
    add(custom.filter((e) => e.x.name?.trim() === name).at(-1)!, `有两个步骤都叫「${name}」，换个名字才分得清`);
  }
  const develop = lane.findIndex((e) => e.x.kind === 'develop');
  for (const e of all.filter((x) => x.part === 'lane')) {
    if (e.x.kind === 'custom' && lane.findIndex((x) => x.index === e.index) < develop) add(e, `「${blockLabel(e.x)}」要放在「开发」后面：这时还没有改动，安装之类的准备写进「准备」`);
  }
  const merge = train.findIndex((e) => e.x.kind === 'merge');
  for (const [i, { x }] of train.entries()) {
    if (x.kind !== 'custom' || x.onFail !== 'fix_once') continue;
    const e = all.find((y) => y.x === x && y.part === 'train')!;
    if (merge < 0) add(e, `「${blockLabel(x)}」不能设成发回去修：整趟班车不由 Saidone 合并，修好的改动上不了车`);
    else if (i > merge) add(e, `「${blockLabel(x)}」不能设成发回去修：它在「合并」后面，改动已经进了主干，只能停下来`);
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

/** The steps of a pipeline in the order they are walked, by the names the page shows them under. */
export function outline(p: { plan?: PlanCell[]; lane: PipelineBlock[]; train: PipelineBlock[] }, /** false: the chat cannot lead a discussion. */ talks = true): Array<{ label: string; train?: boolean }> {
  const plan = (p.plan ?? []).filter((x) => x.on).flatMap((x) => (x.kind === 'group'
    ? [{ label: x.steps.filter((s) => s.on).map(cellLabel).join('＋') }, { label: x.gather.name?.trim() || '汇总' }]
    : [{ label: cellLabel(x) }]));
  return [...plan, ...p.lane.filter((x) => x.on && (talks || x.kind !== 'discuss')).map((x) => ({ label: blockLabel(x) })),
    ...p.train.filter((x) => x.on).map((x) => ({ label: blockLabel(x), train: true }))];
}

/** One line: the order of the steps, which are done side by side, and where it stops to ask. */
export function outlineText(p: { plan?: PlanCell[]; lane: PipelineBlock[]; train: PipelineBlock[] }): string {
  const beside = new Set((p.plan ?? []).flatMap((x) => (x.on && x.kind === 'group' ? [x.steps.filter((s) => s.on).map(cellLabel).join('＋')] : [])));
  const order = outline(p).map((x) => (beside.has(x.label) ? `${x.label}（同时做）` : x.label)).join(' → ');
  const stops = [
    ...(p.plan ?? []).filter((x) => x.on && x.kind === 'wait').map(cellLabel),
    ...p.lane.filter((x) => x.on && x.kind === 'discuss' && x.ask !== false).map(() => '看计划'),
    ...p.train.filter((x) => x.on && x.kind === 'confirm').map(() => '上线前确认'),
  ];
  return `${order}。${stops.length ? `会停下来问你：${stops.join('、')}` : '不会停下来问你'}`;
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

/** Reasons a pipeline with all three parts cannot be saved. Takes blocks in any place, to say why they are wrong there. */
export const validateDefinition = (d: DefinitionDraft, /** A template may leave commands and requests open. */ template = false): string[] =>
  texts(definitionProblems(d, template));

/** The same, each with the step it is about. */
export function definitionProblems(d: DefinitionDraft, template = false): Problem[] {
  const problems: Problem[] = [];
  type Cell = { id?: string; kind: string; on: boolean; name?: string; prompt?: string; steps?: Cell[]; gather?: { id?: string } };
  const plan = d.plan as unknown as Cell[];
  const ids: string[] = [];
  const seen = (x: { id?: string }) => { if (x.id) ids.push(x.id); };
  const asks: Array<{ x: Cell; index: number; id?: string }> = [];

  for (const [index, cell] of plan.entries()) {
    const add = (text: string, id?: string) => problems.push({ text, part: 'plan', index, ...(id ? { id } : {}) });
    seen(cell);
    if (cell.kind === 'group') {
      const steps = cell.steps ?? [];
      for (const s of steps) {
        seen(s);
        if (s.kind === 'group') add('「同时做」的组里不能再套组', s.id);
        else if (!(PARALLEL_KINDS as readonly string[]).includes(s.kind)) add(`「${cellLabel(s)}」不能放进「同时做」的组里`, s.id);
      }
      if (cell.gather) seen(cell.gather);
      if (!cell.on) continue;
      const on = steps.filter((s) => s.on);
      if (on.length < 2) add('「同时做」的组里至少要放两件事');
      if (on.length > PLAN_LIMITS.parallel) add(`「同时做」的组里最多放 ${PLAN_LIMITS.parallel} 件事`);
      if (!cell.gather) add('「同时做」的组要有「汇总」');
      const names = on.map((s) => s.name?.trim()).filter(Boolean);
      if (new Set(names).size < names.length) add('「同时做」的组里名字不能重复，不然分不清是谁的结果');
      asks.push(...on.filter((s) => s.kind === 'ask').map((x) => ({ x, index, id: x.id })));
    } else if (!isPlanKind(cell.kind)) {
      add(`「${cellLabel(cell)}」不能放在拆需求前`);
    } else if (cell.on && cell.kind === 'ask') asks.push({ x: cell, index });
  }
  if (!template) for (const { x, index, id } of asks) {
    if (!x.prompt?.trim()) problems.push({ text: `「${cellLabel(x)}」还没有写要它做什么`, part: 'plan', index, ...(id ? { id } : {}) });
  }

  const on = plan.map((x, index) => ({ x, index })).filter((e) => e.x.on);
  if (on.length) {
    const splits = on.flatMap((e, i) => (e.x.kind === 'split' ? [{ i, index: e.index }] : []));
    const add = (text: string, index?: number) => problems.push({ text, part: 'plan', ...(index === undefined ? {} : { index }) });
    if (!splits.length) add('拆需求前的最后一步要是「拆成需求」');
    if (splits.length > 1) add('「拆成需求」只能有一个', splits.at(-1)!.index);
    if (splits.length === 1 && splits[0].i !== on.length - 1) add('「拆成需求」要放在拆需求前的最后', splits[0].index);
    const talk = d.lane.findIndex((x) => x.on && x.kind === 'discuss');
    if (talk >= 0) problems.push({ text: '用了拆需求前的步骤，就不能再放「讨论计划」', part: 'lane', index: talk });
  }

  const rest = (part: 'lane' | 'train', list: PipelineBlock[]) => list.map((x): PipelineBlock => {
    seen(x);
    return x;
  }).map((x, index) => {
    if (isBlockKind(x.kind)) return x;
    const kind = (x as { kind: string }).kind;
    const text = kind === 'group' ? '「同时做」现在只能放在拆需求前' : isPlanKind(kind) ? `「${cellLabel(x)}」只能放在拆需求前` : `不认识的积木「${kind}」`;
    problems.push({ text, part, index });
    // Kept in place, switched off, so that the places of the others stay what they are.
    return { kind: 'custom' as const, on: false };
  });
  const lane = rest('lane', d.lane);
  const train = rest('train', d.train);
  if (new Set(ids).size < ids.length) problems.push({ text: '有两块用了同一个编号' });
  problems.push(...blockProblems({ name: d.name, lane, train }, template));
  return problems;
}
