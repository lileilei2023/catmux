import { memo, useMemo, type ReactNode } from 'react';
import { parseFlowBody } from '@relay/shared';
import { copyToClipboard, highlightCodeLine } from '../utils/format';
import { parseInline, parseMarkdown, type Block, type Inline } from '../utils/markdown';
import { FlowBlockCard } from './FlowBlockCard';

interface MarkdownBlockProps {
  text: string;
  onCopy?: (msg: string) => void;
}

const inline = (text: string) => nodes(parseInline(text));

function nodes(list: Inline[], links = true): ReactNode[] {
  return list.map((n, i) => {
    switch (n.type) {
      case 'text': return n.text;
      case 'code': return <code key={i}>{n.text}</code>;
      case 'strong': return <strong key={i}>{nodes(n.children, links)}</strong>;
      case 'em': return <em key={i}>{nodes(n.children, links)}</em>;
      case 'del': return <del key={i}>{nodes(n.children, links)}</del>;
      case 'link': return n.href && links
        ? <a key={i} href={n.href} target="_blank" rel="noopener noreferrer">{nodes(n.children)}</a>
        : <span key={i}>{nodes(n.children, links)}</span>;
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

/** Markdown of a reply as React elements; HTML in the text stays text, and only http(s) links are links. */
export const MarkdownBlock = memo(function MarkdownBlock({ text, onCopy }: MarkdownBlockProps) {
  const blocks = useMemo(() => parseMarkdown(text), [text]);
  return <div className="md">{render(blocks, onCopy)}</div>;
});

/** One line of Markdown inside a button or a row, where a link of its own cannot be. */
export function MarkdownLine({ text }: { text: string }) {
  return <>{nodes(parseInline(text.replace(/^\s*(?:#{1,6}|>|[-*+])\s+/, '')), false)}</>;
}
