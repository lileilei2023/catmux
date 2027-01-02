// What the steps of a batch hand in, and the files on the executor by which the
// next step reads it. The database has the originals; the files are copies.

import { shellQuote } from '../runners/remote/ssh-control.js';
import type { HostExec } from '../runners/detached.js';

/** What is kept of one result. Longer than any report a model writes. */
const MAX_RESULT = 400_000;

export const clip = (text: string): string => (text.length > MAX_RESULT ? `${text.slice(0, MAX_RESULT)}\n\n（超出长度，后面的没有保留）` : text);

/** Writes a file a helper is told to read, and returns its absolute path there. */
export async function writeMaterial(exec: HostExec, batchId: string, name: string, text: string): Promise<string> {
  const data = shellQuote(Buffer.from(text, 'utf8').toString('base64'));
  const res = await exec(`D="$HOME/.relay/batches/${batchId}"; mkdir -p "$D" && chmod 700 "$HOME/.relay" || exit 1
printf %s ${data} | base64 -d > "$D/${name}" || exit 1
printf '%s' "$D/${name}"`);
  if (res.exitCode !== 0 || !res.stdout.startsWith('/')) throw new Error(`材料写不进执行机：${res.stderr.trim().slice(0, 300)}`);
  return res.stdout.trim();
}

/** The section on what the results differ on, as the gathering was asked to write it. */
export function differencesOf(text: string): string | null {
  const lines = text.split('\n');
  const head = lines.findIndex((x) => /^#{1,6}\s*分歧\s*[:：]?\s*$/.test(x.trim()));
  if (head < 0) return null;
  const level = /^#+/.exec(lines[head].trim())![0].length;
  const end = lines.findIndex((x, i) => i > head && (/^#+/.exec(x)?.[0].length ?? 99) <= level);
  return lines.slice(head + 1, end < 0 ? undefined : end).join('\n').trim() || null;
}

/** Said by the program, so that a result with a part missing can never look whole. */
export const missingNote = (missing: Array<{ name: string; why: string }>): string =>
  (missing.length ? `> 缺少：${missing.map((x) => `${x.name}（${x.why}）`).join('、')}。以下只根据现有的结果汇总。\n\n` : '');
