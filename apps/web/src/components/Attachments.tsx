import { ATTACHMENT_MAX_BYTES, ATTACHMENT_MAX_COUNT, bareFileReferences, isLongPaste, mediaKind, pastedLines, pastedName, splitAttachments, type MessageAttachment } from '@relay/shared';
import type { MarkdownFiles } from './MarkdownBlock';
import { createPortal } from 'react-dom';
import { Fragment, useCallback, useEffect, useRef, useState, type ClipboardEvent, type DragEvent, type ReactNode } from 'react';
import { useRelay } from '../store/RelayContext';
import { requestJson } from '../api/request';
import { Icon } from './Icon';

/** `text`: a long text that was pasted, kept out of the box. */
interface DraftFile { file: File; label: string; text?: string }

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
  const [reading, setReading] = useState<string | null>(null);
  const open = files.find(f => f.label === reading);
  function add(incoming: File[], at: number | null, text?: string) {
    if (busy || !incoming.length) return;
    if (incoming.length + files.length > ATTACHMENT_MAX_COUNT || incoming.some(f => f.size > ATTACHMENT_MAX_BYTES)) {
      return showToast(`一次最多 ${ATTACHMENT_MAX_COUNT} 个附件，每个不超过 ${ATTACHMENT_MAX_BYTES / 1024 ** 2} MB`);
    }
    const next = [...files];
    for (const file of incoming) next.push({ file, label: label(next, file), ...(text === undefined ? {} : { text }) });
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
  /** Back into the message, where its mark is. */
  function unfold(target: DraftFile) {
    setDrafts(prev => ({ ...prev, [key]: files.filter(f => f !== target) }));
    edit(text => (text.includes(`[${target.label}]`) ? text.replace(`[${target.label}]`, () => target.text!) : `${text}${text ? '\n' : ''}${target.text}`));
  }
  function change(target: DraftFile, text: string) {
    const file = new File([text], pastedName(text), { type: 'text/plain' });
    setDrafts(prev => ({ ...prev, [key]: files.map(f => (f === target ? { ...f, file, text } : f)) }));
  }
  function clear() {
    setDrafts(prev => ({ ...prev, [key]: [] }));
  }
  const position = (target: EventTarget) => target instanceof HTMLTextAreaElement ? target.selectionStart : null;
  const handlers = {
    onPaste(e: ClipboardEvent) {
      const pasted = Array.from(e.clipboardData.files);
      const text = e.clipboardData.getData('text/plain');
      // Copied from a table or a document, the text comes with a picture of itself; the text is what is meant.
      if (isLongPaste(text) && e.target instanceof HTMLTextAreaElement && files.length < ATTACHMENT_MAX_COUNT && !busy) {
        e.preventDefault();
        const { selectionStart: from, selectionEnd: to } = e.target;
        if (to > from) edit(all => all.slice(0, from) + all.slice(to));
        add([new File([text], pastedName(text), { type: 'text/plain' })], from, text);
        return;
      }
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
  /** `inline`: pasted texts go back into the text, for where no file can be read later. */
  async function prepare(text: string, host?: string | null, inline = false) {
    const sent = inline ? files.filter(f => f.text === undefined) : files;
    if (inline) for (const f of files) if (f.text !== undefined) text = text.replace(`[${f.label}]`, () => `\n${f.text}\n`).trim();
    if (!sent.length) return text;
    const lines: string[] = [];
    for (const { file, label: mark } of sent) {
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
    {files.map(item => item.text !== undefined ? <span key={item.label} className="attachment pasted row">
      <button type="button" className="pasted-open" title="点开查看和修改" onClick={() => setReading(item.label)}>
        <span className="cut">{item.text.trim().replace(/\s+/g, ' ').slice(0, 80)}</span>
        <small>{item.label} · 已粘贴 · {pastedLines(item.text)} 行</small>
      </button>
      <button type="button" className="icon" disabled={busy} aria-label={'移除 ' + item.label} onClick={() => remove(item)}><Icon name="X" size={13} /></button>
    </span> : <span key={item.label} className="attachment row" title={item.file.name}>
      <Thumbnail file={item.file} />
      <b>{item.label}</b>
      <span className="cut">{item.file.name}</span>
      <button type="button" className="icon" disabled={busy} aria-label={'移除 ' + item.label}
        onClick={() => remove(item)}>
        <Icon name="X" size={13} />
      </button>
    </span>)}
    {busy && <small>正在发送附件…</small>}
    {open?.text !== undefined && <PastedText title={`${open.label} · ${pastedLines(open.text)} 行`} text={open.text} onClose={() => setReading(null)}
      onChange={busy ? undefined : text => change(open, text)} onUnfold={busy ? undefined : () => { setReading(null); unfold(open); }} />}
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

function PastedText({ title, text, onClose, onChange, onUnfold }: {
  title: string; text: string | null; onClose: () => void; onChange?: (text: string) => void; onUnfold?: () => void;
}) {
  useEffect(() => {
    const close = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); onClose(); } };
    window.addEventListener('keydown', close, true);
    return () => window.removeEventListener('keydown', close, true);
  }, [onClose]);
  return createPortal(<div className="overlay" onMouseDown={e => { if (e.target === e.currentTarget) onClose(); }}>
    <div className="modal pasted-view" role="dialog" aria-modal="true" aria-label={title}>
      <div className="row"><b>{title}</b><span className="push" />
        {onUnfold && <button type="button" className="btn tiny" title="把全文放回输入框" onClick={onUnfold}>放回输入框</button>}
        <button type="button" className="icon" aria-label="关闭" onClick={onClose}><Icon name="X" size={15} /></button></div>
      {text === null ? <p className="small">正在读取…</p>
        : <textarea autoFocus value={text} readOnly={!onChange} aria-label={title} onChange={e => onChange?.(e.target.value)} />}
    </div>
  </div>, document.body);
}

function Picture({ file, onOpen }: { file: MessageAttachment; onOpen: () => void }) {
  const [failed, setFailed] = useState(false);
  return <button type="button" className="msg-file" title={file.path} disabled={(!file.image && !file.pasted) || failed} onClick={onOpen}>
    {file.image && !failed
      ? <img src={file.url} alt={file.label} loading="lazy" onError={() => setFailed(true)} />
      : <Icon name={file.image ? 'Image' : 'FileText'} size={16} />}
    <span className="cut"><b>{file.label}</b> {file.name}</span>
  </button>;
}

/** A sent message with its pictures, each tied to its [图N] mark in the text. */
export function MessageText({ text, media }: { text: string; media?: MarkdownFiles }) {
  const [open, setOpen] = useState<MessageAttachment | null>(null);
  const [pasted, setPasted] = useState<{ file: MessageAttachment; text: string | null } | null>(null);
  const closePasted = useCallback(() => setPasted(null), []);
  function readPasted(file: MessageAttachment) {
    setPasted({ file, text: null });
    const show = (content: string) => setPasted(now => (now?.file === file ? { file, text: content } : now));
    fetch(file.url).then(res => (res.ok ? res.text() : Promise.reject(new Error(res.statusText)))).then(show, () => show('这份内容的副本已经不在了。'));
  }
  useEffect(() => {
    if (!open) return;
    const close = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(null); };
    window.addEventListener('keydown', close);
    return () => window.removeEventListener('keydown', close);
  }, [open]);
  const { body, files } = splitAttachments(text);
  const openAttachment = (file: MessageAttachment) => {
    if (file.image) setOpen(file);
    else if (file.pasted) readPasted(file);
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
    {pasted && <PastedText title={pasted.file.label} text={pasted.text} onClose={closePasted} />}
    {open && <span className="overlay" onClick={() => setOpen(null)}>
      <img className="msg-large" src={open.url} alt={open.label} />
    </span>}
  </>;
}
