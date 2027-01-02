// What may be stored of a pipeline, whoever wrote it: only known fields, within their limits.

import { randomUUID } from 'node:crypto';
import {
  ALL_SETTINGS, BLOCK_INFO, OPENED, PIPELINE_LIMITS, PLAN_INFO, PLAN_LIMITS, cellLabel, closedProblems, isCodexModel, isLaneEffort, isLaneModel, validateDefinition, withIds,
  type DefinitionDraft, type Opened, type PipelineBlock, type PipelineDraft, type PlanStep,
} from '@relay/shared';

const strings = (x: unknown): x is string[] => Array.isArray(x) && x.every((v) => typeof v === 'string');

export function draftOf(body: unknown): PipelineDraft | null {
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
  /** Left out when it says no more than the default. */
  const whole = (key: 'rounds' | 'fixes' | 'retry' | 'timeoutMin', value: unknown, least: number): Partial<PipelineBlock> =>
    (typeof value === 'number' && Number.isFinite(value) && value >= least ? { [key]: Math.min(PIPELINE_LIMITS[key], Math.floor(value)) } : {});
  const pick = (x: PipelineBlock): PipelineBlock => ({
    kind: x.kind, on: x.on,
    ...(x.kind === 'custom' ? { id: idOf(x), name: typeof x.name === 'string' ? x.name.trim().slice(0, 40) : '' } : {}),
    ...(typeof x.command === 'string' && x.command.trim() ? { command: x.command.trim() } : {}),
    ...(['same', 'claude', 'codex'].includes(x.agent ?? '') ? { agent: x.agent } : {}),
    ...((x.kind === 'develop' || x.kind === 'discuss') && isLaneModel(x.model) ? { model: x.model } : {}),
    ...((x.kind === 'develop' || x.kind === 'discuss') && isLaneEffort(x.effort) ? { effort: x.effort } : {}),
    ...(x.kind === 'discuss' && isCodexModel(x.codexModel) ? { codexModel: x.codexModel } : {}),
    ...(x.kind === 'discuss' && isLaneEffort(x.codexEffort) ? { codexEffort: x.codexEffort } : {}),
    ...whole('rounds', x.kind === 'discuss' ? x.rounds : undefined, 1),
    ...(x.kind === 'discuss' && x.ask === false ? { ask: false as const } : {}),
    ...(x.onFail === 'stop' || x.onFail === 'fix_once' || x.onFail === 'continue' ? { onFail: x.onFail } : {}),
    ...whole('fixes', x.onFail === 'fix_once' ? x.fixes : undefined, 2),
    ...whole('retry', x.kind === 'custom' || x.kind === 'check' ? x.retry : undefined, 1),
    ...whole('timeoutMin', x.kind === 'custom' ? x.timeoutMin : undefined, 1),
    ...((x.kind === 'custom' || x.kind === 'review') && strings(x.paths) && x.paths.some((p) => p.trim())
      ? { paths: x.paths.map((p) => p.trim().slice(0, 200)).filter(Boolean).slice(0, PIPELINE_LIMITS.paths) } : {}),
    ...((x.kind === 'discuss' || x.kind === 'develop' || x.kind === 'review') && typeof x.prompt === 'string' && x.prompt.trim() ? { prompt: x.prompt.trim().slice(0, PIPELINE_LIMITS.prompt) } : {}),
    ...(strings(x.labels) && x.labels.length ? { labels: x.labels.map((l) => l.trim()).filter(Boolean) } : {}),
  });
  return { name: b.name.slice(0, 80), description: typeof b.description === 'string' ? b.description.slice(0, 400) : '', lane: b.lane.map(pick), train: b.train.map(pick) };
}

// ---- Definitions: nothing is dropped. What cannot be stored as sent is refused. ----

/**
 * The test switch for pipelines in three parts. Off, which is the default, nothing of them is shown, and saving what only
 * they have is refused with the reason.
 */
export const previewOpen = (): boolean => process.env.SAIDONE_PIPELINE_PREVIEW === '1';
export const openedNow = (): Opened => (previewOpen() ? ALL_SETTINGS : OPENED);

type Loose = Record<string, unknown>;
export type Parsed<T> = { draft: T; problems?: never } | { draft?: never; problems: string[] };

const isObject = (x: unknown): x is Loose => Boolean(x) && typeof x === 'object' && !Array.isArray(x);
const INCOMPLETE = '流水线的内容不完整';
const text = (max: number) => (x: unknown) => typeof x === 'string' && x.trim().length <= max;
const count = (key: 'rounds' | 'fixes' | 'retry' | 'timeoutMin') => (x: unknown) => Number.isInteger(x) && (x as number) >= 1 && (x as number) <= PIPELINE_LIMITS[key];
const list = (max: number, length: number) => (x: unknown) => strings(x) && x.length <= max && x.every((v) => v.trim().length <= length);

const FITS: Record<string, (x: unknown) => boolean> = {
  name: text(40), command: text(4000), prompt: text(PIPELINE_LIMITS.prompt),
  agent: (x) => x === 'same' || x === 'claude' || x === 'codex',
  model: isLaneModel, effort: isLaneEffort, codexModel: isCodexModel, codexEffort: isLaneEffort,
  rounds: count('rounds'), fixes: count('fixes'), retry: count('retry'), timeoutMin: count('timeoutMin'),
  ask: (x) => typeof x === 'boolean',
  onFail: (x) => x === 'stop' || x === 'fix_once' || x === 'continue',
  paths: list(PIPELINE_LIMITS.paths, 200), labels: list(20, 100),
};

