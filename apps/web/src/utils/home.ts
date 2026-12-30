import type { HomeEntry, NeedsYouItem } from '@relay/shared';

/** What one click answers: a whole train, one lane, or a question asked in a chat. */
export function needScope(need: NeedsYouItem): 'train' | 'lane' | 'chat' {
  if (need.kind === 'permission' || need.kind === 'question') return 'chat';
  if (needTask(need)) return 'lane';
  return needTrain(need) ? 'train' : 'chat';
}

/** A train that is ready and only waits for the word, as opposed to one that got stuck. */
export const departs = (need: NeedsYouItem) => need.payload?.reason === 'confirm_departure' && !need.payload.stopped;

const text = (v: unknown) => (typeof v === 'string' && v ? v : null);
export const needTask = (need: NeedsYouItem) =>
  text(need.payload?.taskId) ?? need.task_id ?? (need.session_id.startsWith('task:') ? need.session_id.slice(5) : null);
/** One question can be about several lanes of a chat. */
export const needTasks = (need: NeedsYouItem): string[] =>
  Array.isArray(need.payload?.taskIds) ? need.payload.taskIds.filter((x): x is string => typeof x === 'string') : [needTask(need)].filter((x): x is string => x !== null);
export const needTrain = (need: NeedsYouItem) =>
  text(need.payload?.trainId) ?? (need.session_id.startsWith('train:') ? need.session_id.slice(6) : null);

export interface NeedBlock {
  key: string;
  /** null: the lane stopped, but nothing says what to press. */
  need: NeedsYouItem | null;
  entries: HomeEntry[];
}

export interface HomeGroups {
  needs: NeedBlock[];
  /** Written down, not started. */
  todo: HomeEntry[];
  active: HomeEntry[];
  ready: HomeEntry[];
  /** Trains with something on board that are not already asking to leave. */
  trains: Array<{ trainId: string; count: number }>;
  done: HomeEntry[];
}

const newest = (a: HomeEntry, b: HomeEntry) => b.item.updated_at - a.item.updated_at;

/**
 * Four groups, with one block for each thing to press. Requirements of one lane share its question, and those
 * that wait for their train stay under "ready": the train asks once for all of them.
 */
export function groupHome(entries: HomeEntry[], store: NeedsYouItem[]): HomeGroups {
  const needs = new Map<string, NeedsYouItem>();
  for (const entry of entries) for (const need of entry.needs_you) needs.set(need.id, need);
  for (const need of store) needs.set(need.id, need);   // the stream is ahead of the last list
  for (const [id, need] of needs) if (need.status !== 'pending') needs.delete(id);

  const byLane = new Map<string, NeedsYouItem>();
  const waitingTrains = new Set<string>();
  for (const need of needs.values()) {
    const scope = needScope(need);
    if (scope === 'lane') for (const id of needTasks(need)) byLane.set(id, need);
    if (scope === 'train') waitingTrains.add(needTrain(need)!);
  }

  const out: HomeGroups = { needs: [], todo: [], active: [], ready: [], trains: [], done: [] };
  const blocks = new Map<string, NeedBlock>();
  for (const entry of [...entries].sort(newest)) {
    const { item } = entry;
    if (item.status === 'todo') { out.todo.push(entry); continue; }
    if (entry.group === 'done') { out.done.push(entry); continue; }
    const lane = item.task_id ? byLane.get(item.task_id) : undefined;
    const own = entry.needs_you.filter(need => needs.has(need.id));
    if (lane || (entry.group === 'needs_you' && !own.length && !(item.train_id && waitingTrains.has(item.train_id)))) {
      const key = lane?.id ?? item.task_id ?? item.id;
      const block = blocks.get(key) ?? { key, need: lane ?? null, entries: [] };
      block.entries.push(entry);
      blocks.set(key, block);
    } else if (entry.group === 'needs_you') {
      (own.every(need => needScope(need) === 'chat') && own.length ? out.active : out.ready).push(entry);
    } else {
      out[entry.group].push(entry);
    }
  }
  for (const need of needs.values()) {
    if (blocks.has(need.id)) continue;
    const trainId = needScope(need) === 'train' ? needTrain(need) : null;
    blocks.set(need.id, { key: need.id, need, entries: trainId ? entries.filter(e => e.item.train_id === trainId && e.group !== 'done') : [] });
  }
  const since = (b: NeedBlock) => b.need?.created_at ?? b.entries[0]?.item.updated_at ?? 0;
  out.needs = [...blocks.values()].sort((a, b) => since(b) - since(a));

  const trains = new Map<string, number>();
  for (const { item } of out.ready) {
    if (item.train_id && !waitingTrains.has(item.train_id)) trains.set(item.train_id, (trains.get(item.train_id) ?? 0) + 1);
  }
  out.trains = [...trains].map(([trainId, count]) => ({ trainId, count }));
  return out;
}

/** One requirement per line; list marks in front are not part of the title. */
export function splitIntake(text: string): string[] {
  return text.split(/\r?\n/).map(line => line.replace(/^\s*(?:[-*•]|\d+[.)、])\s*/, '').trim()).filter(Boolean);
}
