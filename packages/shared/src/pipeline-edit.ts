import {
  mayContinue,
  type BlockKind, type DefinitionContent, type PipelineBlock, type Pipeline, type PlanCell, type PlanGroup, type PlanKind, type PlanStep,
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
