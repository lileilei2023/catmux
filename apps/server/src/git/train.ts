import { execGitOrThrow, validateRefName, type CommandRunner } from './exec.js';
import { resolveBaseRef } from './worktree.js';

const ZERO_SHA = '0000000000000000000000000000000000000000';
const DATE_STR_RE = /^\d{4}-\d{2}-\d{2}$/;

export interface CreateTrainBranchResult {
  branchName: string;
  baseBranch: string;
  baseRef: string;
  baseSha: string;
  seq: number;
}

function formatDateYmd(date: Date = new Date()): string {
  const yyyy = date.getFullYear();
  const mm = String(date.getMonth() + 1).padStart(2, '0');
  const dd = String(date.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

/**
 * Create a new Release Train branch `train/<YYYY-MM-DD>-<01..99>` from the latest
 * commit of `baseBranch`. Auto-increments the daily sequence number to avoid
 * collisions and creates the ref atomically without changing the main checkout.
 */
export async function createTrainBranch(
  projectCwd: string,
  baseBranch: string,
  dateStr?: string,
  opts: { runner?: CommandRunner; reserved?: string[] } = {},
): Promise<CreateTrainBranchResult> {
  const date = dateStr ?? formatDateYmd();
  if (!DATE_STR_RE.test(date)) {
    throw new Error(`Invalid dateStr "${date}" (expected YYYY-MM-DD)`);
  }

  const resolved = await resolveBaseRef(projectCwd, baseBranch, { runner: opts.runner });
  const prefix = `train/${date}-`;

  const existingOut = await execGitOrThrow(
    projectCwd,
    ['for-each-ref', '--format=%(refname:short)', `refs/heads/${prefix}*`],
    { runner: opts.runner },
  );

  let maxSeq = 0;
  for (const line of [...existingOut.split('\n'), ...(opts.reserved ?? [])]) {
    const name = line.trim();
    if (!name.startsWith(prefix)) continue;
    const tail = name.slice(prefix.length);
    if (/^\d{2}$/.test(tail)) {
      const parsed = Number.parseInt(tail, 10);
      if (parsed > maxSeq) maxSeq = parsed;
    }
  }

  const nextSeq = maxSeq + 1;
  if (nextSeq > 99) {
    throw new Error(`Daily train branch limit (99) exceeded for date ${date}`);
  }

  const seqPadded = String(nextSeq).padStart(2, '0');
  const branchName = `${prefix}${seqPadded}`;
  validateRefName(branchName);

  // Atomically create the branch ref only if it does not already exist (ZERO_SHA CAS)
  await execGitOrThrow(
    projectCwd,
    ['update-ref', `refs/heads/${branchName}`, resolved.sha, ZERO_SHA],
    { runner: opts.runner },
  );

  return {
    branchName,
    baseBranch,
    baseRef: resolved.ref,
    baseSha: resolved.sha,
    seq: nextSeq,
  };
}
