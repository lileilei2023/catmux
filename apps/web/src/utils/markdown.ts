/** Splits chat Markdown into blocks. Text only: MarkdownBlock turns the result into React elements, so nothing here can inject HTML. */
export type Align = 'left' | 'center' | 'right' | undefined;
export interface ListItem { blocks: Block[]; checked?: boolean }
export type Block =
  | { type: 'code'; lang: string; text: string }
  | { type: 'heading'; level: number; text: string }
  | { type: 'rule' }
  | { type: 'quote'; blocks: Block[] }
  | { type: 'list'; ordered: boolean; start: number; items: ListItem[] }
  | { type: 'table'; align: Align[]; head: string[]; rows: string[][] }
  | { type: 'para'; lines: string[] };

const FENCE = /^ {0,3}(`{3,}|~{3,})\s*([^\s`]*)[^`]*$/;
const HEADING = /^ {0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
const RULE = /^ {0,3}([-*_])(?:\s*\1){2,}\s*$/;
const QUOTE = /^ {0,3}>\s?/;
const ITEM = /^(\s*)([-*+]|\d{1,9}[.)])(\s+)(\S.*)$/;
const DELIMITER = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;

const indentOf = (line: string) => line.length - line.trimStart().length;

/** One table row. A pipe inside `code` or written \| belongs to its cell. */
export function splitRow(line: string): string[] {
  const cells: string[] = [];
  let cell = '';
  let code = false;
  const s = line.trim();
  for (let i = s.startsWith('|') ? 1 : 0; i < s.length; i++) {
    if (s[i] === '\\' && s[i + 1] === '|') { cell += '|'; i++; continue; }
    if (s[i] === '`') code = code ? false : s.indexOf('`', i + 1) > 0;
    if (s[i] === '|' && !code) { cells.push(cell.trim()); cell = ''; continue; }
    cell += s[i];
  }
  if (cell.trim() || !s.endsWith('|')) cells.push(cell.trim());
  return cells;
}

const isTable = (lines: string[], i: number) =>
  lines[i].includes('|') && i + 1 < lines.length && lines[i + 1].includes('-') && DELIMITER.test(lines[i + 1])
  && splitRow(lines[i]).length === splitRow(lines[i + 1]).length;

const startsBlock = (lines: string[], i: number) =>
  FENCE.test(lines[i]) || HEADING.test(lines[i]) || RULE.test(lines[i]) || QUOTE.test(lines[i]) || ITEM.test(lines[i]) || isTable(lines, i);

/** A full-width mark brings its own room, so a space behind it only leaves a hole. Code stays as it is. */
export const tightenCjk = (text: string): string => text.split(/(`+[^`]*`+)/).map((part, i, all) => (i % 2 ? part
  : part.replace(i < all.length - 1 ? /([：，。；、！？）」』”])(\*{1,3}|_{1,3})? +(?=\S|$)/g : /([：，。；、！？）」』”])(\*{1,3}|_{1,3})? +(?=\S)/g, '$1$2'))).join('');

export function parseMarkdown(text: string): Block[] {
  return parse(text.replace(/\r\n?/g, '\n').replace(/\t/g, '    ').split('\n'));
}

function parse(lines: string[]): Block[] {
  const out: Block[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) { i++; continue; }

    const fence = line.match(FENCE);
    if (fence) {
      const indent = indentOf(line);
      const close = new RegExp(`^ {0,3}${fence[1][0]}{${fence[1].length},}\\s*$`);
      const body: string[] = [];
      for (i++; i < lines.length && !close.test(lines[i]); i++) body.push(lines[i].slice(Math.min(indent, indentOf(lines[i]))));
      i++;
      out.push({ type: 'code', lang: fence[2], text: body.join('\n') });
      continue;
    }

    const heading = line.match(HEADING);
    if (heading) { out.push({ type: 'heading', level: heading[1].length, text: heading[2] }); i++; continue; }
    if (RULE.test(line)) { out.push({ type: 'rule' }); i++; continue; }

    if (QUOTE.test(line)) {
      const body: string[] = [];
      for (; i < lines.length && QUOTE.test(lines[i]); i++) body.push(lines[i].replace(QUOTE, ''));
      out.push({ type: 'quote', blocks: parse(body) });
      continue;
    }

    if (isTable(lines, i)) {
      const head = splitRow(line);
      const align = splitRow(lines[i + 1]).map((c): Align =>
        c.endsWith(':') ? (c.startsWith(':') ? 'center' : 'right') : c.startsWith(':') ? 'left' : undefined);
      const rows: string[][] = [];
      for (i += 2; i < lines.length && lines[i].trim() && lines[i].includes('|'); i++) {
        const row = splitRow(lines[i]);
        rows.push(head.map((_, n) => row[n] ?? ''));
      }
      out.push({ type: 'table', align, head, rows });
      continue;
    }

    const first = line.match(ITEM);
    if (first) {
      const ordered = /\d/.test(first[2]);
      const base = first[1].length;
      const items: ListItem[] = [];
      while (i < lines.length) {
        const m = lines[i].match(ITEM);
        if (!m || RULE.test(lines[i]) || /\d/.test(m[2]) !== ordered || m[1].length > base + 1 || m[1].length < base) break;
        const body = [m[4]];
        const inner = base + m[2].length + 1;
        for (i++; i < lines.length; i++) {
          if (!lines[i].trim()) {
            // a gap belongs to the item only when what follows is indented under it
            let next = i;
            while (next < lines.length && !lines[next].trim()) next++;
            if (next < lines.length && indentOf(lines[next]) >= base + 2) { body.push(''); continue; }
            break;
          }
          const indent = indentOf(lines[i]);
          if (indent < base + 2 && (startsBlock(lines, i) || !lines[i - 1].trim())) break;
          body.push(lines[i].slice(Math.min(indent, inner)));
        }
        const task = body[0].match(/^\[([ xX])\]\s+(.*)$/);
        if (task) body[0] = task[2];
        items.push({ blocks: parse(body), ...(task ? { checked: task[1] !== ' ' } : {}) });
        let next = i;
        while (next < lines.length && !lines[next].trim()) next++;
        if (next < lines.length && ITEM.test(lines[next])) i = next;
      }
      out.push({ type: 'list', ordered, start: ordered ? parseInt(first[2], 10) : 1, items });
      continue;
    }

    const para = [line.trim()];
    for (i++; i < lines.length && lines[i].trim() && !startsBlock(lines, i); i++) para.push(lines[i].trim());
    out.push({ type: 'para', lines: para });
  }
  return out;
}

