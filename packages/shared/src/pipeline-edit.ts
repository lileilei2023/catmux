import {
  BUILTIN_PIPELINES, PARALLEL_KINDS, mayContinue, validateDefinition,
  type BlockKind, type DefinitionContent, type DefinitionDraft, type PipelineBlock, type Pipeline, type PlanCell, type PlanGroup, type PlanKind, type PlanStep,
} from './pipeline.js';

export type Column = 'lane' | 'train';

/** What may stand in each column, in the order it normally runs. */
export const COLUMN_KINDS: Record<Column, BlockKind[]> = {
  lane: ['discuss', 'prepare', 'develop', 'check', 'review', 'custom', 'open_pr', 'merge'],
  train: ['check', 'review', 'custom', 'confirm', 'merge', 'release'],
};
const REPEATS = new Set<BlockKind>(['check', 'review', 'custom']);

export const canAdd = (column: Column, blocks: PipelineBlock[], kind: BlockKind) =>
  COLUMN_KINDS[column].includes(kind) && (REPEATS.has(kind) || !blocks.some(b => b.kind === kind));

const newCellId = () => Math.random().toString(36).slice(2, 10);

export const newPlanStep = (kind: PlanKind): PlanStep => ({ id: newCellId(), kind, on: true, ...(kind === 'ask' ? { name: '' } : {}) });

export const newPlanGroup = (steps: PlanStep[]): PlanGroup => ({ id: newCellId(), kind: 'group', on: true, steps, gather: { id: newCellId() } });

/** Gives every block and group that has none a number of its own; those that have one keep it. */
export function withIds<T extends DefinitionContent>(d: T, make: () => string = newCellId): T {
  const own = <X extends { id?: string }>(x: X): X & { id: string } => ({ ...x, id: x.id || make() });
  const cell = (x: PlanCell): PlanCell => (x.kind === 'group' ? { ...own(x), steps: x.steps.map(own), gather: own(x.gather) } : own(x));
  return { ...d, plan: d.plan.map(cell), lane: d.lane.map(own), train: d.train.map(own) };
}

export function newBlock(kind: BlockKind): PipelineBlock {
  return {
    kind, on: true,
    ...(kind === 'discuss' ? { model: 'opus' as const, effort: 'high' as const } : {}),
    ...(kind === 'develop' ? { agent: 'same' as const } : {}),
    ...(kind === 'review' ? { agent: 'codex' as const } : {}),
    ...(kind === 'custom' ? { id: newCellId(), name: '', onFail: 'stop' as const } : {}),
    ...(kind === 'check' || kind === 'review' || kind === 'merge' ? { onFail: 'fix_once' as const } : {}),
  };
}

/** Puts a new block where it normally belongs, so that adding one does not break the order. */
export function addBlock(column: Column, blocks: PipelineBlock[], kind: BlockKind): PipelineBlock[] {
  const rank = (k: BlockKind) => COLUMN_KINDS[column].indexOf(k);
  const after = blocks.map(b => rank(b.kind) <= rank(kind)).lastIndexOf(true);
  return [...blocks.slice(0, after + 1), newBlock(kind), ...blocks.slice(after + 1)];
}

export function moveBlock<T>(blocks: T[], from: number, to: number): T[] {
  if (from === to || from < 0 || to < 0 || from >= blocks.length || to >= blocks.length) return blocks;
  const next = [...blocks];
  next.splice(to, 0, ...next.splice(from, 1));
  return next;
}

type Lists = Pick<Pipeline, 'lane' | 'train'>;
const isOn = (blocks: PipelineBlock[], kind: BlockKind) => blocks.some(b => b.kind === kind && b.on);

/** Switches on the block of that kind, adding it where it belongs when there is none. */
export const turnOnBlock = (column: Column, blocks: PipelineBlock[], kind: BlockKind): PipelineBlock[] => turnOn(column, blocks, kind);

function turnOn(column: Column, blocks: PipelineBlock[], kind: BlockKind): PipelineBlock[] {
  const at = blocks.findIndex(b => b.kind === kind);
  return at < 0 ? addBlock(column, blocks, kind) : blocks.map((b, i) => (i === at ? { ...b, on: true } : b));
}

