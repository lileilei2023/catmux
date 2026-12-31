import { ATTACHMENT_MAX_BYTES, ATTACHMENT_MAX_COUNT, bareFileReferences, mediaKind, splitAttachments, type MessageAttachment } from '@relay/shared';
import type { MarkdownFiles } from './MarkdownBlock';
import { Fragment, useEffect, useRef, useState, type ClipboardEvent, type DragEvent, type ReactNode } from 'react';
import { useRelay } from '../store/RelayContext';
import { requestJson } from '../api/request';
import { Icon } from './Icon';

interface DraftFile { file: File; label: string }

function Thumbnail({ file }: { file: File }) {
  const [url, setUrl] = useState('');
  useEffect(() => {
    if (!file.type.startsWith('image/')) return;
    const src = URL.createObjectURL(file);
    setUrl(src);
    return () => URL.revokeObjectURL(src);
  }, [file]);
  return url ? <img src={url} alt="" /> : <Icon name="FileText" size={15} />;
}

function label(files: DraftFile[], file: File): string {
  const prefix = file.type.startsWith('image/') ? '图' : '附件';
  const used = files.filter(f => f.label.startsWith(prefix)).map(f => Number(f.label.slice(prefix.length)));
  return prefix + (Math.max(0, ...used) + 1);
}

/**
 * Attachments carry a label ("图1") that is also written into the text where the
 * file was pasted, so the agent can tell which sentence each picture belongs to.
 */
let keptFiles: Record<string, DraftFile[]> = {};

export function useAttachments(key: string, busy: boolean, edit: (change: (text: string) => string) => void) {
  const { showToast } = useRelay();
  const input = useRef<HTMLInputElement>(null);
  const caret = useRef<number | null>(null);
  const [drafts, setDrafts] = useState(keptFiles);
  useEffect(() => { keptFiles = { ...keptFiles, ...drafts }; }, [drafts]);
  const files = drafts[key] ?? [];
  function add(incoming: File[], at: number | null) {
    if (busy || !incoming.length) return;
    if (incoming.length + files.length > ATTACHMENT_MAX_COUNT || incoming.some(f => f.size > ATTACHMENT_MAX_BYTES)) {
      return showToast(`一次最多 ${ATTACHMENT_MAX_COUNT} 个附件，每个不超过 ${ATTACHMENT_MAX_BYTES / 1024 ** 2} MB`);
    }
    const next = [...files];
    for (const file of incoming) next.push({ file, label: label(next, file) });
    const marks = next.slice(files.length).map(f => `[${f.label}]`).join(' ');
    setDrafts(prev => ({ ...prev, [key]: next }));
    edit(text => {
      const pos = Math.min(at ?? text.length, text.length);
      const before = text.slice(0, pos);
      const after = text.slice(pos);
      return before + (before && !/\s$/.test(before) ? ' ' : '') + marks + (/^\s/.test(after) ? '' : ' ') + after;
    });
  }
  function remove(target: DraftFile) {
    setDrafts(prev => ({ ...prev, [key]: files.filter(f => f !== target) }));
    edit(text => text.replace(`[${target.label}] `, '').replace(`[${target.label}]`, ''));
  }
  function clear() {
    setDrafts(prev => ({ ...prev, [key]: [] }));
  }
  const position = (target: EventTarget) => target instanceof HTMLTextAreaElement ? target.selectionStart : null;
  const handlers = {
    onPaste(e: ClipboardEvent) {
      const pasted = Array.from(e.clipboardData.files);
      if (!pasted.length) return;
      e.preventDefault();
      add(pasted, position(e.target));
    },
    onBlur(e: { target: EventTarget }) {
      const at = position(e.target);
      if (at !== null) caret.current = at;
    },
    onDragOver(e: DragEvent) {
      if (e.dataTransfer.types.includes('Files')) e.preventDefault();
    },
    onDrop(e: DragEvent) {
      if (!e.dataTransfer.files.length) return;
      e.preventDefault();
      add(Array.from(e.dataTransfer.files), position(e.target));
    },
  };
  async function prepare(text: string, host?: string | null) {
    if (!files.length) return text;
    const lines: string[] = [];
    for (const { file, label: mark } of files) {
      const query = new URLSearchParams({ name: file.name || 'clipboard.png' });
      if (host) query.set('host', host);
      const result = await requestJson<{ path: string }>('/api/attachments?' + query, {
        method: 'POST', body: file, headers: { 'Content-Type': 'application/octet-stream' },
      });
      lines.push(`[${mark}] ${result.path}`);
    }
    return [text || '请查看附件', '', '附件（编号对应正文标记）：', ...lines].join('\n');
  }
  const preview = files.length > 0 && <div className="attachment-list row wrap">
    {files.map(item => <span key={item.label} className="attachment row" title={item.file.name}>
      <Thumbnail file={item.file} />
      <b>{item.label}</b>
      <span className="cut">{item.file.name}</span>
      <button type="button" className="icon" disabled={busy} aria-label={'移除 ' + item.label}
        onClick={() => remove(item)}>
        <Icon name="X" size={13} />
      </button>
    </span>)}
    {busy && <small>正在发送附件…</small>}
  </div>;
  const picker = <>
    <input ref={input} type="file" hidden multiple style={{ display: 'none' }} onChange={e => {
      add(Array.from(e.target.files ?? []), caret.current);
      e.target.value = '';
    }} />
    <button className="icon" type="button" disabled={busy} aria-label="添加文件或图片"
      title="粘贴、拖入或选择附件；正文里的 [图1] 就是它的位置" onClick={() => input.current?.click()}>
      <Icon name="FilePlus" size={17} />
    </button>
  </>;
  return { handlers, preview, picker, prepare, clear, hasFiles: !!files.length };
}

