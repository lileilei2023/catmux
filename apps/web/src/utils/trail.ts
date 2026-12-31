/** A requirement or a train shown in place of the page. */
export interface Detail { kind: 'item' | 'train'; id: string }

/** Opening something already behind the current page goes back to it, so that two pages linking to each other do not pile up. */
export function stepTo(trail: Detail[], next: Detail): Detail[] {
  const at = trail.findIndex(x => x.kind === next.kind && x.id === next.id);
  return at < 0 ? [...trail, next] : trail.slice(0, at + 1);
}
