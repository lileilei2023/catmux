import type { Artifact } from '@relay/shared';


export interface ArtifactFolder { name: string; items: Artifact[] }
export interface ArtifactSection {
  key: 'out' | 'group' | 'edited' | 'sent' | 'temp' | 'report' | 'other';
  /** Of one of the user's own groups, its name. */
  id: string;
  label: string;
  count: number;
  /** By folder, for what has many; otherwise one folder without a name. */
  folders: ArtifactFolder[];
}

const ORDER: ArtifactSection['key'][] = ['out', 'group', 'edited', 'report', 'other', 'sent', 'temp'];
const LABEL = { out: '给你看的', edited: '改过的文件', report: '检查报告', other: '其他', sent: '你发的附件', temp: '临时文件' };

const groupOf = (a: Artifact): string => { const g = a.meta?.group; return typeof g === 'string' ? g.trim() : ''; };
const folderOf = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf('/')));

/**
 * What a chat left behind, sorted by what it is for. `roots` are the folders the chat works in: their paths are
 * shown from there. What a model wrote for the user comes first, scratch work last.
 */
export function artifactSections(list: Artifact[], roots: string[]): ArtifactSection[] {
  const found = new Map<string, { key: ArtifactSection['key']; label: string; folders: Map<string, Artifact[]> }>();
  const put = (key: ArtifactSection['key'], label: string, folder: string, a: Artifact) => {
    const id = key === 'group' ? `group:${label}` : key;
    const section = found.get(id) ?? { key, label, folders: new Map<string, Artifact[]>() };
    found.set(id, section);
    section.folders.set(folder, [...section.folders.get(folder) ?? [], a]);
  };
  const bases = roots.map((r) => r.replace(/\/+$/, '')).filter(Boolean).sort((a, b) => b.length - a.length);
  for (const a of list) {
    const ref = a.path_or_ref;
    const own = groupOf(a);
    if (own) { put('group', own, '', a); continue; }
    if (a.kind === 'gate_report') { put('report', LABEL.report, '', a); continue; }
    const out = /\/(?:\.relay|\.relay-data|\.saidone|relay-out-\d+)\/out\/[\w-]+\/(.*)$/.exec(ref) ?? /\/relay-out-\d+\/[\w-]+\/(.*)$/.exec(ref);
    if (out) { put('out', LABEL.out, folderOf(out[1]), a); continue; }
    if (/\/relay-upload[.-][\w-]+\//.test(ref)) { put('sent', LABEL.sent, '', a); continue; }
    const base = bases.find((b) => ref.startsWith(`${b}/`));
    if (base) { put('edited', LABEL.edited, folderOf(ref.slice(base.length + 1)) || '项目根目录', a); continue; }
    if (/^(\/private)?(\/tmp|\/var\/folders)\//.test(ref)) { put('temp', LABEL.temp, folderOf(ref).split('/').slice(-2).join('/'), a); continue; }
    if (a.kind === 'file_create' || a.kind === 'file_edit') put('edited', LABEL.edited, folderOf(ref) || '项目根目录', a);
    else put('other', LABEL.other, '', a);
  }
  return [...found].map(([id, s]) => {
    const folders = [...s.folders].map(([name, items]): ArtifactFolder => ({ name, items })).sort((a, b) => Number(Boolean(a.name)) - Number(Boolean(b.name)) || a.name.localeCompare(b.name, 'zh-CN', { numeric: true }));
    return { key: s.key, id, label: s.label, count: folders.reduce((n, f) => n + f.items.length, 0), folders };
  }).sort((a, b) => ORDER.indexOf(a.key) - ORDER.indexOf(b.key) || a.label.localeCompare(b.label, 'zh-CN'));
}

