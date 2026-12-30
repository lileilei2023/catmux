import fs from 'node:fs';
import path from 'node:path';
import { encodeClaudeProjectDir } from '@relay/shared';

/** One row the way Claude Code writes it: compact JSON, one per line. */
export function row(type: string, sessionId: string, extra: Record<string, unknown>): string {
  return `${JSON.stringify({ type, ...extra, sessionId })}\n`;
}

export const said = (id: string, text: string, at = Date.now(), extra: Record<string, unknown> = {}) =>
  row('user', id, { message: { role: 'user', content: text }, timestamp: new Date(at).toISOString(), ...extra });

export const replied = (id: string, text: string, messageId: string, at = Date.now(), extra: Record<string, unknown> = {}) =>
  row('assistant', id, {
    message: {
      id: messageId, role: 'assistant', model: 'claude-haiku-5-5', stop_reason: 'end_turn',
      content: [{ type: 'text', text }], usage: { input_tokens: 10, output_tokens: 5 }, ...extra,
    },
    timestamp: new Date(at).toISOString(),
  });

export function transcriptFile(root: string, cwd: string, id: string): string {
  return path.join(root, encodeClaudeProjectDir(cwd), `${id}.jsonl`);
}

export function writeTranscript(root: string, cwd: string, id: string, rows: string[]): string {
  const file = transcriptFile(root, cwd, id);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, rows.join(''));
  return file;
}