/** A lane's merge and the train's only make sense together, so changing one brings the other along. */
export function followMerge<T extends Lists>(before: Lists, after: T): T {
  const changed = (c: Column) => isOn(before[c], 'merge') !== isOn(after[c], 'merge');
  for (const [from, to] of [['lane', 'train'], ['train', 'lane']] as const) {
    if (!changed(from) || changed(to)) continue;
    const on = isOn(after[from], 'merge');
    if (isOn(after[to], 'merge') === on) continue;
    return { ...after, [to]: on ? turnOn(to, after[to], 'merge') : after[to].map(b => (b.kind === 'merge' ? { ...b, on: false } : b)) };
  }
  return after;
}

/** Puts the blocks into an order that works, and adds what the others rely on. Names and commands stay the user's business. */
export function tidyPipeline<T extends Lists>(p: T): T {
  const once = (blocks: PipelineBlock[]) => {
    const seen = new Set<BlockKind>();
    return blocks.filter(b => REPEATS.has(b.kind) || !b.on || (!seen.has(b.kind) && seen.add(b.kind)));
  };
  const sort = (blocks: PipelineBlock[], rank: (b: PipelineBlock) => number) =>
    blocks.map((b, i) => ({ b, i })).sort((x, y) => rank(x.b) - rank(y.b) || x.i - y.i).map(x => x.b);
  const names = new Set<string>();
  const unique = (b: PipelineBlock): PipelineBlock => {
    const name = b.name?.trim();
    if (b.kind !== 'custom' || !b.on || !name) return b;
    let free = name;
    for (let n = 2; names.has(free); n++) free = `${name} ${n}`;
    names.add(free);
    return free === name ? b : { ...b, name: free };
  };

  let lane = once(p.lane); let train = once(p.train);
  lane = turnOn('lane', turnOn('lane', lane, 'develop'), 'prepare');
  if (isOn(lane, 'merge') !== isOn(train, 'merge')) { lane = turnOn('lane', lane, 'merge'); train = turnOn('train', train, 'merge'); }
  if (isOn(lane, 'merge') && !isOn(lane, 'check')) lane = turnOn('lane', lane, 'check');
  if (isOn(train, 'release') && !isOn(train, 'merge') && !isOn(lane, 'open_pr')) lane = turnOn('lane', lane, 'open_pr');
  const first: Partial<Record<BlockKind, number>> = { discuss: -1, prepare: 0, develop: 1, merge: 3 };
  lane = sort(lane, b => first[b.kind] ?? 2);
  // Steps may stand on either side of the train's merge; only the word to leave has to come before it.
  train = sort(train, b => (b.kind === 'release' ? 1 : 0));
  const word = train.findIndex(b => b.kind === 'confirm' && b.on);
  const merge = train.findIndex(b => b.kind === 'merge' && b.on);
  if (word >= 0 && merge >= 0 && word > merge) train = moveBlock(train, word, merge);
  const merged = train.findIndex(b => b.kind === 'merge' && b.on);
  lane = lane.map(unique);
  train = train.map(unique).map((b, i) => (b.kind === 'custom' && b.onFail === 'fix_once' && (merged < 0 || i > merged) ? { ...b, onFail: 'stop' as const, fixes: undefined } : b));
  const calm = (b: PipelineBlock): PipelineBlock => (b.onFail === 'continue' && !mayContinue(b.kind) ? { ...b, onFail: 'stop' } : b);
  return { ...p, lane: lane.map(calm), train: train.map(calm) };
}

/** Starting points for a step of one's own. */
export const STEP_IDEAS: Array<{ name: string; command: string; paths?: string[]; onFail?: PipelineBlock['onFail'] }> = [
  { name: '构建', command: 'npm run build' },
  { name: '端到端测试', command: 'npm run e2e', paths: ['apps/web/**'] },
  { name: '依赖安全检查', command: 'npm audit --omit=dev --audit-level=high', paths: ['package-lock.json'], onFail: 'continue' },
  { name: '改动统计', command: 'git diff --stat "$RELAY_BASE" HEAD', onFail: 'continue' },
  { name: '发个通知', command: 'curl -fsS -X POST -d "分支 $RELAY_BRANCH 走到这一步了" "https://换成你的通知地址"', onFail: 'continue' },
];

// ---- The part before the split: where a block goes, and the starting points ----

/** Before or after a place, beside what is there, or at the end of a part that is empty. */
export type PlanSpot = { ref: string; pos: 'before' | 'after' | 'par' } | { ref: null; pos: 'end' };

/** Where a block or group is; `k` is its place inside the group at `i`. */
export function findCell(plan: PlanCell[], id: string): { i: number; k?: number; row: PlanCell; node: PlanCell | PlanStep } | null {
  for (const [i, row] of plan.entries()) {
    if (row.id === id) return { i, row, node: row };
    const k = row.kind === 'group' ? row.steps.findIndex((s) => s.id === id) : -1;
    if (k >= 0) return { i, k, row, node: (row as PlanGroup).steps[k] };
  }
  return null;
}

