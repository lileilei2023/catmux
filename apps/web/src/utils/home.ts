import type { HomeEntry, Item, NeedsYouItem } from '@relay/shared';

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
  done: HomeEntry[];
}

const newest = (a: HomeEntry, b: HomeEntry) => b.item.updated_at - a.item.updated_at;

/** Invalidate an in-flight snapshot at notification time, not when its
 * debounced replacement request finally begins. */
export function homeSnapshots() {
  let version = 0;
  return {
    invalidate: () => { version++; },
    snapshot: () => { const at = version; return () => version === at; },
    request: () => { const at = ++version; return () => version === at; },
  };
}

export const fromDeletedSession = (need: NeedsYouItem, sessionId: string) => need.session_id === sessionId;
export const fromDeletedTask = (need: NeedsYouItem, taskId: string) =>
  need.task_id === taskId || needTasks(need).includes(taskId);

export function withoutNeeds(entries: HomeEntry[], removed: (need: NeedsYouItem) => boolean): HomeEntry[] {
  return entries.map(entry => {
    if (!entry.needs_you.some(removed)) return entry;
    const needs_you = entry.needs_you.filter(need => !removed(need));
    const group = entry.group === 'needs_you' && !needs_you.length && entry.item.status !== 'blocked'
      ? entry.item.status === 'ready' ? 'ready' : entry.item.closed_at !== null || ['done', 'cancelled'].includes(entry.item.status) ? 'done' : 'active'
      : entry.group;
    return { ...entry, group, needs_you };
  });
}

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

  const out: HomeGroups = { needs: [], todo: [], active: [], ready: [], done: [] };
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
  return out;
}

/** The cards that are about these requirements or their trains. */
export function needsAbout(entries: HomeEntry[], store: NeedsYouItem[]): NeedsYouItem[] {
  const tasks = new Set(entries.map(e => e.item.task_id));
  const trains = new Set(entries.map(e => e.item.train_id));
  return store.filter(need => {
    const train = needTrain(need);
    return needScope(need) !== 'chat' && (needTasks(need).some(id => tasks.has(id)) || (train !== null && trains.has(train)));
  });
}

export interface StatusGroup { key: keyof HomeGroups; title: string; entries: HomeEntry[]; /** Trains that ask something. */ trains: NeedsYouItem[] }

/** The groups of the home page as plain lists, for places that only have one column. Empty ones are left out. */
export function statusGroups(groups: HomeGroups): StatusGroup[] {
  const trains = groups.needs.flatMap(b => (b.need && needScope(b.need) === 'train' ? [b.need] : []));
  const list: StatusGroup[] = [
    // What a train carries stays under "waiting to depart".
    { key: 'needs', title: '需要你', trains, entries: groups.needs.flatMap(b => (b.need && needScope(b.need) !== 'lane' ? [] : b.entries)) },
    { key: 'active', title: '进行中', trains: [], entries: groups.active },
    { key: 'ready', title: '等发车', trains: [], entries: groups.ready },
    { key: 'todo', title: '已计划（还没开始）', trains: [], entries: groups.todo },
    { key: 'done', title: '已关闭', trains: [], entries: groups.done },
  ];
  return list.filter(g => g.entries.length > 0 || g.trains.length > 0);
}

/** What the user is told before a chat goes away for good. null: Relay could not say which requirements it holds. */
export function deletionText(title: string, items: Array<Pick<Item, 'number' | 'title'>> | null): string {
  const text = `确定要永久删除对话「${title}」吗？它的历史记录会被移除，不能撤销。`;
  if (items === null) return `${text}\n\n没能读到它名下还有哪些需求没做完。没做完的会停下来，转到「需要你」。`;
  if (!items.length) return text;
  return [text, '', `有 ${items.length} 项需求还没做完，删除后会停下来，转到「需要你」。工作树和分支都会留着：`, ...items.map(x => `#${x.number} ${x.title}`)].join('\n');
}

/** One requirement per line; list marks in front are not part of the title. */
export function splitIntake(text: string): string[] {
  return text.split(/\r?\n/).map(line => line.replace(/^\s*(?:[-*•]|\d+[.)、])\s*/, '').trim()).filter(Boolean);
}
