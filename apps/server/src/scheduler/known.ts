// Agents repeat themselves: the same list comes once while they work and once
// at the end, or again after a restart. A requirement is written down once.

import type { Item, PlannedItem } from '@relay/shared';

const keyOf = (title: string) => title.replace(/\s+/g, '').toLowerCase();

/** One that is over, or that stopped, may be asked for again. */
const open = (x: Item) => x.status === 'todo' || x.status === 'doing' || x.status === 'ready';

export interface KnownSplit {
  fresh: PlannedItem[];
  /** Said before, with what was written down then. */
  known: Array<{ planned: PlannedItem; item: Item }>;
}

/** `before`: what the same chat has said so far. */
export function splitKnown(planned: PlannedItem[], before: Item[]): KnownSplit {
  const items = new Map(before.filter(open).map((x) => [keyOf(x.title), x]));
  const seen = new Set<string>();
  const out: KnownSplit = { fresh: [], known: [] };
  for (const x of planned) {
    // Within one list the same title may still mean two things.
    const key = `${keyOf(x.title)}\n${JSON.stringify(x.accept)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const item = items.get(keyOf(x.title));
    if (item) out.known.push({ planned: x, item });
    else out.fresh.push(x);
  }
  return out;
}
