import type { Project, RemoteHost, Session } from '@relay/shared';

export interface ProjectNode {
  project: Project;
  lastActive: number;
  waiting: boolean;
  news: boolean;
  /** Pinned first, then by use; those in a group are under `groups`. */
  chats: Session[];
  groups: Array<[string, Session[]]>;
  archived: Session[];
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
    { project, lastActive: 0, waiting: waitingProjects.has(project.id), news: false, chats: [], groups: [], archived: [] }]));
  const groups = new Map<string, Map<string, Session[]>>();
  for (const s of sessions) {
    const node = nodes.get(s.project_id);
    if (!node) continue;
    if (!s.archived) {
      node.lastActive = Math.max(node.lastActive, usedAt(s));
      node.waiting ||= waiting.has(s.id) || s.status === 'needs_you';
      node.news ||= news.has(s.id);
    }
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
  for (const n of list) { n.chats.sort(byUse); n.archived.sort(byUse); }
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

/** Two letters and a steady warm colour, so a project is found by eye. */
export function projectBadge(name: string): { text: string; hue: number } {
  const words = name.split(/[\s\-_./]+/).filter(Boolean);
  const text = (/[^\x00-\x7f]/.test(name[0] ?? '') ? name.slice(0, 1)
    : words.length > 1 ? words[0][0] + words[1][0] : name.slice(0, 2)).toUpperCase();
  let hash = 0;
  for (const c of name) hash = (hash * 31 + c.codePointAt(0)!) >>> 0;
  return { text, hue: [14, 32, 48, 82, 150, 190, 262, 338][hash % 8] };
}
