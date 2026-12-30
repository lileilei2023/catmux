import fs from 'node:fs';
import type { GateReport } from '@relay/shared';
import {
  execGit,
  execGitOrThrow,
  validateRefName,
  type CommandRunner,
} from './exec.js';
import {
  getFallbackIdentityArgs,
  resolveBaseRef,
  safeCleanWorktree,
} from './worktree.js';

const ZERO_SHA = '0000000000000000000000000000000000000000';
const DATE_STR_RE = /^\d{4}-\d{2}-\d{2}$/;

export interface CreateTrainBranchResult {
  branchName: string;
  baseBranch: string;
  baseRef: string;
  baseSha: string;
  seq: number;
}

export type CarriageEjectReason =
  | 'merge_conflict'
  | 'gate_failed'
  | 'cas_conflict'
  | 'dirty_worktree'
  | 'invalid_state';

export interface BoardTrainCarriageParams {
  projectCwd: string;
  trainBranch: string;
  taskWorktreePath: string;
  taskBranch: string;
  runGateFn: (worktreePath: string, baseSha?: string) => Promise<GateReport>;
  runner?: CommandRunner;
}

export interface BoardTrainCarriageResult {
  ok: boolean;
  ejected: boolean;
  newTrainSha?: string;
  previousTrainSha?: string;
  gateReport?: GateReport;
  reason?: CarriageEjectReason;
  detail?: string;
  cleaned?: boolean;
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

/**
 * Board a task carriage onto a Release Train branch while strictly upholding the
 * "Never Poison the Train" invariant:
 *
 * 1. Trial rebase inside `taskWorktreePath` onto `trainBranch`. On conflict,
 *    immediately `git rebase --abort` to preserve the worktree untouched and
 *    return `{ ok: false, ejected: true, reason: 'merge_conflict' }`.
 * 2. Re-run the 0-Token verification gate (`runGateFn`) on the trial-rebased
 *    worktree. On failure, preserve the worktree and return
 *    `{ ok: false, ejected: true, gateReport, reason: 'gate_failed' }`.
 * 3. Only when green, atomically fast-forward `trainBranch` using
 *    `git update-ref refs/heads/<trainBranch> <newSha> <oldTrainSha>` (CAS, no
 *    checkout in main repo), then safely clean up `taskWorktreePath` and `taskBranch`.
 */
export async function boardTrainCarriage(
  params: BoardTrainCarriageParams,
): Promise<BoardTrainCarriageResult> {
  const {
    projectCwd,
    trainBranch,
    taskWorktreePath,
    taskBranch,
    runGateFn,
    runner,
  } = params;

  validateRefName(trainBranch);
  validateRefName(taskBranch);

  const trainRef = `refs/heads/${trainBranch}`;
  const oldTrainRes = await execGit(
    projectCwd,
    ['rev-parse', '--verify', '--quiet', `${trainRef}^{commit}`],
    { runner },
  );
  if (oldTrainRes.exitCode !== 0 || !oldTrainRes.stdout.trim()) {
    return {
      ok: false,
      ejected: true,
      reason: 'invalid_state',
      detail: `Train branch "${trainBranch}" does not exist`,
    };
  }
  const oldTrainSha = oldTrainRes.stdout.trim();

  if (!(runner?.remote ? (await runner('test', ['-d', taskWorktreePath], { cwd: projectCwd })).exitCode === 0 : fs.existsSync(taskWorktreePath))) {
    return {
      ok: false,
      ejected: true,
      previousTrainSha: oldTrainSha,
      reason: 'invalid_state',
      detail: `Task worktree "${taskWorktreePath}" does not exist`,
    };
  }

  // Ensure worktree is clean before trial rebase so no uncommitted changes are lost
  const statusOut = await execGitOrThrow(
    taskWorktreePath,
    ['status', '--porcelain=v1', '--untracked-files=all'],
    { runner },
  );
  const hasDirty = statusOut.split('\n').some((line) => line.trim().length > 0);
  if (hasDirty) {
    return {
      ok: false,
      ejected: true,
      previousTrainSha: oldTrainSha,
      reason: 'dirty_worktree',
      detail: 'Task worktree has uncommitted or untracked changes; commit candidate first',
    };
  }

  // Step 1: Trial rebase inside taskWorktreePath onto the latest trainBranch
  const identityArgs = await getFallbackIdentityArgs(taskWorktreePath, { runner });
  const rebaseRes = await execGit(
    taskWorktreePath,
    [...identityArgs, 'rebase', trainRef],
    { runner },
  );

  if (rebaseRes.exitCode !== 0) {
    // Immediately abort rebase to preserve the original worktree scene cleanly
    await execGit(taskWorktreePath, ['rebase', '--abort'], { runner });
    return {
      ok: false,
      ejected: true,
      previousTrainSha: oldTrainSha,
      reason: 'merge_conflict',
      detail: (rebaseRes.stderr || rebaseRes.stdout || 'Rebase onto train branch conflicted').trim(),
    };
  }

  // Step 2: Re-run 0-Token gate on the trial-rebased worktree
  const gateReport = await runGateFn(taskWorktreePath, oldTrainSha);
  if (!gateReport.passed) {
    return {
      ok: false,
      ejected: true,
      previousTrainSha: oldTrainSha,
      gateReport,
      reason: 'gate_failed',
      detail: gateReport.compactFailureJson || '0-Token gate failed after trial rebase',
    };
  }

  // Step 3: Verify fast-forward ancestry and atomically CAS-advance trainBranch
  const newSha = (
    await execGitOrThrow(taskWorktreePath, ['rev-parse', 'HEAD'], { runner })
  ).trim();

  const ffCheck = await execGit(
    projectCwd,
    ['merge-base', '--is-ancestor', oldTrainSha, newSha],
    { runner },
  );
  if (ffCheck.exitCode !== 0) {
    return {
      ok: false,
      ejected: true,
      previousTrainSha: oldTrainSha,
      gateReport,
      reason: 'invalid_state',
      detail: `Rebased HEAD ${newSha} is not a fast-forward descendant of train SHA ${oldTrainSha}`,
    };
  }

  const updateRes = await execGit(
    projectCwd,
    ['update-ref', trainRef, newSha, oldTrainSha],
    { runner },
  );
  if (updateRes.exitCode !== 0) {
    return {
      ok: false,
      ejected: true,
      previousTrainSha: oldTrainSha,
      gateReport,
      reason: 'cas_conflict',
      detail: (updateRes.stderr || updateRes.stdout || 'Concurrent train branch update detected').trim(),
    };
  }

  // Clean up boarded task worktree & local task branch safely
  await safeCleanWorktree(projectCwd, taskWorktreePath, taskBranch, trainBranch, {
    forceAfterBoarded: true,
    runner,
  });

  return {
    ok: true,
    ejected: false,
    newTrainSha: newSha,
    previousTrainSha: oldTrainSha,
    gateReport,
    cleaned: true,
  };
}
