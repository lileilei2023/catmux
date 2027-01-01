import type { RunLogEntry } from '@relay/shared';

export type LogBlock =
  | { kind: 'text'; text: string }
  | { kind: 'note'; text: string }
  /** What the subagent was told: first its task, then whatever was added later. */
  | { kind: 'task'; text: string; more: boolean; stray?: boolean }
  | { kind: 'tool'; name: string; text: string; result: string | null; files?: string[]; images?: RunLogEntry['images'] }
  | { kind: 'media'; images: NonNullable<RunLogEntry['images']> }
  | { kind: 'output'; text: string };

// Colours and cursor moves of a terminal mean nothing in a page.
const ANSI = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-_])/g;

/** Puts a result under the tool call it belongs to and joins the output of one command. */
export function foldLog(entries: RunLogEntry[]): LogBlock[] {
  const out: LogBlock[] = [];
  const waiting: Array<Extract<LogBlock, { kind: 'tool' }>> = [];   // calls made together are answered in order
  for (const entry of entries) {
    const text = entry.text.replace(ANSI, '');
    if (entry.kind === 'tool') {
      const block: Extract<LogBlock, { kind: 'tool' }> = { kind: 'tool', name: entry.name ?? '工具', text, result: null, ...(entry.files ? { files: entry.files } : {}) };
      waiting.push(block);
      out.push(block);
    } else if (entry.kind === 'result' && waiting.length) {
      const tool = waiting.shift()!;
      tool.result = text;
      if (entry.images) tool.images = entry.images;
    } else if (entry.images?.length) {
      out.push({ kind: 'media', images: entry.images });
    } else if (entry.kind === 'text') {
      if (text.trim()) out.push({ kind: 'text', text });
    } else if (entry.kind === 'task') {
      out.push({ kind: 'task', text, more: out.some(b => b.kind === 'task'), stray: entry.stray });
    } else if (entry.kind === 'note') {
      out.push({ kind: 'note', text });
    } else {
      const last = out[out.length - 1];
      if (last?.kind === 'output') last.text += (last.text.endsWith('\n') ? '' : '\n') + text;
      else out.push({ kind: 'output', text });
    }
  }
  return out;
}

// Summaries are made of one line of the last reply, without its marks and often cut short.
const plain = (text: string) => text.replace(/[*`#>\s]+|^-\s/g, '');

/** Whether the last reply of a log already says what the summary says. */
export function repeatsLastReply(summary: string, blocks: LogBlock[]): boolean {
  const last = [...blocks].reverse().find(b => b.kind === 'text');
  return Boolean(last) && plain(last!.text).includes(plain(summary.trim().replace(/(…|\.{3})$/, '')));
}

/** "claude-haiku-5-5-20260101" → "Haiku 5.5". Names it does not know stay as they are. */
export function modelName(id: string): string {
  const wide = /\[1m\]$/i.test(id) ? ' (1M)' : '';
  const bare = id.replace(/\[1m\]$/i, '').replace(/^(?:[a-z]+\.)*anthropic[./]/, '').replace(/-v\d+(?::\d+)?$/, '').replace(/[-@]20\d{6}$/, '');
  const word = (w: string) => w[0].toUpperCase() + w.slice(1);
  const claude = bare.match(/^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?$/) ?? bare.match(/^claude-(\d+)(?:-(\d{1,2}))?-([a-z]+)$/);
  if (claude) {
    const [name, ...version] = /^\d/.test(claude[1]) ? [claude[3], claude[1], claude[2]] : claude.slice(1);
    return `${word(name)} ${version.filter(Boolean).join('.')}${wide}`;
  }
  const gpt = bare.match(/^gpt-(\d[\w.]*)((?:-[a-z]+)*)$/);
  return gpt ? `GPT-${gpt[1]}${gpt[2].split('-').filter(Boolean).map(w => ` ${word(w)}`).join('')}` : id;
}
