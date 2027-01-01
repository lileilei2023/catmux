import { useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type MouseEvent } from 'react';
import {
  createFile, downloadUrl, duplicateFile, listFolder, renameFile, revealFile, searchFiles, trashFile,
  type FileEntry, type FileSearchResult, type RevealApp,
} from '../api/fileApi';
import { errorText } from '../api/request';
import { useHereName } from '../store/place';
import { useRelay } from '../store/RelayContext';
import { joinPath, movePaths, nameOf, parentOf, stemLength, vscodeRemoteLink } from '../utils/files';
import { copyToClipboard } from '../utils/format';
import { ContextMenu, useContextMenu, type ContextMenuEntry } from './ContextMenu';
import { FileTypeBadge, Icon } from './Icon';

type Listing = FileEntry[] | 'loading' | { error: string };
type Edit = { kind: 'rename'; path: string } | { kind: 'create'; dir: string; directory: boolean };

const MAC = typeof navigator !== 'undefined' && /Mac|iP(hone|ad)/.test(navigator.platform);
const KEYS = MAC ? { trash: '⌘⌫', path: '⌥⌘C', relative: '⌥⇧⌘C' } : { trash: 'Ctrl+⌫', path: 'Ctrl+Alt+C', relative: 'Ctrl+Alt+Shift+C' };

