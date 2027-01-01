import { Suspense, useMemo, useState } from 'react';
import { useRelay, type FilePreviewModalData } from '../store/RelayContext';
import { copyToClipboard, highlightCodeLine } from '../utils/format';
import { linkedPath, previewKind, siblingUrl } from '../utils/preview';
import { Icon } from './Icon';
import { MarkdownBlock, type MarkdownFiles } from './MarkdownBlock';
import { PdfPreview } from './MediaCard';

function Source({ text }: { text: string }) {
  return <div className="editor preview-source"><pre>
    {text.replace(/\r\n/g, '\n').split('\n').map((line, i) => <span key={i} className="editor-line-ctx">
      <span className="no">{i + 1}</span>{highlightCodeLine(line)}
    </span>)}
  </pre></div>;
}

/** A file of the workspace, wherever it was opened from: rendered when it can be, with its source one click away. */
export function FilePreview({ file, onClose }: { file: FilePreviewModalData; onClose: () => void }) {
  const { showToast, openFilePreview } = useRelay();
  const { path, content, raw_url: url, scope, id } = file;
  const kind = url ? previewKind(path) : 'source';
  const [source, setSource] = useState(false);
  const [broken, setBroken] = useState(false);
  const rendered = kind !== 'source' && !source;
  const [zoom, setZoom] = useState(false);
  const playing = kind === 'video' || kind === 'audio';
  const hasSource = kind === 'source' || content !== '';
  const download = url && (url + (url.includes('?') ? '&' : '?') + 'download=1');

  const files = useMemo<MarkdownFiles>(() => ({
    image: src => { const to = linkedPath(path, src); return to && url && previewKind(to) === 'image' ? siblingUrl(url, to) : null; },
    link: target => {
      const to = linkedPath(path, target);
      return to ? () => void openFilePreview(id, to, scope, url?.includes('/raw/main/') ? 'main' : undefined) : null;
    },
  }), [path, url, scope, id, openFilePreview]);

  return <div className="overlay" onClick={e => { if (e.target === e.currentTarget) onClose(); }}>
    <section className={`modal wide preview ${kind === 'page' || kind === 'pdf' ? 'is-page' : ''}`} role="dialog" aria-modal="true" aria-label="文件预览">
      <div className="row modalhead">
        <div className="grow">
          <h2 className="cut" title={path}>{path}</h2>
          {file.truncated && (source || kind !== 'page') && <small className="orange">文件较大，只显示前 256 KB</small>}
        </div>
        {kind !== 'source' && hasSource && <div className="segment" role="group" aria-label="显示方式">
          <button type="button" aria-pressed={!source} onClick={() => setSource(false)}>预览</button>
          <button type="button" aria-pressed={source} onClick={() => setSource(true)}>源码</button>
        </div>}
        {kind === 'image' && <button type="button" className="btn tiny" aria-pressed={zoom} onClick={() => setZoom(v => !v)}>{zoom ? '适应窗口' : '放大'}</button>}
        {playing && <a className="btn tiny" href={download}>下载</a>}
        {url && <a className="icon" href={url} target="_blank" rel="noopener noreferrer"
          aria-label="在新标签页打开" title="在新标签页打开"><Icon name="ExternalLink" size={15} /></a>}
        {hasSource && <button type="button" className="icon" aria-label="复制内容" title="复制内容"
          onClick={async () => showToast(await copyToClipboard(content) ? '文件内容已复制' : '复制失败')}><Icon name="Copy" size={15} /></button>}
        <button type="button" className="icon" aria-label="关闭" autoFocus onClick={onClose}><Icon name="X" size={17} /></button>
      </div>
      {!rendered ? <Source text={content} />
        : kind === 'markdown' ? <div className="preview-md"><MarkdownBlock text={content} onCopy={showToast} files={files} /></div>
        // The answer carries the same sandbox in its headers. Never add allow-same-origin: the page would become part of Relay.
        : kind === 'page' ? <iframe className="preview-page" title={path} src={url} sandbox="allow-scripts allow-popups" referrerPolicy="no-referrer" />
        : kind === 'pdf' ? <Suspense fallback={<span className="media-note">正在打开 PDF…</span>}><PdfPreview url={url!} /></Suspense>
        : playing ? <div className="preview-player">
          {kind === 'video' ? <video src={url} controls playsInline preload="metadata" onError={() => setBroken(true)} />
            : <audio src={url} controls preload="metadata" onError={() => setBroken(true)} />}
          {broken && <div className="notice err">浏览器无法解码此文件，或文件已移走。<a href={download}>下载文件</a></div>}
        </div>
        : broken ? <div className="notice err">图片无法显示：文件可能已损坏、已移走，或超过 10 MB。</div>
        : <div className={`preview-image${zoom ? ' is-zoomed' : ''}`}><img src={url} alt={path} onError={() => setBroken(true)} /></div>}
    </section>
  </div>;
}
