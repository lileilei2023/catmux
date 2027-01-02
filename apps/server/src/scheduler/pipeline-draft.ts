// What may be stored of a pipeline, whoever wrote it: only known fields, within their limits.

import { randomUUID } from 'node:crypto';
import { BLOCK_INFO, isCodexModel, PIPELINE_LIMITS, isLaneEffort, isLaneModel, type PipelineBlock, type PipelineDraft } from '@relay/shared';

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
