import { useCallback, useEffect, useState } from 'react';
import { requestJson } from '../api/request';
import { useRelay } from '../store/RelayContext';
import { copyToClipboard } from '../utils/format';
import { ContextMenu, useContextMenu } from './ContextMenu';
import { FileTypeBadge, Icon } from './Icon';

interface Entry { name: string; directory: boolean }
type Listing = Entry[] | 'loading' | { error: string };

/** The project's folder: lazily listed, over SSH when the project is remote. */
export function FilesPanel({ scope, id, title, changed, workspace }: {
  scope: 'sessions' | 'projects';
  id: string;
  title: string;
  /** Paths changed in this chat, shown with a dot. */
  changed?: string[];
  /** Changes when the chat moves between the main checkout and a worktree. */
  workspace?: string | null;
}) {
  const { showToast, insertIntoComposer, setFilePreview, useMock } = useRelay();
  const { menu, openMenu, closeMenu } = useContextMenu();
  const [listings, setListings] = useState<Record<string, Listing>>({});
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const [query, setQuery] = useState('');
  const [searching, setSearching] = useState(false);
  const [selected, setSelected] = useState('');

  const load = useCallback(async (dir: string) => {
    setListings(prev => ({ ...prev, [dir]: Array.isArray(prev[dir]) ? prev[dir] : 'loading' }));
    let next: Listing;
    try {
      const res = await requestJson<{ items: Entry[] }>(
        `/api/${scope}/${encodeURIComponent(id)}/tree?path=${encodeURIComponent(dir)}`);
      next = res.items;
    } catch (err) {
      next = { error: err instanceof Error ? err.message : String(err) };
    }
    return () => setListings(prev => ({ ...prev, [dir]: next }));
  }, [scope, id]);

  useEffect(() => {
    let stale = false;
    setListings({});
    setOpen({});
    setSelected('');
    if (!useMock) void load('').then(apply => { if (!stale) apply(); });
    return () => { stale = true; };
  }, [load, workspace, useMock]);

  async function toggle(dir: string) {
    const next = !open[dir];
    setOpen(prev => ({ ...prev, [dir]: next }));
    if (next && !Array.isArray(listings[dir])) (await load(dir))();
  }

  async function refresh() {
    const dirs = ['', ...Object.keys(open).filter(d => open[d])];
    for (const apply of await Promise.all(dirs.map(load))) apply();
  }

  async function preview(path: string) {
    setSelected(path);
    try {
      setFilePreview(await requestJson(`/api/${scope}/${encodeURIComponent(id)}/file?path=${encodeURIComponent(path)}`));
    } catch (err) {
      showToast(`无法预览：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const needle = query.trim().toLowerCase();
  const dirty = new Set(changed);
  const within = (dir: string) => changed?.some(p => p.startsWith(dir + '/'));

  function rows(dir: string, depth: number): JSX.Element[] {
    const list = listings[dir];
    const pad = { paddingLeft: 8 + depth * 15 };
    if (list === undefined || list === 'loading') return [<div key={dir + '/…'} className="tree-note" style={pad}>正在读取…</div>];
    if (!Array.isArray(list)) return [<div key={dir + '/!'} className="tree-note red" style={pad}>{list.error}</div>];
    if (!list.length) return [<div key={dir + '/-'} className="tree-note" style={pad}>空目录</div>];
    return list.flatMap(entry => {
      const path = dir ? `${dir}/${entry.name}` : entry.name;
      const children = entry.directory && open[path] ? rows(path, depth + 1) : [];
      if (needle && !entry.name.toLowerCase().includes(needle) && !children.length) return [];
      const marked = entry.directory ? within(path) : dirty.has(path);
      return [
        <button key={path} type="button" className={`tree-row ${selected === path ? 'sel' : ''}`} style={pad} title={path}
          aria-expanded={entry.directory ? !!open[path] : undefined}
          onClick={() => void (entry.directory ? toggle(path) : preview(path))}
          onContextMenu={e => openMenu(e, [
            { id: 'cite', label: '在对话中引用', icon: 'ArrowUpRight', onSelect: () => insertIntoComposer(`@${path} `, 'append') },
            { id: 'copy', label: '复制相对路径', icon: 'Copy', onSelect: async () => { showToast(await copyToClipboard(path) ? '已复制路径' : '复制失败'); } },
          ])}>
          <span className="tree-caret">{entry.directory && <Icon name={open[path] ? 'ChevronDown' : 'ChevronRight'} size={13} />}</span>
          {entry.directory
            ? <Icon name={open[path] ? 'FolderOpen' : 'Folder'} size={16} className="dim" />
            : <FileTypeBadge filename={entry.name} />}
          <span className="cut">{entry.name}</span>
          {marked && <span className="dot blue push" title="有改动" />}
        </button>,
        ...children,
      ];
    });
  }

  if (useMock) return <div className="box"><p>演示模式没有真实目录。</p></div>;
  return <>
    <div className="row files-head">
      {searching
        ? <input type="text" autoFocus value={query} onChange={e => setQuery(e.target.value)} placeholder="筛选已展开目录里的文件…" aria-label="筛选文件"
            onKeyDown={e => { if (e.key === 'Escape') { setQuery(''); setSearching(false); } }} />
        : <b className="cut" title={workspace ?? undefined}>{title}</b>}
      <button type="button" className="icon push" title={searching ? '关闭筛选' : '筛选文件'} aria-label={searching ? '关闭筛选' : '筛选文件'}
        onClick={() => { setQuery(''); setSearching(!searching); }}>
        <Icon name={searching ? 'X' : 'Search'} size={14} />
      </button>
      <button type="button" className="icon" title="刷新目录" aria-label="刷新目录" onClick={() => void refresh()}>
        <Icon name="RotateCcw" size={14} />
      </button>
    </div>
    <div className="tree">{rows('', 0)}</div>
    <ContextMenu menu={menu} onClose={closeMenu} />
  </>;
}
