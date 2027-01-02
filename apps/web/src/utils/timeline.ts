import type { ItemDetail, ItemLog, NeedsYouItem, PullRequest, Run, TrainDetail, TrainLane } from '@relay/shared';
import { departs } from './home';

export type TimelineRow =
  | { key: string; at: number; kind: 'run'; run: Run }
  | { key: string; at: number; kind: 'pr'; pr: PullRequest; merged: boolean }
  | { key: string; at: number; kind: 'need'; need: NeedsYouItem }
  /** It stopped for the user and went on again. */
  | { key: string; at: number; kind: 'stop'; need: NeedsYouItem }
  | { key: string; at: number; kind: 'lane'; lane: TrainLane }
  /** Done by hand. */
  | { key: string; at: number; kind: 'action'; log: ItemLog }
  | { key: string; at: number; kind: 'state'; state: 'created' | 'opened' | 'released' | 'done' | 'cancelled'; note: string | null };

// Within one moment, causes come before their results.
const ORDER = { state: 0, run: 1, stop: 2, need: 2, lane: 3, pr: 3, action: 3 };

function inOrder(rows: TimelineRow[]): TimelineRow[] {
  const last = (r: TimelineRow) => (r.key === 'closed' ? 1 : 0);
  return rows
    .map((row, i) => ({ row, i }))
    .sort((a, b) => a.row.at - b.row.at || last(a.row) - last(b.row) || ORDER[a.row.kind] - ORDER[b.row.kind] || a.i - b.i)
    .map(x => x.row);
}

/** Everything that happened to a requirement, oldest first. */
export function buildTimeline(d: Pick<ItemDetail, 'item' | 'runs' | 'pull_requests' | 'train' | 'entry'> & Partial<Pick<ItemDetail, 'stops' | 'log'>>): TimelineRow[] {
  const { item } = d;
  const rows: TimelineRow[] = [{ key: 'created', at: item.created_at, kind: 'state', state: 'created', note: null }];
  for (const run of d.runs) {
    // The pull request it made has its own line.
    if (run.block === 'open_pr' && run.status === 'passed' && d.pull_requests.some(pr => pr.kind === 'lane')) continue;
    rows.push({ key: run.id, at: run.started_at, kind: 'run', run });
  }
  for (const pr of d.pull_requests) {
    rows.push({ key: pr.id, at: pr.created_at, kind: 'pr', pr, merged: false });
    if (pr.merged_at) rows.push({ key: pr.id + ':merged', at: pr.merged_at, kind: 'pr', pr, merged: true });
  }
  for (const need of d.entry.needs_you) if (need.status === 'pending') rows.push({ key: need.id, at: need.created_at, kind: 'need', need });
  for (const need of d.stops ?? []) rows.push({ key: need.id, at: need.created_at, kind: 'stop', need });
  for (const log of d.log ?? []) rows.push({ key: `log${log.id}`, at: log.at, kind: 'action', log });
  if (d.train?.released_at) rows.push({ key: 'released', at: d.train.released_at, kind: 'state', state: 'released', note: null });
  if (item.closed_at && (item.status === 'done' || item.status === 'cancelled')) {
    rows.push({ key: 'closed', at: item.closed_at, kind: 'state', state: item.status, note: item.note });
  }
  return inOrder(rows);
}

/** From the first lane to the release, with every time it stopped on the way. */
export function buildTrainTimeline(d: Pick<TrainDetail, 'train' | 'phase' | 'lanes' | 'runs' | 'pull_request' | 'needs' | 'ended_at'>): TimelineRow[] {
  const rows: TimelineRow[] = [{ key: 'opened', at: d.train.created_at, kind: 'state', state: 'opened', note: null }];
  const asks = d.needs.some(need => need.status === 'pending');
  for (const lane of d.lanes) {
    const at = lane.stages.at(-1)?.ended_at;
    if (lane.state === 'aboard' && at) rows.push({ key: lane.task_id, at, kind: 'lane', lane });
  }
  for (const run of d.runs) {
    if (run.block === 'confirm' && (run.status === 'interrupted' || (run.status === 'waiting' && asks))) continue;   // the question has its own line
    // "Go" counts from when it was given, not from when it was asked for.
    rows.push({ key: run.id, at: run.block === 'confirm' && run.ended_at ? run.ended_at : run.started_at, kind: 'run', run });
  }
  const pr = d.pull_request;
  if (pr) {
    rows.push({ key: pr.id, at: pr.created_at, kind: 'pr', pr, merged: false });
    if (pr.merged_at && !d.runs.some(run => run.block === 'merge' && run.status === 'passed')) rows.push({ key: pr.id + ':merged', at: pr.merged_at, kind: 'pr', pr, merged: true });
  }
  for (const need of d.needs) {
    if (need.status === 'pending') rows.push({ key: need.id, at: need.created_at, kind: 'need', need });
    else if (!departs(need)) rows.push({ key: need.id, at: need.created_at, kind: 'stop', need });
  }
  if (d.train.released_at) rows.push({ key: 'released', at: d.train.released_at, kind: 'state', state: 'released', note: null });
  else if (d.ended_at) rows.push({ key: 'closed', at: d.ended_at, kind: 'state', state: d.phase === 'cancelled' ? 'cancelled' : 'done', note: null });
  return inOrder(rows);
}

export const isSubtask = (run: Run) => run.kind !== 'block';
export const isLive = (run: Run) => run.status === 'running' ||
  (run.status === 'waiting' && !(run.agent === 'codex' && run.kind === 'subagent'));
/** What a run reads from the cache, 0..1; null before its first request. */
export function runCacheRate(run: Run): number | null {
  const prompt = run.input_tokens + run.cache_read_tokens + run.cache_write_tokens;
  return prompt > 0 ? run.cache_read_tokens / prompt : null;
}
export const runTokens = (run: Run) => run.input_tokens + run.cache_read_tokens + run.cache_write_tokens + run.output_tokens;
