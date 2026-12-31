// Finds a menu that waits for the user on a CLI's screen: permission prompts,
// folder trust, plan approval, questions, sign-in. Works on the rendered rows.
//
// Claude hides its input line while a menu is up, so a visible input line means
// there is none, whatever lists the conversation above it contains.

export interface MenuOption { index: number; label: string }

export interface TerminalMenu {
  /** What is being asked, with the text that explains it. */
  prompt: string;
  /** The question itself. */
  title: string;
  /** Text between the command and the question, e.g. why Claude asks. */
  note: string;
  options: MenuOption[];
  /** Position of the cursor in `options`. */
  selected: number;
  /** Rows of the command or text under review, as far as they are visible. */
  body: string[];
  /** Same menu, same key; does not depend on the cursor or on line breaks. */
  key: string;
}

export const SEE_TERMINAL = '（完整内容见终端）';
const MAX_BODY = 600;

const OPTION = /^(\s*)([❯›●▶>])?(\s*)(\d{1,2})\.(\s+)(\S.*)$/;
const CURSOR = /^\s*([❯›●▶>]) +(\S.*)$/;
const RULE = /^\s*[─━▔═]{10,}/;
const DASHES = /^\s*[╌┄]{6,}/;
const CONFIRM_HINT = /\b(?:enter|return)\b[^·]*\b(?:confirm|select|continue|choose|submit)\b/i;
const MORE_LINES = /^\s*[↑↓] \d+ more lines?/;

/** Claude's prompt sign is followed by a no-break space; in menus it is an ordinary one. */
export function hasInputLine(rows: string[]): boolean {
  return rows.some((row, i) => /^\s*[❯>]\u00a0/.test(row) && rows.slice(Math.max(0, i - 2), i).some((above) => /─{3,}/.test(above)));
}

/** Boxes of other CLIs draw a border around each row. */
const unbox = (row: string) => row.replace(/^(\s*)[│┃] ?/, '$1').replace(/\s*[│┃]?\s*$/, '');

export function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max).trimEnd()}…${SEE_TERMINAL}` : text;
}

interface Row { at: number; end: number; number: number; label: string }

function numbered(rows: string[], cursorAt: number): Row[] | null {
  const read = (i: number): (Row & { column: number }) | null => {
    const m = OPTION.exec(rows[i] ?? '');
    return m ? { at: i, end: i, number: Number(m[4]), label: m[6].trim(), column: (m[1] + (m[2] ?? '') + m[3] + m[4] + '.' + m[5]).length } : null;
  };
  const start = read(cursorAt);
  if (!start) return null;
  const found = [start];
  // An option may go on in the rows below it; a blank row or a rule can separate two of them.
  for (let last = start; ;) {
    let i = last.at + 1;
    const extra: string[] = [];
    while (i < rows.length && !read(i) && i - last.at <= 6) {
      const text = rows[i].trim();
      if (text && !RULE.test(rows[i])) {
        const indent = rows[i].search(/\S/);
        if (indent < last.column) break;
        if (!/^▸/.test(text)) { extra.push(`${indent > last.column ? ' — ' : ' '}${text}`); last.end = i; }
      }
      i += 1;
    }
    last.label += extra.slice(0, 2).join('');
    const next = read(i);
    if (!next || next.number !== last.number + 1 || CURSOR.test(rows[i])) break;
    found.push(next);
    last = next;
  }
  for (let first = start; first.number > 1;) {
    let i = first.at - 1;
    while (i >= 0 && !read(i) && first.at - i <= 6) i -= 1;
    const before = i >= 0 ? read(i) : null;
    if (!before || before.number !== first.number - 1) break;
    const extra = rows.slice(i + 1, first.at).filter((r) => r.trim() && !RULE.test(r));
    before.label += extra.slice(0, 2).map((r) => `${r.search(/\S/) > before.column ? ' — ' : ' '}${r.trim()}`).join('');
    found.unshift(before);
    first = before;
  }
  return found.length > 1 ? found : null;
}

function plain(rows: string[], cursorAt: number): Row[] | null {
  const column = rows[cursorAt].search(/[^\s❯›●▶>]/);
  const label = (i: number) => {
    const row = rows[i] ?? '';
    const bare = i === cursorAt ? row.replace(/[❯›●▶>]/, ' ') : row;
    return bare.trim() && bare.search(/\S/) === column ? bare.trim() : null;
  };
  let first = cursorAt;
  let last = cursorAt;
  while (label(first - 1)) first -= 1;
  while (label(last + 1)) last += 1;
  const found: Row[] = [];
  for (let i = first; i <= last; i += 1) found.push({ at: i, end: i, number: i - first + 1, label: label(i)! });
  return found.length > 1 && !found.some((r) => r.label.startsWith('/')) ? found : null;
}

export function parseMenu(screen: string[]): TerminalMenu | null {
  if (hasInputLine(screen)) return null;
  const rows = screen.map(unbox);
  let cursorAt = -1;
  rows.forEach((row, i) => { if (CURSOR.test(row)) cursorAt = i; });
  if (cursorAt < 0) return null;

  const isNumbered = OPTION.test(rows[cursorAt]);
  const options = isNumbered ? numbered(rows, cursorAt) : plain(rows, cursorAt);
  if (!options) return null;
  // Only Claude's numbered menus are certain by themselves. Other signs also mark
  // input lines, quotes and list items, so there the menu has to say how to confirm.
  const below = rows.slice(options.at(-1)!.end + 1).filter((r) => r.trim()).slice(0, 6);
  const claude = CURSOR.exec(rows[cursorAt])![1] === '❯';
  if (!(claude && isNumbered) && !below.some((r) => CONFIRM_HINT.test(r))) return null;

  // Upwards to the border of the dialog; dashed lines divide it into sections.
  const sections: string[][] = [[]];
  for (let i = options[0].at - 1; i >= 0 && !RULE.test(rows[i]); i -= 1) {
    if (DASHES.test(rows[i])) { sections.unshift([]); continue; }
    if (rows[i].trim() && !MORE_LINES.test(rows[i])) sections[0].unshift(rows[i].trimEnd());
    if (sections.length === 1 && sections[0].length >= 12) break;
  }
  const last = sections.at(-1)!.map((r) => r.trim());
  // Codex puts its reason, often a question too and over several rows, under the question itself.
  const reason = last.findIndex((r) => /^Reason:/.test(r));
  const asking = reason > 0 ? last.slice(0, reason) : last;
  const asks = asking.map((r) => /[?？:：]$/.test(r)).lastIndexOf(true);
  const title = (asks >= 0 ? asking[asks] : last.at(-1)) ?? '';
  const body = sections.length > 1 ? sections.at(-2)! : [];
  const head = sections.length > 2 ? sections[0].map((r) => r.trim()) : [];
  const hidden = rows.some((r) => MORE_LINES.test(r));
  const command = body.map((r) => r.trim()).join('\n');
  const prompt = [
    ...head, command && (hidden && command.length <= MAX_BODY ? `${command}…${SEE_TERMINAL}` : clip(command, MAX_BODY)), ...last,
  ].filter(Boolean).join('\n');
  const list = options.map((o) => ({ index: o.number, label: o.label }));
  return {
    prompt, title, note: last.filter((r) => r !== title).join('\n'), options: list, selected: options.findIndex((o) => o.at === cursorAt), body,
    key: `${last.join('|')}|${command.slice(0, 400)}|${list.map((o) => o.label).join('|')}`.replace(/\s+/g, ''),
  };
}