function Picture({ file, onOpen }: { file: MessageAttachment; onOpen: () => void }) {
  const [failed, setFailed] = useState(false);
  return <button type="button" className="msg-file" title={file.path} disabled={!file.image || failed} onClick={onOpen}>
    {file.image && !failed
      ? <img src={file.url} alt={file.label} loading="lazy" onError={() => setFailed(true)} />
      : <Icon name={file.image ? 'Image' : 'FileText'} size={16} />}
    <span className="cut"><b>{file.label}</b> {file.name}</span>
  </button>;
}

/** A sent message with its pictures, each tied to its [图N] mark in the text. */
export function MessageText({ text, media }: { text: string; media?: MarkdownFiles }) {
  const [open, setOpen] = useState<MessageAttachment | null>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(null); };
    window.addEventListener('keydown', close);
    return () => window.removeEventListener('keydown', close);
  }, [open]);
  const { body, files } = splitAttachments(text);
  const openAttachment = (file: MessageAttachment) => {
    if (file.image) setOpen(file);
    else if (mediaKind(file.path)) media?.link(file.path)?.();
  };
  const linkPaths = (value: string) => {
    if (!media?.media) return value;
    let at = 0;
    const result: ReactNode[] = [];
    for (const ref of bareFileReferences(value)) {
      const link = mediaKind(ref.file) && media.link(ref.file);
      if (!link) continue;
      result.push(value.slice(at, ref.at), <Fragment key={ref.at}><button className="md-filelink" type="button" onClick={link}>{ref.label}</button>{media.media(ref.file)}</Fragment>);
      at = ref.at + ref.label.length;
    }
    return [...result, value.slice(at)];
  };
  if (!files.length) return <>{linkPaths(text)}</>;
  const nodes: ReactNode[] = body.split(/(\[(?:图|附件)\d+\])/).map((part, i) => {
    const file = files.find(f => `[${f.label}]` === part);
    return file
      ? <button key={i} type="button" className="msg-mark" onClick={() => openAttachment(file)}>{file.label}</button>
      : <Fragment key={i}>{linkPaths(part)}</Fragment>;
  });
  return <>
    {nodes}
    <span className="msg-files">{files.map(f => media?.media && !f.image && mediaKind(f.path)
      ? <Fragment key={f.path}>{media.media(f.path)}</Fragment>
      : <Picture key={f.path} file={f} onOpen={() => openAttachment(f)} />)}</span>
    {open && <span className="overlay" onClick={() => setOpen(null)}>
      <img className="msg-large" src={open.url} alt={open.label} />
    </span>}
  </>;
}