export type Inline =
  | { type: 'text' | 'code'; text: string }
  | { type: 'strong' | 'em' | 'del'; children: Inline[] }
  /** `to` is the target as written when it is not a web address: a file next to the text, perhaps. */
  | { type: 'link'; href: string | null; to?: string; children: Inline[] }
  | { type: 'image'; src: string; alt: string };

const TOKENS: Array<[RegExp, (m: RegExpMatchArray) => Inline]> = [
  [/^!?\[([^\]\n]*)\]\(<([^>\n]+)>\)/, m => m[0].startsWith('!')
    ? { type: 'image', src: m[2], alt: m[1] }
    : { type: 'link', ...(/^https?:\/\//i.test(m[2]) ? { href: m[2] } : { href: null, to: m[2] }), children: parseInline(m[1]) }],
  [/^(`+)(?!`)([\s\S]*?[^`])\1(?!`)/, m => ({ type: 'code', text: m[2].replace(/^ (.*\S.*) $/, '$1') })],
  [/^\*\*(?=\S)((?:`[^`\n]*`|[^`\n])+?)\*\*(?!\*)/, m => ({ type: 'strong', children: parseInline(m[1]) })],
  [/^__(?=\S)([^_\n]*[^_\s])__(?![\p{L}\p{N}_])/u, m => ({ type: 'strong', children: parseInline(m[1]) })],
  [/^~~(?=\S)([^~\n]*[^~\s])~~/, m => ({ type: 'del', children: parseInline(m[1]) })],
  [/^\*(?=[^\s*])((?:`[^`]*`|[^*`\n])*?(?:`[^`]*`|[^*\s`]))\*(?!\*)/, m => ({ type: 'em', children: parseInline(m[1]) })],
  [/^!\[([^\]\n]*)\]\(<?([^\s()<>]+(?:\([^\s()]*\)[^\s()<>]*)*)>?(?:\s+"[^"]*")?\)/, m => ({ type: 'image', src: m[2], alt: m[1] })],
  [/^\[((?:!\[[^\]\n]*\]\([^\s()]*\)|[^\]\n])+)\]\(<?([^\s()<>]+(?:\([^\s()]*\)[^\s()<>]*)*)>?(?:\s+"[^"]*")?\)/, m => ({ type: 'link', ...(/^https?:\/\//i.test(m[2]) ? { href: m[2] } : { href: null, to: m[2] }), children: parseInline(m[1]) })],
  [/^https?:\/\/[^\s<>"'`|，。；：！？、（）《》【】“”]+/, m => {
    const href = m[0].replace(/[.,;:!?*)\]]+$/, tail => (tail.startsWith(')') && m[0].includes('(') ? ')' : ''));
    m[0] = href;
    return { type: 'link', href, children: [{ type: 'text', text: href }] };
  }],
];

export function parseInline(text: string): Inline[] {
  const out: Inline[] = [];
  let plain = '';
  const flush = () => { if (plain) out.push({ type: 'text', text: plain }); plain = ''; };
  let i = 0;
  scan: while (i < text.length) {
    if (text[i] === '\\' && /[\\`*_~[\]()#|<>!-]/.test(text[i + 1] ?? '')) { plain += text[i + 1]; i += 2; continue; }
    if ('`*_~[!h'.includes(text[i])) {
      const wordBefore = /[\p{L}\p{N}_]$/u.test(text.slice(Math.max(0, i - 2), i));
      const rest = text.slice(i);
      for (const [re, make] of TOKENS) {
        // snake__case, 2*3*4 and xhttp:// are not markup
        if (wordBefore && (text[i] === '_' || text[i] === 'h' || (text[i] === '*' && text[i + 1] !== '*' && /[A-Za-z0-9]/.test(text[i - 1])))) break;
        const m = rest.match(re);
        if (!m) continue;
        const node = make(m);
        flush();
        out.push(node);
        i += m[0].length;
        continue scan;
      }
      // an unmatched run of the same mark is text as a whole
      if (!'h[!'.includes(text[i])) { const run = rest.match(/^(.)\1*/)![0]; plain += run; i += run.length; continue; }
    }
    plain += text[i++];
  }
  flush();
  return out;
}