/** Without it. A group left with one thing is that thing again; `renamed` says what the group's place is now called. */
export function takeCell(plan: PlanCell[], id: string): { plan: PlanCell[]; renamed?: [string, string] } {
  const at = findCell(plan, id);
  if (!at) return { plan };
  if (at.k === undefined) return { plan: plan.filter((_, i) => i !== at.i) };
  const group = at.row as PlanGroup;
  const steps = group.steps.filter((_, k) => k !== at.k);
  const next: PlanCell = steps.length > 1 ? { ...group, steps } : steps[0];
  return { plan: plan.map((c, i) => (i === at.i ? next : c)), ...(steps.length > 1 ? {} : { renamed: [group.id, steps[0].id] as [string, string] }) };
}

/** The plan after putting a block, new or already in it, at a place. Whether that works is for the rules to say. */
export function putCell(plan: PlanCell[], node: PlanCell, spot: PlanSpot): PlanCell[] {
  let next = plan; let ref = spot.ref;
  const here = findCell(plan, node.id);
  if (here) {
    if (here.node.id === ref || (spot.pos === 'par' && here.row.id === ref)) return plan;
    const taken = takeCell(plan, node.id);
    next = taken.plan;
    if (taken.renamed && taken.renamed[0] === ref) ref = taken.renamed[1];
  }
  if (ref === null) return [...next, node];
  const at = findCell(next, ref);
  if (!at) return plan;
  if (spot.pos !== 'par') return [...next.slice(0, at.i + (spot.pos === 'after' ? 1 : 0)), node, ...next.slice(at.i + (spot.pos === 'after' ? 1 : 0))];
  const row = at.row;
  const added = (node.kind === 'group' ? node.steps : [node]) as PlanStep[];
  // A group dropped beside a single block keeps its own gathering.
  const beside: PlanCell = row.kind === 'group' ? { ...row, steps: [...row.steps, ...added] }
    : node.kind === 'group' ? { ...node, steps: [row, ...added] } : newPlanGroup([row, node]);
  return next.map((c, i) => (i === at.i ? beside : c));
}

/** Whether this may be dropped beside that one, to be done at the same time. */
export const canStandBeside = (node: PlanCell | PlanStep): boolean =>
  (node.kind === 'group' ? node.steps : [node]).every((s) => (PARALLEL_KINDS as readonly string[]).includes(s.kind));

/** Why a change cannot be made, by the same rules that check a save: the first thing that is wrong only after it. */
export function whyNot(before: DefinitionDraft, after: DefinitionDraft): string | null {
  const had = new Set(validateDefinition(before, true));
  return validateDefinition(after, true).find((x) => !had.has(x)) ?? null;
}

export const RESEARCH_ASKS = [
  { name: '代码现状', agent: 'claude' as const, prompt: '调研现有代码是怎么做的，哪些地方会受影响' },
  { name: '可选方案', agent: 'codex' as const, prompt: '调研可选方案和别人的做法，写出各自的代价' },
];
export const RESEARCH_GATHER = '计划';
export const RESEARCH_WAIT = { name: '看计划', prompt: '方案和要花的时间' };

const researchStep = (x: (typeof RESEARCH_ASKS)[number]): PlanStep => ({ ...newPlanStep('ask'), ...x });
export const researchGroup = (): PlanGroup => {
  const group = newPlanGroup(RESEARCH_ASKS.map(researchStep));
  return { ...group, gather: { ...group.gather, name: RESEARCH_GATHER } };
};

export type StartId = 'research' | 'blank';
export const STARTS: Array<{ id: StartId; name: string; hint: string }> = [
  { id: 'research', name: '并行调研', hint: '两家同时调研，汇总后给你看' },
  { id: 'blank', name: '空白', hint: '自己搭' },
];

/** Both starting points share their lane and train, so that only the part before the split tells them apart. */
export function startDefinition(id: StartId): DefinitionDraft {
  const { lane, train } = BUILTIN_PIPELINES[0];
  const plan: PlanCell[] = id === 'research'
    ? [researchGroup(), { ...newPlanStep('wait'), ...RESEARCH_WAIT }, newPlanStep('split')]
    : [newPlanStep('split')];
  return withIds({ name: id === 'research' ? '并行调研' : '我的流水线', plan, lane: structuredClone(lane), train: structuredClone(train) });
}
