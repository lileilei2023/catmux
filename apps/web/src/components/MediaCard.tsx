import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { mediaKind, type ReadFileResponse, type TranscriptImage } from '@relay/shared';
import { apiClient } from '../api/client';
import { ApiError } from '../api/request';
import { useRelay } from '../store/RelayContext';
import { Icon } from './Icon';

export const PdfPreview = lazy(() => import('./PdfPreview'));

const durationText = (seconds: number) => !Number.isFinite(seconds) ? '' :
  Math.floor(seconds / 60) + ':' + String(Math.floor(seconds) % 60).padStart(2, '0');

// Share one observer across a long chat and its progress panel.
let observer: IntersectionObserver | undefined;
const watched = new WeakMap<Element, () => void>();
function near(node: Element, show: () => void) {
  if (typeof IntersectionObserver === 'undefined') { show(); return () => {}; }
  observer ??= new IntersectionObserver(entries => {
    for (const entry of entries) if (entry.isIntersecting) {
      observer?.unobserve(entry.target);
      watched.get(entry.target)?.();
      watched.delete(entry.target);
    }
  }, { rootMargin: '240px' });
  watched.set(node, show);
  observer.observe(node);
  return () => { observer?.unobserve(node); watched.delete(node); };
}

export function MediaCard({ session, file, artifact, image }: {
  session: string; file: string; artifact?: number; image?: TranscriptImage;
}) {
  const { setFilePreview } = useRelay();
  const kind = image ? 'image' : mediaKind(file);
  const anchor = useRef<HTMLSpanElement>(null);
  const [visible, setVisible] = useState(false);
  const [resolved, setResolved] = useState<ReadFileResponse | null>(null);
  const [broken, setBroken] = useState('');
  const [duration, setDuration] = useState('');
  useEffect(() => anchor.current && !visible ? near(anchor.current, () => setVisible(true)) : undefined, [visible]);
  useEffect(() => {
    if (!visible || image) return;
    let active = true;
    setResolved(null);
    setBroken('');
    setDuration('');
    const lookup = artifact ? apiClient.readArtifactFile(session, artifact) : apiClient.readFile('sessions', session, file);
    void lookup.then(answer => { if (active) setResolved(answer); }, err => {
      if (active) setBroken(err instanceof ApiError && err.status === 404 ? '文件已移走或不存在' :
        err instanceof Error ? err.message : '无法读取文件');
    });
    return () => { active = false; };
  }, [visible, image, session, file, artifact]);
  if (!kind) return null;
  const url = image ? image.url : resolved?.raw_url;
  const error = image?.reason || broken;
  const name = file.split('/').at(-1) || file;
  return <span ref={anchor} className="media-card" title={file}>
    <button type="button" className="media-open" disabled={!url} onClick={() => {
      if (url) setFilePreview({ path: resolved?.path ?? file, content: resolved?.content ?? '', raw_url: url, scope: 'sessions', id: session });
    }}>
      <span className="media-face">
        {!visible || !url || error ? <Icon name={kind === 'image' ? 'Image' : 'FileText'} size={23} />
          : kind === 'image' ? <img src={url} loading="lazy" alt="" onError={() => setBroken('图片已移走、损坏或格式不受支持')} />
          : kind === 'pdf' ? <Suspense fallback={<span className="media-note">PDF</span>}><PdfPreview key={url} url={url} thumbnail /></Suspense>
          : kind === 'video' ? <video src={url} preload="metadata" muted playsInline
            onLoadedMetadata={e => { setDuration(durationText(e.currentTarget.duration)); if (e.currentTarget.duration > 0.05) e.currentTarget.currentTime = 0.04; }}
            onError={() => setBroken('浏览器不能播放此视频；可打开后下载')} />
          : <><Icon name="FileText" size={23} /><audio src={url} preload="metadata"
            onLoadedMetadata={e => setDuration(durationText(e.currentTarget.duration))}
            onError={() => setBroken('浏览器不能播放此音频；可打开后下载')} /></>}
      </span>
      <span className="row media-label"><span className="cut">{name}</span>{duration && <small>{duration}</small>}</span>
    </button>
    {error && <small className="media-note" role="status">{error}</small>}
  </span>;
}
