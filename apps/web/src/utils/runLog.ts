import type { RunLogEntry } from '@relay/shared';

export type LogBlock =
  | { kind: 'text'; text: string }
  | { kind: 'tool'; name: string; text: string; result: string | null }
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
      const block = { kind: 'tool' as const, name: entry.name ?? '工具', text, result: null };
      waiting.push(block);
      out.push(block);
    } else if (entry.kind === 'result' && waiting.length) {
      waiting.shift()!.result = text;
    } else if (entry.kind === 'text') {
      if (text.trim()) out.push({ kind: 'text', text });
    } else {
      const last = out[out.length - 1];
      if (last?.kind === 'output') last.text += (last.text.endsWith('\n') ? '' : '\n') + text;
      else out.push({ kind: 'output', text });
    }
  }
  return out;
}
