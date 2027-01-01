import { rootOf, type Project, type RemoteHost, type Session } from '@relay/shared';

export interface ProjectNode {
  project: Project;
  lastActive: number;
  waiting: boolean;
  news: boolean;
  /** Pinned first, then by use; those in a group are under `groups`. */
  chats: Session[];
  groups: Array<[string, Session[]]>;
  archived: Session[];
  /** Lane chats by the chat they sit under; only the chats on top are in the lists above. Empty while searching. */
  kids: Map<string, Session[]>;
  /** Chats opened next to another one, by that one: they share its row. */
  sides: Map<string, Session[]>;
}
export interface MachineNode { host: RemoteHost | null; projects: ProjectNode[] }

const usedAt = (s: Session) => s.last_active_at ?? s.created_at;
const byUse = (a: Session, b: Session) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) || usedAt(b) - usedAt(a);

export function buildProjectTree({ projects, hosts, sessions, waiting, waitingProjects, news, pinned, hidden, query }: {
  projects: Project[];
  hosts: RemoteHost[];
  sessions: Session[];
  /** Chats and projects with an open question. */
  waiting: Set<string>;
  waitingProjects: Set<string>;
  news: Set<string>;
  pinned: string[];
  hidden: string[];
  query: string;
}): { machines: MachineNode[]; hidden: ProjectNode[] } {
  const needle = query.trim().toLowerCase();
  const nodes = new Map<string, ProjectNode>(projects.map(project => [project.id,
    { project, lastActive: 0, waiting: waitingProjects.has(project.id), news: false, chats: [], groups: [], archived: [], kids: new Map(), sides: new Map() }]));
  const nearest = parentFinder(sessions);
  const known = new Map(sessions.map(s => [s.id, s]));
  // What was sent out from a tab goes under the row that holds the tab.
  const above = (s: Session): string | null => { const at = needle ? null : nearest(s); return at && rootOf(sessions, known.get(at)!).id; };
  const groups = new Map<string, Map<string, Session[]>>();
  for (const s of sessions) {
    const node = nodes.get(s.project_id);
    if (!node) continue;
    if (!s.archived) {
      node.lastActive = Math.max(node.lastActive, usedAt(s));
      node.waiting ||= waiting.has(s.id) || s.status === 'needs_you';
      node.news ||= news.has(s.id);
    }
    const root = needle ? s : rootOf(sessions, s);
    if (root !== s) { node.sides.set(root.id, [...node.sides.get(root.id) ?? [], s]); continue; }
    const parent = above(s);
    if (parent) { node.kids.set(parent, [...node.kids.get(parent) ?? [], s]); continue; }
    const group = s.group_name?.trim();
    if (needle && !s.title.toLowerCase().includes(needle) && !group?.toLowerCase().includes(needle)) continue;
    if (s.archived) node.archived.push(s);
    else if (group && !s.pinned) {
      const own = groups.get(node.project.id) ?? new Map<string, Session[]>();
      own.set(group, [...own.get(group) ?? [], s]);
      groups.set(node.project.id, own);
    } else node.chats.push(s);
  }
  for (const [id, own] of groups) nodes.get(id)!.groups = [...own].map(([name, list]): [string, Session[]] => [name, list.sort(byUse)])
    .sort(([a], [b]) => a.localeCompare(b, 'zh-CN'));

  const list = [...nodes.values()].filter(n => !needle || n.project.name.toLowerCase().includes(needle)
    || n.chats.length || n.groups.length || n.archived.length);
  for (const n of list) { n.chats.sort(byUse); n.archived.sort(byUse); for (const kids of n.kids.values()) kids.sort(byUse); }
  const rank = (n: ProjectNode) => { const at = pinned.indexOf(n.project.id); return at < 0 ? Infinity : at; };
  list.sort((a, b) => (rank(a) === rank(b) ? 0 : rank(a) - rank(b)) || b.lastActive - a.lastActive || a.project.name.localeCompare(b.project.name, 'zh-CN'));

  // A search looks everywhere, also in what was put away.
  const away = needle ? [] : list.filter(n => hidden.includes(n.project.id));
  const shown = list.filter(n => !away.includes(n));
  // A project whose machine was removed, or is not loaded yet, is listed with the local ones.
  const hostOf = (n: ProjectNode) => hosts.find(h => h.id === n.project.remote_host_id)?.id ?? null;
  const machines = [null, ...hosts].map((host): MachineNode => ({ host, projects: shown.filter(n => hostOf(n) === (host?.id ?? null)) }));
  const used = (m: MachineNode) => Math.max(0, ...m.projects.map(n => n.lastActive));
  return { machines: machines.filter(m => m.projects.length).sort((a, b) => used(b) - used(a)), hidden: away };
}

/**
 * The chat a chat is shown under: the nearest one it was sent out from that is in the same project and,
 * like itself, archived or not. A lane whose chat was archived or deleted moves up, never out of sight.
 */
export function parentFinder(sessions: Session[]): (s: Session) => string | null {
  const byId = new Map(sessions.map(s => [s.id, s]));
  const nearest = (s: Session): string | null => {
    const seen = new Set([s.id]);
    for (let at = byId.get(s.origin_session_id ?? ''); at && !seen.has(at.id); at = byId.get(at.origin_session_id ?? '')) {
      if (at.project_id === s.project_id && Boolean(at.archived) === Boolean(s.archived)) return at.id;
      seen.add(at.id);
    }
    return null;
  };
  // Relay refuses loops; should one be in the data anyway, its chats all stay on top rather than vanish.
  const looped = (s: Session) => {
    const seen = new Set<string>();
    for (let at: string | null = nearest(s); at; at = nearest(byId.get(at)!)) {
      if (at === s.id) return true;
      if (seen.has(at)) return false;
      seen.add(at);
    }
    return false;
  };
  return (s) => (looped(s) ? null : nearest(s));
}

export interface LaneSummary { total: number; running: number; waiting: number; ids: Set<string> }

/** What the lane chats under a chat are doing, at any depth: for a folded row. */
export function laneSummary(id: string, kids: Map<string, Session[]>, waiting: Set<string>): LaneSummary {
  const out: LaneSummary = { total: 0, running: 0, waiting: 0, ids: new Set() };
  const walk = (at: string) => {
    for (const s of kids.get(at) ?? []) {
      if (out.ids.has(s.id)) continue;
      out.ids.add(s.id);
      out.total += 1;
      if (!s.archived && (s.status === 'needs_you' || waiting.has(s.id))) out.waiting += 1;
      else if (s.status === 'running') out.running += 1;
      walk(s.id);
    }
  };
  walk(id);
  return out;
}

/** Two letters and a steady warm colour, so a project is found by eye. */
export function projectBadge(name: string): { text: string; hue: number } {
  const words = name.split(/[\s\-_./]+/).filter(Boolean);
  const text = (/[^\x00-\x7f]/.test(name[0] ?? '') ? name.slice(0, 1)
    : words.length > 1 ? words[0][0] + words[1][0] : name.slice(0, 2)).toUpperCase();
  let hash = 0;
  for (const c of name) hash = (hash * 31 + c.codePointAt(0)!) >>> 0;
  return { text, hue: [14, 32, 48, 82, 150, 190, 262, 338][hash % 8] };
}