/** One block, group or gathering with its settings checked; empty ones are left out. */
function settingsOf(x: Loose, kind: string, problems: string[]): Loose {
  const out: Loose = {};
  const label = cellLabel({ kind, name: x.name });
  if (x.id !== undefined && x.id !== '') {
    if (typeof x.id === 'string' && /^[\w-]{1,40}$/.test(x.id)) out.id = x.id;
    else problems.push(`「${label}」的编号不对`);
  }
  for (const key of ALL_SETTINGS[kind] ?? []) {
    const value = x[key];
    if (value === undefined || value === null || value === '') continue;
    if (!FITS[key](value)) { problems.push(`「${label}」的设置「${key}」填得不对`); continue; }
    const kept = typeof value === 'string' ? value.trim() : Array.isArray(value) ? value.map((v: string) => v.trim()).filter(Boolean) : value;
    // Saying no more than the default is saying nothing.
    if (kept === '' || (Array.isArray(kept) && !kept.length) || (key === 'ask' && kept === true) || (key === 'fixes' && kept === 1)) continue;
    out[key] = kept;
  }
  return out;
}

function cellOf(x: unknown, problems: string[], inGroup = false): Loose {
  if (!isObject(x) || typeof x.kind !== 'string' || typeof x.on !== 'boolean') { problems.push(INCOMPLETE); return {}; }
  const known = x.kind === 'group' || Object.hasOwn(BLOCK_INFO, x.kind) || Object.hasOwn(PLAN_INFO, x.kind);
  if (!known) problems.push(`不认识的积木「${x.kind}」`);
  const out: Loose = { ...settingsOf(x, x.kind, problems), kind: x.kind, on: x.on };
  // A group in a group is left as it is: the rules say why it cannot be.
  if (x.kind === 'group' && !inGroup) {
    if (!Array.isArray(x.steps) || x.steps.length > PLAN_LIMITS.cells) problems.push(INCOMPLETE);
    else out.steps = x.steps.map((s) => cellOf(s, problems, true));
    if (isObject(x.gather)) out.gather = settingsOf(x.gather, 'gather', problems);
    else if (x.gather !== undefined) problems.push(INCOMPLETE);
  }
  return out;
}

export function definitionOf(body: unknown, options: { opened?: Opened; template?: boolean } = {}): Parsed<DefinitionDraft> {
  if (!isObject(body) || typeof body.name !== 'string') return { problems: [INCOMPLETE] };
  const raw = { plan: body.plan ?? [], lane: body.lane, train: body.train };
  if (![raw.plan, raw.lane, raw.train].every((l) => Array.isArray(l) && l.length <= PLAN_LIMITS.cells)) return { problems: [INCOMPLETE] };
  const closed = closedProblems(raw, options.opened ?? OPENED);
  if (closed.length) return { problems: closed };
  const problems: string[] = [];
  const cells = (l: unknown) => (l as unknown[]).map((x) => cellOf(x, problems));
  const parsed = {
    name: body.name.trim().slice(0, 80), description: typeof body.description === 'string' ? body.description.slice(0, 400) : '',
    plan: cells(raw.plan), lane: cells(raw.lane), train: cells(raw.train),
  } as unknown as DefinitionDraft;
  if (problems.length) return { problems: [...new Set(problems)] };
  const draft = withIds(parsed, () => randomUUID().slice(0, 8));
  const wrong = validateDefinition(draft, options.template);
  return wrong.length ? { problems: wrong } : { draft };
}

/** A step of the user's own, to be saved by its name and placed again. */
export function myBlockOf(body: unknown, options: { opened?: Opened } = {}): Parsed<{ name: string; block: PipelineBlock | PlanStep }> {
  const raw = isObject(body) && isObject(body.block) ? body.block : null;
  const name = isObject(body) && typeof body.name === 'string' ? body.name.trim() : '';
  if (!raw) return { problems: ['积木的内容不完整'] };
  if (!name || name.length > 40) return { problems: ['给积木起个 40 字以内的名字'] };
  const closed = closedProblems({ lane: [{ ...raw, name }] }, options.opened ?? OPENED);
  if (closed.length) return { problems: closed };
  if (raw.kind !== 'custom' && raw.kind !== 'ask' && raw.kind !== 'wait') return { problems: [`「${cellLabel(raw)}」不用存成我的积木`] };
  const problems: string[] = [];
  const block = cellOf({ on: true, ...raw, name }, problems);
  if (!problems.length && block.kind === 'custom' && !block.command) problems.push(`「${name}」还没有写命令`);
  if (!problems.length && block.kind === 'ask' && !block.prompt) problems.push(`「${name}」还没有写要它做什么`);
  // It gets a number where it is placed, each time its own.
  delete block.id;
  return problems.length ? { problems } : { draft: { name, block: block as unknown as PipelineBlock | PlanStep } };
}

/** What the old pipelines cannot hold, and would be lost by saving it there. */
export function beyondPipelines(body: unknown): string[] {
  if (!isObject(body)) return [];
  const problems: string[] = [];
  if (Array.isArray(body.plan) && body.plan.length) problems.push('拆需求前的步骤还没有开放');
  // Settings of the old blocks that do not fit their kind have always been left out; only foreign ones count.
  const every = [...new Set(Object.values(OPENED).flatMap((x) => x ?? []))];
  const opened = Object.fromEntries(Object.keys(OPENED).map((k) => [k, every]));
  return [...problems, ...closedProblems({ lane: body.lane, train: body.train }, opened)];
}
