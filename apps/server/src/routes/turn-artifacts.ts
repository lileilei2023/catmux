import { isSafeRelativePath } from '../git/index.js';
import { isDeliverable } from '@relay/shared';
import { shellQuote, shellQuoteRemotePath } from '../runners/remote/index.js';
import type { ShellExec } from '../runners/tmux.js';

const SUFFIXES = 'html?|md|markdown|pdf|png|jpe?g|gif|webp|avif|bmp|ico|svg|csv|tsv|xlsx?|ods|docx?|pptx?|mp4|mov|webm|m4v|mp3|wav|m4a|ogg|oga|flac|aac';

export interface Snapshot { head: string; files: Map<string, string>; committed: string[] }

function scanScript(cwd: string, beforeHead?: string): string {
  // Candidates from porcelain include paths modified before the turn. Record file
  // identity and high-resolution timestamps as well, since their status can stay MM/??.
  return `set -eo pipefail
cd ${shellQuoteRemotePath(cwd)}
# Lanes commit at the same moment; a status that refreshes the index would make that fail.
export LC_ALL=C GIT_OPTIONAL_LOCKS=0
if [ "$(git rev-parse --is-inside-work-tree 2>/dev/null)" = true ]; then
  prefix=$(git rev-parse --show-prefix)
  head=$(git rev-parse --verify HEAD 2>/dev/null) || head=
  printf '%s\\0' "$head"
  git status --porcelain -z --untracked-files=all --no-renames -- . |
    while IFS= read -r -d '' entry; do
      file=\${entry:3}
      file=./"\${file#"$prefix"}"
      emit
    done
${beforeHead === undefined ? '' : `  if [ -n "$head" ] && [ "$head" != ${shellQuote(beforeHead)} ]; then
    git diff --relative --name-only -z --no-renames ${shellQuote(beforeHead || '4b825dc642cb6eb9a060e54bf8d69288fbee4904')} "$head" -- . |
      while IFS= read -r -d '' file; do file=./"$file"; committed=1; emit; done
  fi`}
else
  printf '\\0'
  find . \\( -name .git -o -name node_modules -o -name .relay -o -name .relay-data \\) -prune -o -type f -print0 |
    while IFS= read -r -d '' file; do emit; done
fi`;
}

export const scanEmitter = `shopt -s nocasematch
emit() {
  [[ "\${scan_all:-0}" = 1 || "$file" =~ \\.(${SUFFIXES})$ ]] || return 0
  [ -f "$file" ] && [ ! -L "$file" ] || return 0
  stamp=$(stat -f '%Fm:%Fc:%z:%i' "$file" 2>/dev/null) ||
    stamp=$(stat -c '%y:%z:%s:%i' -- "$file" 2>/dev/null) || return 0
  printf '%s%s\\0%s\\0' "\${committed:-0}" "$file" "$stamp"
}`;

export async function snapshot(exec: ShellExec, cwd: string, before?: Snapshot): Promise<Snapshot | null> {
  // /bin/sh on some executors has no read -d; bash is present on macOS and Linux.
  const result = await exec(`exec bash -c ${shellQuote(scanEmitter + '\n' + scanScript(cwd, before?.head))}`, { timeoutMs: 10_000 });
  if (result.exitCode !== 0 || !result.stdout.endsWith('\0')) return null;
  const [head, ...records] = result.stdout.split('\0');
  const files = new Map<string, string>();
  const committed: string[] = [];
  for (let i = 0; i + 1 < records.length; i += 2) {
    const [entry, stamp] = records.slice(i, i + 2);
    const file = entry.slice(3);
    if (!isSafeRelativePath(file) || !isDeliverable(file)) continue;
    if (entry.startsWith('1')) committed.push(file);
    else files.set(file, stamp);
  }
  return { head, files, committed };
}

export function changedDeliverables(before: Snapshot, after: Snapshot): string[] {
  return [...new Set([...after.committed, ...[...after.files].filter(([file, stamp]) => stamp !== before.files.get(file)).map(([file]) => file)])];
}
