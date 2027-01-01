/** How well a text fits what was typed: every word of it has to be there. 0 when it does not fit. */
export function score(text: string, query: string): number {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const low = text.toLowerCase();
  let sum = 0;
  for (const word of words) {
    let best = 0;
    for (let at = low.indexOf(word); at >= 0 && best < 4; at = low.indexOf(word, at + 1)) {
      best = Math.max(best, low === word ? 4 : at === 0 ? 3 : /[\p{L}\p{N}]/u.test(low[at - 1]) ? 1 : 2);
    }
    if (!best) return 0;
    sum += best;
  }
  // Of two that fit equally well, the shorter one is closer to what was typed.
  return words.length ? sum / words.length - Math.min(low.length, 400) / 1000 : 0;
}

/** Those that fit, the best first; equal ones stay in order. */
export function rank<T>(list: readonly T[], query: string, text: (item: T) => string): T[] {
  return list.map(item => ({ item, fit: score(text(item), query) })).filter(x => x.fit > 0).sort((a, b) => b.fit - a.fit).map(x => x.item);
}

/** The server found these; the name of a file says more than the folders it is in. */
export function rankFiles(paths: readonly string[], query: string): string[] {
  const fit = (path: string) => Math.max(score(path.slice(path.lastIndexOf('/') + 1), query) * 2, score(path, query));
  return paths.map(path => ({ path, fit: fit(path) })).sort((a, b) => b.fit - a.fit).map(x => x.path);
}