/** A name typed in place. Enter takes it; Escape or leaving drops it. */
function NameInput({ initial, directory, onSubmit, onCancel }: {
  initial: string;
  directory: boolean;
  /** Says whether it worked; when not, the name stays to be corrected. */
  onSubmit: (name: string) => Promise<boolean>;
  onCancel: () => void;
}) {
  const ref = useRef<HTMLInputElement>(null);
  const busy = useRef(false);
  useLayoutEffect(() => {
    ref.current?.focus();
    ref.current?.setSelectionRange(0, stemLength(initial, directory));
  }, []);
  async function submit() {
    const name = ref.current!.value.trim();
    if (busy.current) return;
    if (!name || name === initial) return onCancel();
    busy.current = true;
    const ok = await onSubmit(name);
    busy.current = false;
    if (!ok) ref.current?.focus();
  }
  return <input ref={ref} type="text" className="tree-input" defaultValue={initial} spellCheck={false} autoComplete="off"
    aria-label={initial ? '新名字' : directory ? '文件夹名' : '文件名'} placeholder={directory ? '文件夹名' : '文件名'}
    onContextMenu={e => e.stopPropagation()}
    onBlur={() => { if (!busy.current && document.hasFocus()) onCancel(); }}
    onKeyDown={e => {
      e.stopPropagation();
      // Enter also picks a word while typing Chinese.
      if (e.nativeEvent.isComposing || e.keyCode === 229) return;
      if (e.key === 'Enter') { e.preventDefault(); void submit(); }
      if (e.key === 'Escape') { e.preventDefault(); onCancel(); }
    }} />;
}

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
  const { showToast, insertIntoComposer, openFilePreview, openFileTab, openPromptDialog, refreshDiff, remoteHosts, sessions, projects } = useRelay();
  const { menu, openMenu, closeMenu } = useContextMenu();
  const [listings, setListings] = useState<Record<string, Listing>>({});
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const [query, setQuery] = useState('');
  const [searching, setSearching] = useState(false);
  const [selected, setSelected] = useState('');
  const [edit, setEdit] = useState<Edit | null>(null);
  const [found, setFound] = useState<FileSearchResult | 'loading' | { error: string } | null>(null);
  /** Counts what was done here, so that the search asks again. */
  const [version, setVersion] = useState(0);
  const [toFocus, setToFocus] = useState<string | null>(null);
  const tree = useRef<HTMLDivElement>(null);
  /** Goes up when another folder is shown; what comes in late for the old one is dropped. */
  const place = useRef(0);

  const load = useCallback(async (dir: string) => {
    const at = place.current;
    setListings(prev => ({ ...prev, [dir]: Array.isArray(prev[dir]) ? prev[dir] : 'loading' }));
    let next: Listing;
    try { next = await listFolder(scope, id, dir); } catch (err) { next = { error: errorText(err) }; }
    if (at === place.current) setListings(prev => ({ ...prev, [dir]: next }));
  }, [scope, id]);

  useEffect(() => {
    place.current += 1;
    setListings({});
    setOpen({});
    setSelected('');
    setEdit(null);
    void load('');
    return () => { place.current += 1; };
  }, [load, workspace]);

  const needle = query.trim().toLowerCase();
  useEffect(() => {
    if (!needle) return setFound(null);
    const gone = new AbortController();
    setFound(prev => prev && typeof prev === 'object' && 'items' in prev ? prev : 'loading');
    const timer = window.setTimeout(() => {
      searchFiles(scope, id, needle, gone.signal).then(res => { if (!gone.signal.aborted) setFound(res); },
        err => { if (!gone.signal.aborted) setFound({ error: errorText(err) }); });
    }, 200);
    return () => { window.clearTimeout(timer); gone.abort(); };
  }, [needle, scope, id, workspace, version]);

  const rowOf = (path: string) => [...(tree.current?.querySelectorAll<HTMLElement>('[data-path]') ?? [])].find(x => x.dataset.path === path);
  useEffect(() => {
    if (toFocus === null) return;
    const row = rowOf(toFocus);
    row?.focus();
    row?.scrollIntoView({ block: 'nearest' });
    setToFocus(null);
  }, [toFocus]);

  function toggle(dir: string) {
    setOpen(prev => ({ ...prev, [dir]: !open[dir] }));
    if (!open[dir] && !Array.isArray(listings[dir])) void load(dir);
  }

  /** Opens a folder and those it is in. */
  async function unfold(dir: string) {
    const dirs = dir ? dir.split('/').map((_, i, parts) => parts.slice(0, i + 1).join('/')) : [];
    setOpen(prev => ({ ...prev, ...Object.fromEntries(dirs.map(x => [x, true])) }));
    await Promise.all(dirs.filter(x => !Array.isArray(listings[x])).map(load));
  }

  async function refresh() {
    setVersion(v => v + 1);
    await Promise.all(['', ...Object.keys(open).filter(d => open[d])].map(load));
  }

  function preview(path: string) {
    setSelected(path);
    void openFilePreview(id, path, scope);
  }

  const hereName = useHereName();
  const owner = (scope === 'sessions' ? sessions : projects).find(x => x.id === id);
  const host = owner?.remote_host_id ? remoteHosts.find(h => h.id === owner.remote_host_id) : undefined;
  const absolute = (path: string) => joinPath(workspace ?? owner?.cwd ?? '', path);
  // The server has the last word: behind a tunnel, this page cannot tell which machine it is on.
  const here = !owner?.remote_host_id && hereName === '本机' && /^(localhost|127\.0\.0\.1)$/.test(window.location.hostname);

  const copy = async (text: string) => showToast(await copyToClipboard(text) ? '已复制路径' : '复制失败');
  const reveal = (path: string, app: RevealApp) => revealFile(scope, id, path, app).catch(err => showToast(errorText(err)));

  /** Does it, then shows the folder it was done in with the result selected. */
  async function act(work: () => Promise<{ path: string }>, { from, moved, done }: { from?: string; moved?: boolean; done?: string }): Promise<boolean> {
    const at = place.current;
    let result: string;
    try { result = (await work()).path; } catch (err) { showToast(errorText(err)); return false; }
    if (at !== place.current) return true;
    const kept = done ? null : result;
    if (from !== undefined && moved) {
      setListings(prev => movePaths(prev, from, kept));
      setOpen(prev => movePaths(prev, from, kept));
    }
    await load(parentOf(from ?? result));
    if (at !== place.current) return true;
    setVersion(v => v + 1);
    if (changed?.length) void refreshDiff(id);
    setSelected(prev => kept ?? (from !== undefined && (prev === from || prev.startsWith(from + '/')) ? '' : prev));
    setToFocus(kept);
    if (done) showToast(done);
    return true;
  }

  async function startCreate(dir: string, directory: boolean) {
    setQuery('');
    setSearching(false);
    await unfold(dir);
    setEdit({ kind: 'create', dir, directory });
  }

  async function finishEdit(name: string): Promise<boolean> {
    if (!edit) return true;
    if (/[\\/]/.test(name)) { showToast('名字里不能有斜杠'); return false; }
    const ok = edit.kind === 'rename'
      ? await act(() => renameFile(scope, id, edit.path, joinPath(parentOf(edit.path), name)), { from: edit.path, moved: true })
      : await act(() => createFile(scope, id, joinPath(edit.dir, name), edit.directory), {});
    if (ok) setEdit(null);
    return ok;
  }

  function cancelEdit() {
    setEdit(null);
    if (edit?.kind === 'rename') setToFocus(edit.path);
  }

  const duplicate = (path: string) => act(() => duplicateFile(scope, id, path), { from: path });

  function askTrash(path: string, directory: boolean) {
    openPromptDialog({
      mode: 'confirm', danger: true, title: `把「${nameOf(path)}」移到废纸篓？`, confirmLabel: '移到废纸篓',
      description: `${directory ? '里面的内容会一起移走。' : ''}可以从${owner?.remote_host_id ? `「${host?.name ?? '远程设备'}」的` : ''}废纸篓里找回。`,
      onConfirm: async () => { await act(() => trashFile(scope, id, path), { from: path, moved: true, done: `已把「${nameOf(path)}」移到废纸篓` }); },
    });
  }

  function download(path: string) {
    const link = document.createElement('a');
    link.href = downloadUrl(scope, id, path);
    link.download = nameOf(path);
    link.click();
  }

  function cite(path: string) {
    const ref = path.split('/').map(part => encodeURIComponent(part).replace(/[()']/g, char => '%' + char.charCodeAt(0).toString(16))).join('/');
    insertIntoComposer(`@${ref} `, 'append');
  }

  function entryMenu(path: string, directory: boolean): ContextMenuEntry[] {
    const dir = directory ? path : parentOf(path);
    const link = host && vscodeRemoteLink(host, absolute(path));
    const local = here ? {} : { disabled: true, hint: '仅本机' };
    return [
      directory
        ? { id: 'open', label: open[path] ? '收起' : '展开', icon: open[path] ? 'Folder' : 'FolderOpen', onSelect: () => toggle(path) }
        : { id: 'open', label: '打开', icon: 'Eye', onSelect: () => preview(path) },
      ...(!directory && scope === 'sessions'
        ? [{ id: 'tab', label: '在新标签打开', icon: 'PanelsTopLeft', onSelect: () => { setSelected(path); return openFileTab(id, path); } } satisfies ContextMenuEntry] : []),
      { id: 'cite', label: '在对话中引用', icon: 'ArrowUpRight', onSelect: () => cite(path) },
      { type: 'separator' },
      { id: 'new-file', label: '新建文件', icon: 'FilePlus', onSelect: () => startCreate(dir, false) },
      { id: 'new-folder', label: '新建文件夹', icon: 'FolderPlus', onSelect: () => startCreate(dir, true) },
      { id: 'duplicate', label: '创建副本', icon: 'CopyPlus', onSelect: async () => { await duplicate(path); } },
      { type: 'separator' },
      { id: 'copy-path', label: '复制路径', icon: 'Copy', shortcut: KEYS.path, onSelect: () => copy(absolute(path)) },
      { id: 'copy-relative', label: '复制相对路径', icon: 'Copy', shortcut: KEYS.relative, onSelect: () => copy(path) },
      ...(directory ? [] : [{ id: 'download', label: '下载', icon: 'Download', onSelect: () => download(path) } satisfies ContextMenuEntry]),
      { type: 'separator' },
      { id: 'finder', label: '在 Finder 中显示', icon: 'FolderSearch', onSelect: async () => { await reveal(path, 'finder'); }, ...local },
      { id: 'vscode', label: '用 VS Code 打开', icon: 'Code',
        onSelect: async () => { if (link) window.location.href = link; else await reveal(path, 'vscode'); }, ...(link ? {} : local) },
      { type: 'separator' },
      { id: 'rename', label: '重命名', icon: 'Pencil', shortcut: 'F2', onSelect: () => setEdit({ kind: 'rename', path }) },
      { id: 'trash', label: '移到废纸篓', icon: 'Trash2', shortcut: KEYS.trash, danger: true, onSelect: () => askTrash(path, directory) },
    ];
  }

  const openBlankMenu = (e: MouseEvent) => openMenu(e, [
    { id: 'new-file', label: '新建文件', icon: 'FilePlus', onSelect: () => startCreate('', false) },
    { id: 'new-folder', label: '新建文件夹', icon: 'FolderPlus', onSelect: () => startCreate('', true) },
    { type: 'separator' },
    { id: 'refresh', label: '刷新', icon: 'RotateCcw', onSelect: refresh },
    { id: 'copy-path', label: '复制路径', icon: 'Copy', onSelect: () => copy(workspace ?? owner?.cwd ?? '') },
  ]);

  function onRowKey(e: KeyboardEvent, path: string, directory: boolean) {
    const command = e.metaKey || e.ctrlKey;
    const go = (row: HTMLElement | undefined) => { if (row) { row.focus(); setSelected(row.dataset.path!); } };
    const all = [...(tree.current?.querySelectorAll<HTMLElement>('.tree-row[data-path]') ?? [])];
    const at = all.indexOf(e.currentTarget as HTMLElement);
    if (e.key === 'F2') setEdit({ kind: 'rename', path });
    else if (command && e.key === 'Backspace') askTrash(path, directory);
    // With Alt held, a Mac types another character than "c".
    else if (command && e.altKey && e.code === 'KeyC') void copy(e.shiftKey ? path : absolute(path));
    else if (command || e.altKey || e.shiftKey) return;
    else if (e.key === 'ArrowDown') go(all[at + 1]);
    else if (e.key === 'ArrowUp') go(all[at - 1]);
    else if (e.key === 'ArrowRight' && directory) { if (!open[path]) toggle(path); else if (all[at + 1]?.dataset.path?.startsWith(path + '/')) go(all[at + 1]); }
    else if (e.key === 'ArrowLeft') { if (directory && open[path]) toggle(path); else go(all.find(x => x.dataset.path === parentOf(path))); }
    else return;
    e.preventDefault();
    e.stopPropagation();
  }

  const dirty = new Set(changed);
  const within = (dir: string) => changed?.some(p => p.startsWith(dir + '/'));
  const shown = new Set<string>();

  function row(path: string, directory: boolean, depth: number, folder?: string): JSX.Element {
    const name = nameOf(path);
    const pad = { paddingLeft: 8 + depth * 15 };
    const icon = directory ? <Icon name={open[path] ? 'FolderOpen' : 'Folder'} size={16} className="dim" /> : <FileTypeBadge filename={name} />;
    if (edit?.kind === 'rename' && edit.path === path) {
      return <div key={path} className="tree-row is-editing" style={pad}>
        <span className="tree-caret" />{icon}<NameInput initial={name} directory={directory} onSubmit={finishEdit} onCancel={cancelEdit} />
      </div>;
    }
    const marked = directory ? within(path) : dirty.has(path);
    return <button key={path} type="button" data-path={path} className={`tree-row ${selected === path ? 'sel' : ''}`} style={pad} title={path}
      aria-expanded={directory ? !!open[path] : undefined}
      onClick={() => { if (directory) { setSelected(path); toggle(path); } else preview(path); }}
      onKeyDown={e => onRowKey(e, path, directory)}
      onContextMenu={e => { setSelected(path); openMenu(e, entryMenu(path, directory)); }}>
      <span className="tree-caret">{directory && <Icon name={open[path] ? 'ChevronDown' : 'ChevronRight'} size={13} />}</span>
      {icon}
      <span className="cut">{name}</span>
      {folder && <span className="cut tree-where">{folder}</span>}
      {marked && <span className="dot blue push" title="有改动" />}
    </button>;
  }

  function rows(dir: string, depth: number): JSX.Element[] {
    const list = listings[dir];
    const pad = { paddingLeft: 8 + depth * 15 };
    if (list === undefined || list === 'loading') return [<div key={dir + '/…'} className="tree-note" style={pad}>正在读取…</div>];
    if (!Array.isArray(list)) return [<div key={dir + '/!'} className="tree-note red" style={pad}>{list.error}</div>];
    const fresh = edit?.kind === 'create' && edit.dir === dir ? [<div key={dir + '/+'} className="tree-row is-editing" style={pad}>
      <span className="tree-caret" />
      <Icon name={edit.directory ? 'Folder' : 'FileText'} size={16} className="dim" />
      <NameInput key={String(edit.directory)} initial="" directory={edit.directory} onSubmit={finishEdit} onCancel={cancelEdit} />
    </div>] : [];
    if (!list.length && !fresh.length) return [<div key={dir + '/-'} className="tree-note" style={pad}>空目录</div>];
    return [...fresh, ...list.flatMap(entry => {
      const path = joinPath(dir, entry.name);
      const children = entry.directory && open[path] ? rows(path, depth + 1) : [];
      if (needle && !entry.name.toLowerCase().includes(needle) && !children.length) return [];
      shown.add(path);
      return [row(path, entry.directory, depth), ...children];
    })];
  }

  const opened = rows('', 0);
  function results(): JSX.Element {
    if (!found || found === 'loading') return <div className="tree-note">正在查找…</div>;
    if ('error' in found) return <div className="tree-note red">{found.error}</div>;
    const more = found.items.filter(path => !shown.has(path));
    return <>
      {more.map(path => row(path, false, 0, parentOf(path)))}
      {!more.length && <div className="tree-note">{found.items.length ? '没有更多匹配的文件' : '没有匹配的文件'}</div>}
      {found.truncated && <div className="tree-note">只显示最接近的一部分，多输入几个字可以缩小范围</div>}
    </>;
  }

  return <>
    <div className="row files-head">
      {searching
        ? <input type="text" autoFocus value={query} onChange={e => setQuery(e.target.value)} placeholder="按名字查找整个项目…" aria-label="查找文件"
            onKeyDown={e => {
              if (e.nativeEvent.isComposing) return;
              if (e.key === 'Escape') { setQuery(''); setSearching(false); }
              if (e.key === 'ArrowDown') { e.preventDefault(); tree.current?.querySelector<HTMLElement>('.tree-row[data-path]')?.focus(); }
            }} />
        : <b className="cut" title={workspace ?? undefined}>{title}</b>}
      <button type="button" className="icon push" title={searching ? '关闭查找' : '查找文件'} aria-label={searching ? '关闭查找' : '查找文件'}
        onClick={() => { setQuery(''); setSearching(!searching); }}>
        <Icon name={searching ? 'X' : 'Search'} size={14} />
      </button>
      <button type="button" className="icon" title="刷新目录" aria-label="刷新目录" onClick={() => void refresh()}>
        <Icon name="RotateCcw" size={14} />
      </button>
    </div>
    <div className="tree files-tree" ref={tree} onContextMenu={openBlankMenu}>
      {opened}
      {needle && <><div className="tree-group">整个项目</div>{results()}</>}
    </div>
    <ContextMenu menu={menu} onClose={closeMenu} />
  </>;
}
