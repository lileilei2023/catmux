import type { DiffFile } from '@relay/shared';

/** Splits the output of `git diff` into files. */
export function parseDiff(diff: string): DiffFile[] {
  return diff.replace(/\r\n/g, '\n').split(/^(?=diff --git )/m).filter(part => part.startsWith('diff --git ')).map(part => {
    const patch = part.replace(/\n$/, '');
    const at = patch.search(/^@@ /m);
    const head = at < 0 ? patch : patch.slice(0, at);
    const body = at < 0 ? '' : patch.slice(at);
    // `+++` names the new file; a deleted or binary one only has the first line.
    const named = /^\+\+\+ (?:"?b\/)(.+?)"?\t?$/m.exec(head) ?? /^rename to (.+)$/m.exec(head) ?? /^diff --git "?a\/.+?"? "?b\/(.+?)"?$/m.exec(head);
    const status = /^new file/m.test(head) ? 'added' : /^deleted file/m.test(head) ? 'deleted' : /^rename from/m.test(head) ? 'renamed' : 'modified';
    return {
      path: named?.[1] ?? '?', status, patch,
      additions: (body.match(/^\+/gm) ?? []).length,
      deletions: (body.match(/^-/gm) ?? []).length,
    };
  });
}
