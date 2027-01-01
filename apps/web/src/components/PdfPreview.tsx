import { useEffect, useRef, useState } from 'react';
import { getDocument, GlobalWorkerOptions, type PDFDocumentProxy } from 'pdfjs-dist';
import worker from 'pdfjs-dist/build/pdf.worker.min.mjs?url';

GlobalWorkerOptions.workerSrc = worker;

export default function PdfPreview({ url, thumbnail = false }: { url: string; thumbnail?: boolean }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [pdf, setPdf] = useState<PDFDocumentProxy | null>(null);
  const [page, setPage] = useState(1);
  const [error, setError] = useState(false);
  useEffect(() => {
    let active = true;
    setError(false);
    const task = getDocument({ url, disableAutoFetch: true, disableStream: true });
    void task.promise.then(document => { if (active) { setPdf(document); setPage(p => Math.min(p, document.numPages)); } }, () => { if (active) setError(true); });
    return () => { active = false; void task.destroy(); };
  }, [url]);
  useEffect(() => {
    if (!pdf) return;
    let active = true;
    let cancel: (() => void) | undefined;
    void pdf.getPage(page).then(async sheet => {
      const surface = canvas.current;
      if (!active || !surface) return;
      const base = sheet.getViewport({ scale: 1 });
      const viewport = sheet.getViewport({ scale: (thumbnail ? 132 : 1000) / base.width });
      surface.width = Math.ceil(viewport.width);
      surface.height = Math.ceil(viewport.height);
      const task = sheet.render({ canvas: surface, viewport });
      cancel = () => task.cancel();
      await task.promise;
    }).catch(() => { if (active) setError(true); });
    return () => { active = false; cancel?.(); };
  }, [pdf, page, thumbnail]);
  if (error) return <span className="media-note">PDF 无法读取，文件可能已移走、损坏或需要密码。</span>;
  return <span className={thumbnail ? 'pdf-mini' : 'pdf-reader'}>
    {!thumbnail && pdf && <span className="row pdf-pages" role="group" aria-label="PDF 翻页">
      <button type="button" className="btn tiny" disabled={page <= 1} onClick={() => setPage(p => p - 1)}>上一页</button>
      <span>{page} / {pdf.numPages} 页</span>
      <button type="button" className="btn tiny" disabled={page >= pdf.numPages} onClick={() => setPage(p => p + 1)}>下一页</button>
    </span>}
    {!pdf && <span className="media-note">正在读取 PDF…</span>}
    <canvas ref={canvas} aria-label={'PDF 第 ' + page + ' 页'} />
    {thumbnail && pdf && <small>{pdf.numPages} 页</small>}
  </span>;
}
