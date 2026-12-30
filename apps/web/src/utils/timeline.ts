import type { ItemDetail, NeedsYouItem, PullRequest, Run } from '@relay/shared';

export type TimelineRow =
  | { key: string; at: number; kind: 'run'; run: Run }
  | { key: string; at: number; kind: 'pr'; pr: PullRequest; merged: boolean }
  | { key: string; at: number; kind: 'need'; need: NeedsYouItem }
  | { key: string; at: number; kind: 'state'; state: 'created' | 'released' | 'done' | 'cancelled'; note: string | null };

// Within one moment, causes come before their results.
const ORDER = { state: 0, run: 1, need: 2, pr: 3 };

/** Everything that happened to a requirement, oldest first. */
export function buildTimeline(d: Pick<ItemDetail, 'item' | 'runs' | 'pull_requests' | 'train' | 'entry'>): TimelineRow[] {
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
  if (d.train?.released_at) rows.push({ key: 'released', at: d.train.released_at, kind: 'state', state: 'released', note: null });
  if (item.closed_at && (item.status === 'done' || item.status === 'cancelled')) {
    rows.push({ key: 'closed', at: item.closed_at, kind: 'state', state: item.status, note: item.note });
  }
  const last = (r: TimelineRow) => (r.key === 'closed' ? 1 : 0);
  return rows
    .map((row, i) => ({ row, i }))
    .sort((a, b) => a.row.at - b.row.at || last(a.row) - last(b.row) || ORDER[a.row.kind] - ORDER[b.row.kind] || a.i - b.i)
    .map(x => x.row);
}

export const isSubtask = (run: Run) => run.kind !== 'block';
export const isLive = (run: Run) => run.status === 'running' || run.status === 'waiting';
export const runTokens = (run: Run) => run.input_tokens + run.cache_read_tokens + run.cache_write_tokens + run.output_tokens;
