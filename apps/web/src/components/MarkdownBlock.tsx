import { createContext, memo, useContext, useMemo, type ReactNode } from 'react';
import { bareFileReferences, fileReference, mediaKind, parseFlowBody } from '@relay/shared';
import { copyToClipboard, highlightCodeLine } from '../utils/format';
import { parseInline, parseMarkdown, tightenCjk, type Block, type Inline } from '../utils/markdown';
import { FlowBlockCard } from './FlowBlockCard';

interface MarkdownBlockProps {
  text: string;
  onCopy?: (msg: string) => void;
  /** Given for a file of the workspace: pictures and links in it lead to the files around it. */
  files?: MarkdownFiles;
}

export interface MarkdownFiles {
  /** Where the picture is served, or null when it is not a file of the workspace. */
  image: (src: string) => string | null;
  /** Opens a linked file, or null when the target is none. */
  link: (to: string) => (() => void) | null;
  autoLink?: boolean;
  media?: (path: string) => ReactNode;
}

const Files = createContext<MarkdownFiles | null>(null);

function FileLink({ to, children }: { to: string; children: ReactNode }) {
  const files = useContext(Files);
  const open = files?.link(to);
  const path = fileReference(to);
  return open ? <><button type="button" className="md-filelink" title={to} onClick={open}>{children}</button>
    {path && mediaKind(path) && files?.media?.(path)}</> : <span>{children}</span>;
}

function PathText({ text, whole }: { text: string; whole?: boolean }) {
  if (!useContext(Files)?.autoLink) return <>{text}</>;
  const file = whole && fileReference(text);
  if (file) return <FileLink to={file}>{text}</FileLink>;
  let at = 0;
  const nodes: ReactNode[] = [];
  for (const ref of bareFileReferences(text)) {
    nodes.push(text.slice(at, ref.at), <FileLink key={ref.at} to={ref.file}>{ref.label}</FileLink>);
    at = ref.at + ref.label.length;
  }
  nodes.push(text.slice(at));
  return <>{nodes}</>;
}

/** Only pictures of the workspace are loaded; one from the web stays a link, so that opening a file tells nobody. */
function Picture({ src, alt, links }: { src: string; alt: string; links: boolean }) {
  const files = useContext(Files);
  const url = files?.image(src);
  if (url) return <img src={url} alt={alt} loading="lazy" />;
  if (links && files?.autoLink && fileReference(src)) return <FileLink to={src}>{alt || src}</FileLink>;
  return links && /^https?:\/\//i.test(src) ? <a href={src} target="_blank" rel="noopener noreferrer">{alt || src}</a> : <span>{alt || src}</span>;
}

const inline = (text: string) => nodes(parseInline(tightenCjk(text)));

function nodes(list: Inline[], links = true): ReactNode[] {
  return list.map((n, i) => {
    switch (n.type) {
      case 'text': return links ? <PathText key={i} text={n.text} /> : n.text;
      case 'code': return <code key={i}>{links ? <PathText text={n.text} whole /> : n.text}</code>;
      case 'strong': return <strong key={i}>{nodes(n.children, links)}</strong>;
      case 'em': return <em key={i}>{nodes(n.children, links)}</em>;
      case 'del': return <del key={i}>{nodes(n.children, links)}</del>;
      case 'link': return n.href && links
        ? <a key={i} href={n.href} target="_blank" rel="noopener noreferrer">{nodes(n.children, false)}</a>
        : n.to && links ? <FileLink key={i} to={n.to}>{nodes(n.children, false)}</FileLink>
        : <span key={i}>{nodes(n.children, links)}</span>;
      case 'image': return <Picture key={i} src={n.src} alt={n.alt} links={links} />;
    }
  });
}

function CodeBlock({ lang, text, onCopy }: { lang: string; text: string; onCopy?: (msg: string) => void }) {
  return (
    <div className="md-codeblock">
      <div className="md-codehead">
        <span>{lang || '文本'}</span>
        <button type="button" className="textbtn" onClick={async () => {
          const ok = await copyToClipboard(text);
          onCopy?.(ok ? '代码已复制' : '复制失败');
        }}>复制</button>
      </div>
      <pre>{text.split('\n').map((l, i) => <span key={i} style={{ display: 'block' }}>{l ? highlightCodeLine(l) : '\u200b'}</span>)}</pre>
    </div>
  );
}

function render(blocks: Block[], onCopy?: (msg: string) => void): ReactNode[] {
  return blocks.map((b, i) => {
    switch (b.type) {
      case 'code': {
        const flow = b.lang.match(/^relay-(plan|report)$/)?.[1];
        return flow && parseFlowBody(flow, b.text)
          ? <FlowBlockCard key={i} kind={flow} body={b.text} />
          : <CodeBlock key={i} lang={b.lang} text={b.text} onCopy={onCopy} />;
      }
      case 'heading': {
        const H = `h${b.level}` as 'h1';
        return <H key={i}>{inline(b.text)}</H>;
      }
      case 'rule': return <hr key={i} />;
      case 'quote': return <blockquote key={i}>{render(b.blocks, onCopy)}</blockquote>;
      case 'list': {
        const items = b.items.map((item, n) => {
          const only = item.blocks[0];
          // a plain item needs no paragraph around its first line
          const body = only?.type === 'para'
            ? <>{lines(only.lines)}{render(item.blocks.slice(1), onCopy)}</>
            : render(item.blocks, onCopy);
          return item.checked === undefined ? <li key={n}>{body}</li>
            : <li key={n} className="md-task"><input type="checkbox" checked={item.checked} readOnly tabIndex={-1} aria-label={item.checked ? '已完成' : '未完成'} /><div>{body}</div></li>;
        });
        return b.ordered ? <ol key={i} start={b.start}>{items}</ol> : <ul key={i}>{items}</ul>;
      }
      case 'table': return (
        <div key={i} className="md-table" tabIndex={0} role="region" aria-label="表格">
          <table>
            <thead><tr>{b.head.map((c, n) => <th key={n} style={{ textAlign: b.align[n] }}>{inline(c)}</th>)}</tr></thead>
            <tbody>{b.rows.map((r, n) => <tr key={n}>{r.map((c, m) => <td key={m} style={{ textAlign: b.align[m] }}>{cell(c)}</td>)}</tr>)}</tbody>
          </table>
        </div>
      );
      case 'para': return <p key={i}>{lines(b.lines)}</p>;
    }
  });
}

const lines = (list: string[]) => list.map((l, i) => <span key={i}>{i > 0 && <br />}{inline(l)}</span>);
const cell = (text: string) => lines(text.split(/<br\s*\/?>/i));

/** Markdown of a reply as React elements; HTML in the text stays text, and only http(s) links are links, unless `files` says where others lead. */
export const MarkdownBlock = memo(function MarkdownBlock({ text, onCopy, files }: MarkdownBlockProps) {
  const blocks = useMemo(() => parseMarkdown(text), [text]);
  const body = <div className="md">{render(blocks, onCopy)}</div>;
  return files ? <Files.Provider value={files}>{body}</Files.Provider> : body;
});

/** One line of Markdown inside a button or a row, where a link of its own cannot be. */
export function MarkdownLine({ text }: { text: string }) {
  return <>{nodes(parseInline(text.replace(/^\s*(?:#{1,6}|>|[-*+])\s+/, '')), false)}</>;
}
