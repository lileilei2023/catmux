// ============================================================================
// Which requirements belong in one chat. Labels, the files they name and the
// words of their titles are compared; no model is asked. The point is few chats
// with several requirements each, so what is alike shares its context.
// ============================================================================

import { priorityFromLabels } from './pool.js';

export const DEFAULT_MAX_CHATS = 2;
export const DEFAULT_ITEMS_PER_CHAT = 6;

export interface Groupable {
  id: string;
  title: string;
  labels: string[];
  /** Everything it says: files are found in here. */
  text: string;
}

export interface ItemGroup {
  ids: string[];
  /** Why these: "都带标签 bug", "都提到 src/a.ts", "标题相似". */
  reason: string;
}

export interface Grouping {
  groups: ItemGroup[];
  /** More than the chats may hold; they stay in the pool. */
  left: string[];
}

const FILE = /(?:[\w@.-]+\/)+[\w@.-]+\.[a-z]\w{0,7}\b|\b[\w-]+\.(?:tsx?|jsx?|mjs|css|scss|html|vue|svelte|py|go|rs|java|kt|swift|rb|php|c|h|cpp|sql|sh|json|ya?ml|toml|md)\b/gi;
const NOISE = new Set(['the', 'and', 'for', 'with', 'when', 'not', 'to', 'in', 'on', 'of', 'is', 'an', 'be', 'add', 'fix', 'bug', 'support', 'issue',
  '支持', '增加', '添加', '修复', '优化', '问题', '功能', '可以', '不能', '一个', '需要', '没有']);

interface Traits { labels: Set<string>; files: Set<string>; words: Set<string> }

function traits(x: Groupable): Traits {
  const title = x.title.toLowerCase();
  const words: string[] = title.match(/[a-z][a-z0-9_]+/g) ?? [];
  // Chinese has no spaces: pairs of characters stand for words.
  for (const run of title.match(/[\u4e00-\u9fff]+/g) ?? []) for (let i = 0; i + 2 <= run.length; i += 1) words.push(run.slice(i, i + 2));
  return {
    labels: new Set(x.labels.map((l) => l.trim().toLowerCase()).filter((l) => l && !priorityFromLabels([l]))),
    files: new Set((`${x.title}\n${x.text}`.replace(/https?:\/\/\S+/g, ' ').match(FILE) ?? []).map((f) => f.replace(/^\.\//, ''))),
    words: new Set(words.filter((w) => !NOISE.has(w))),
  };
}

const shared = (a: Set<string>, b: Set<string>) => [...a].filter((x) => b.has(x));
const overlap = (a: Set<string>, b: Set<string>) => (a.size && b.size ? shared(a, b).length / Math.min(a.size, b.size) : 0);
const alike = (a: Traits, b: Traits) => overlap(a.files, b.files) * 3 + overlap(a.words, b.words) * 2 + overlap(a.labels, b.labels);
/** One shared label, or a good part of the title, is enough to belong together. */
const ENOUGH = 0.6;

export function groupItems(items: Groupable[], limits: { maxChats?: number; perChat?: number } = {}): Grouping {
  const chats = Math.max(1, Math.floor(limits.maxChats ?? DEFAULT_MAX_CHATS));
  const size = Math.max(1, Math.floor(limits.perChat ?? DEFAULT_ITEMS_PER_CHAT));
  const taken = items.slice(0, chats * size);
  const of = new Map(taken.map((x) => [x.id, traits(x)]));
  const score = (a: string[], b: string[]) => a.reduce((n, x) => n + b.reduce((m, y) => m + alike(of.get(x)!, of.get(y)!), 0), 0) / (a.length * b.length);
  let groups = taken.map((x) => [x.id]);
  const join = (a: string[], b: string[]) => { groups = groups.map((g) => (g === a ? [...a, ...b] : g)).filter((g) => g !== b); };
  /** The pair that fits into one chat and is most alike. */
  const best = (among: string[][], least: number) => {
    let found: { a: string[]; b: string[]; score: number } | null = null;
    for (const a of among) for (const b of groups) {
      if (a === b || a.length + b.length > size) continue;
      const s = score(a, b);
      // Between equals the smaller result wins, so that groups stay even.
      if (s >= least && (!found || s > found.score || (s === found.score && a.length + b.length < found.a.length + found.b.length))) found = { a, b, score: s };
    }
    return found;
  };
  for (let pair = best(groups, ENOUGH); pair; pair = best(groups, ENOUGH)) join(pair.a, pair.b);
  // A chat for a single requirement costs the most: it joins whatever is closest.
  while (groups.length > chats || (groups.length > 1 && groups.some((g) => g.length === 1))) {
    const small = Math.min(...groups.map((g) => g.length));
    const pair = best(groups.filter((g) => g.length === small), 0);
    if (pair) { join(pair.a, pair.b); continue; }
    if (groups.length <= chats) break;
    // No two fit together whole: the smallest is handed out one by one.
    const loose = groups.find((g) => g.length === small)!;
    groups = groups.filter((g) => g !== loose);
    for (const id of loose) {
      const to = groups.filter((g) => g.length < size).sort((a, b) => score([id], b) - score([id], a) || a.length - b.length)[0];
      to.push(id);
    }
  }
  const at = new Map(taken.map((x, i) => [x.id, i]));
  return {
    groups: groups.map((ids) => ids.sort((a, b) => at.get(a)! - at.get(b)!)).sort((a, b) => at.get(a[0])! - at.get(b[0])!).map((ids) => ({ ids, reason: reasonOf(ids.map((id) => of.get(id)!)) })),
    left: items.slice(chats * size).map((x) => x.id),
  };
}

function reasonOf(list: Traits[]): string {
  if (list.length < 2) return '';
  const all = (key: keyof Traits) => [...list[0][key]].filter((x) => list.every((t) => t[key].has(x)));
  const files = all('files'); const labels = all('labels'); const words = all('words');
  if (files.length) return `都提到 ${files.slice(0, 2).join('、')}`;
  if (labels.length) return `都带标签 ${labels.slice(0, 2).join('、')}`;
  if (words.length) return '标题相似';
  const some = list.some((a, i) => list.some((b, j) => j > i && alike(a, b) >= ENOUGH));
  return some ? '有几条相似，其余放在一起省一个对话' : '没有明显相似的，放在一起省一个对话';
}
