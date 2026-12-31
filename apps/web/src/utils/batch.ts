/** Where a requirement goes: a chat by its place in the list, a chat of its own, or back to the pool. */
export type Target = number | 'new' | 'later';

/** Moves one requirement; a chat left empty disappears. */
export function moveTo(groups: string[][], id: string, to: Target): string[][] {
  const target = typeof to === 'number' ? groups[to] : null;
  if (target?.includes(id)) return groups;
  const next = groups.map(g => (g === target ? [...g, id] : g.filter(x => x !== id)));
  if (to === 'new') next.push([id]);
  return next.filter(g => g.length > 0);
}
