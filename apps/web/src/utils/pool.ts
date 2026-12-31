import { PRIORITIES, type HomeEntry, type ItemSource, type Priority } from '@relay/shared';

/** null: all of them. */
export interface PoolFilter { priority: Priority | null; source: ItemSource | null }

/** The most urgent first; within one priority the one that has waited longest. */
export function filterPool(entries: HomeEntry[], filter: PoolFilter): HomeEntry[] {
  return entries
    .filter(({ item }) => (!filter.priority || item.priority === filter.priority) && (!filter.source || item.source === filter.source))
    .sort((a, b) => PRIORITIES.indexOf(a.item.priority) - PRIORITIES.indexOf(b.item.priority) || a.item.created_at - b.item.created_at || a.item.number - b.item.number);
}
