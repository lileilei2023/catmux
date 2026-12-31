// Which conversation Claude's screen shows: the chat itself, or one of its
// subagents. With background agents Claude lists them under the input line:
//
//   ─────────────────────────────── napper ─     the rule names the subagent shown
//   ❯ Message @general-purpose…                  its input line
//   ───────────────────────────────────────
//     ↑/↓ to select · enter to view
//   ❯ ◯ main                                     ⏺ marks the one on screen, ❯ the list's cursor
//     ⏺ general-purpose  Sleeping for 300 seconds
//
// Whatever is typed there goes to that subagent. Esc stops it, and so does "x"
// while its row is selected. The way back that touches nothing: ↓ on an empty
// input line selects "main" (or the list's cursor moves up to it), then Enter.
// ↑ on the top row leaves the list, and a second ↑ brings back an old message.
// After Enter the list keeps the keys: Esc there only leaves it.

export interface ClaudeView {
  view: 'main' | 'agent';
  /** The subagent on screen, as Claude names it. */
  agent: string | null;
  /** The agent list under the input line; null when Claude shows none. */
  list: { focused: boolean; cursor: number; main: number; size: number } | null;
  /** Text on the subagent's input line that someone typed and did not send. */
  draft: boolean;
}

const RULE = /^\s*─{3,}/;
const INPUT = /^[❯>]\u00a0/;
const ROW = /^(❯ | {2})([⏺◯]) (\S.*?)\s*$/;
const PLACEHOLDER = /^Message @\S*…$/;

/** null when the screen shows no input line, e.g. while a menu is up. */
export function claudeView(screen: string[]): ClaudeView | null {
  const rows = screen.map((r) => r.replace(/[ \t]+$/, '')); // Not the no-break space of an empty input line.
  let input = -1;
  rows.forEach((row, i) => { if (INPUT.test(row) && RULE.test(rows[i - 1] ?? '')) input = i; });
  if (input < 0) return null;
  let close = input + 1;
  while (close < rows.length && !RULE.test(rows[close])) close += 1;
  const typed = rows.slice(input, close).map((r, i) => (i === 0 ? r.slice(2) : r).trim()).filter(Boolean).join('\n');
  const label = /─ (\S.*?) ─$/.exec(rows[input - 1])?.[1] ?? null;

  const entries: Array<{ cursor: boolean; shown: boolean; name: string }> = [];
  for (const row of rows.slice(close + 1)) {
    const m = ROW.exec(row);
    if (m) entries.push({ cursor: m[1] === '❯ ', shown: m[2] === '⏺', name: m[3] });
  }
  const main = entries.findIndex((e) => /^main(?:\s|$)/.test(e.name));
  const list = main < 0 ? null : {
    focused: entries.some((e) => e.cursor), cursor: entries.findIndex((e) => e.cursor), main, size: entries.length,
  };
  const placeholder = PLACEHOLDER.test(typed);
  const agent = list ? !entries[main].shown : placeholder;
  if (!agent) return { view: 'main', agent: null, list, draft: false };
  const shown = entries.find((e) => e.shown && e !== entries[main]);
  return {
    view: 'agent',
    agent: label && !/^History\b/.test(label) ? label : shown?.name.split(/\s{2,}/).slice(-1)[0] ?? null,
    list,
    draft: Boolean(typed) && !placeholder,
  };
}

export type BackStep = { key: 'Down' | 'Up' | 'Enter' } | { done: true } | { stuck: 'draft' | 'no_list' | 'unknown' };

/**
 * The next key on the way back to the chat, read off the screen as it is now.
 * With `input`, until the keys reach the chat's input line, out of the list.
 */
export function stepToMain(view: ClaudeView | null, input = false): BackStep {
  if (!view) return { stuck: 'unknown' };
  if (view.view === 'main') {
    if (!input || !view.list?.focused) return { done: true };
    return view.list.cursor >= view.list.main ? { key: 'Up' } : { stuck: 'unknown' };
  }
  if (!view.list) return { stuck: 'no_list' };
  if (!view.list.focused) return view.draft ? { stuck: 'draft' } : { key: 'Down' };
  if (view.list.cursor > view.list.main) return { key: 'Up' };
  if (view.list.cursor === view.list.main) return { key: 'Enter' };
  return { stuck: 'unknown' };
}

const bytes = (s: string) => [...Buffer.from(s)].map((b) => (b < 0x80 ? String.fromCharCode(b) : `\\${b.toString(8)}`)).join('');

/**
 * Shell function `inagent`: true while the screen shows a subagent. The same
 * test as claudeView, in POSIX sh; needs T and S from the tmux prelude.
 */
export const IN_AGENT_FUNCTION = `inagent() { T capture-pane -p -t "=$S:" 2>/dev/null | LC_ALL=C awk -v rule="$(printf '${bytes('───')}')" \\
  -v input="$(printf '${bytes('❯\u00a0')}')" -v hollow="$(printf '${bytes('◯')}')" -v full="$(printf '${bytes('⏺')}')" -v cur="$(printf '${bytes('❯')}')" '
  { sub(/[ \\t]+$/, "") }
  index($0, input) == 1 && index(prev, rule) { at = NR; held = substr($0, length(input) + 1) }
  { prev = $0; rows[NR] = $0 }
  END {
    if (!at) exit 1
    m = ""
    for (i = at + 1; i <= NR; i++) {
      r = rows[i]; p = substr(r, 1, 2) == "  " ? 3 : (index(r, cur " ") == 1 ? length(cur) + 2 : 0)
      if (!p) continue
      rest = substr(r, p)
      if (index(rest, hollow " main") == 1 && (length(rest) == length(hollow) + 5 || substr(rest, length(hollow) + 6, 1) == " ")) m = "agent"
      else if (index(rest, full " main") == 1 && (length(rest) == length(full) + 5 || substr(rest, length(full) + 6, 1) == " ")) m = "main"
    }
    if (m != "") exit(m == "agent" ? 0 : 1)
    exit(held ~ /^Message @/ ? 0 : 1)
  }'; }
`;
