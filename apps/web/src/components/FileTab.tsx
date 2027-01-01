import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ChatTab, ReadFileResponse, Session, SessionEvent } from '@relay/shared';
import { apiClient } from '../api/client';
import { errorText } from '../api/request';
import { useRelay } from '../store/RelayContext';
import { basename, copyToClipboard } from '../utils/format';
import { citePath, previewKind } from '../utils/preview';
import { FileBody, FileViewSwitch, useFileView } from './FilePreview';
import { Icon } from './Icon';

/** Long enough for the tools of one step to finish together. */
const SETTLE_MS = 500;
const NOTHING = { path: '', content: '' };

function lastResult(events: SessionEvent[] | undefined): number {
  for (let i = (events?.length ?? 0) - 1; i >= 0; i -= 1) if (events![i].kind === 'tool_result') return events![i].id;
  return 0;
}

/** A file of the chat's workspace, read again whenever the chat may have changed it. */
export function FileTab({ tab, session, shown }: { tab: ChatTab; session: Session; shown: boolean }) {
  const { eventsBySession, diffBySession, insertIntoComposer, openFileTab, showToast } = useRelay();
  const path = tab.path!;
  const [file, setFile] = useState<ReadFileResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [version, setVersion] = useState(0);
  const view = useFileView(file ?? { ...NOTHING, path });
  const kind = previewKind(path);
  const playing = kind === 'video' || kind === 'audio';
  const before = useRef<ReadFileResponse | null>(null);
  const turn = useRef(0);

  const load = useCallback(async (asked: boolean) => {
    const mine = ++turn.current;
    setBusy(true);
    try {
      const next = await apiClient.readFile('sessions', session.id, path);
      if (mine !== turn.current) return;
      const old = before.current;
      const same = old?.content === next.content && old.truncated === next.truncated;
      before.current = next;
      setError(null);
      if (!same) setFile(next);
      // What the browser fetches by itself does not say whether it changed. A page would lose its place and a film its moment.
      if (old && (asked || (kind === 'page' ? !same : kind === 'image' || kind === 'pdf'))) setVersion(v => v + 1);
    } catch (err) {
      if (mine === turn.current) setError(errorText(err));
    } finally { if (mine === turn.current) setBusy(false); }
  }, [session.id, path, kind]);

  // Pictures wait for the end of the turn, or they would flicker with every step.
  const step = kind === 'image' || kind === 'pdf' || playing ? 0 : lastResult(eventsBySession[session.id]);
  const running = session.status === 'running';
  const diff = diffBySession[session.id];
  useEffect(() => {
    if (!shown) return;
    const timer = window.setTimeout(() => void load(false), before.current ? SETTLE_MS : 0);
    return () => window.clearTimeout(timer);
  }, [shown, step, running, diff, load]);

  // Some browsers forget the place in what was hidden, and new text can move it.
  const place = useRef<{ el: Element; top: number; left: number } | null>(null);
  useLayoutEffect(() => {
    const at = place.current;
    if (shown && at?.el.isConnected && (at.el.scrollTop !== at.top || at.el.scrollLeft !== at.left)) at.el.scrollTo(at.left, at.top);
  }, [shown, file, version]);

  const follow = useCallback((to: string) => void openFileTab(session.id, to), [openFileTab, session.id]);
  const raw = `/api/sessions/${encodeURIComponent(session.id)}/raw/work/${path.split('/').map(encodeURIComponent).join('/')}`;
  const folders = path.split('/').slice(0, -1);
  return <section className="tab-file" aria-label={path}>
    <div className="row file-bar">
      <div className="crumbs" title={path}>{folders.length > 0 && <span className="cut">{folders.join(' / ')} /</span>}<b className="cut">{basename(path)}</b></div>
      {view.cutShort && <small>文件较大，只显示前 256 KB</small>}
      <span className="push" />
      {file && <FileViewSwitch view={view} />}
      <button type="button" className="icon" aria-label="在对话中引用" title="在对话中引用" disabled={session.archived} onClick={() => insertIntoComposer(citePath(path))}><Icon name="TextQuote" size={15} /></button>
      <button type="button" className="icon" aria-label="复制路径" title="复制路径"
        onClick={async () => showToast(await copyToClipboard(path) ? '已复制路径' : '复制失败')}><Icon name="Copy" size={15} /></button>
      <a className="icon" href={raw} download={basename(path)} aria-label="下载" title="下载"><Icon name="Download" size={15} /></a>
      <button type="button" className="icon" aria-label="刷新" title="刷新" disabled={busy} onClick={() => void load(true)}><Icon name="RotateCcw" size={15} /></button>
    </div>
    {error && <div className="notice err" role="alert">{file ? '没有读到最新内容' : '打不开这个文件'}：{error}</div>}
    {file ? <div className="file-body" onScrollCapture={e => {
      const el = e.target as Element;
      if (shown && el.clientHeight) place.current = { el, top: el.scrollTop, left: el.scrollLeft };
    }}><FileBody file={file} view={view} version={version} onLink={follow} /></div>
      : !error && <div className="media-note" role="status">正在读取…</div>}
  </section>;
}
