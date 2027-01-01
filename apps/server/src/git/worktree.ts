import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  execGit,
  execGitOrThrow,
  validateRefName,
  validateTaskId,
  type CommandRunner,
} from './exec.js';

export const FALLBACK_AUTHOR_NAME = 'Relay Bot';
export const FALLBACK_AUTHOR_EMAIL = 'relay@local';

export interface ResolvedBaseRef {
  ref: string;
  sha: string;
}

export interface CreateWorktreeResult {
  worktreePath: string;
  branchName: string;
  baseSha: string;
}

export interface CommitCandidateResult {
  sha: string;
  committed: boolean;
}

export interface SafeCleanOptions {
  forceAfterBoarded?: boolean;
  runner?: CommandRunner;
}

export interface SafeCleanResult {
  cleaned: boolean;
  removedWorktree: boolean;
  deletedBranch: boolean;
  worktreePath: string;
  branchName: string;
}

async function hasCommitRef(
  projectCwd: string,
  ref: string,
  runner?: CommandRunner,
): Promise<boolean> {
  const res = await execGit(
    projectCwd,
    ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`],
    { runner },
  );
  return res.exitCode === 0;
}

async function revParseCommit(
  projectCwd: string,
  ref: string,
  runner?: CommandRunner,
): Promise<string> {
  const out = await execGitOrThrow(
    projectCwd,
    ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`],
    { runner },
  );
  return out.trim();
}

/**
 * Try resolving a single branch candidate. Ported from Catmux `resolve_base`:
 * if both local `<branch>` and `origin/<branch>` exist and local is a strict
 * ancestor of `origin/<branch>`, prefer the newer `origin/<branch>`.
 */
async function tryResolveBranchCandidate(
  projectCwd: string,
  branch: string,
  runner?: CommandRunner,
): Promise<ResolvedBaseRef | null> {
  validateRefName(branch);

  // Direct full ref (e.g. refs/heads/main) or commit ref
  if (branch.startsWith('refs/')) {
    if (await hasCommitRef(projectCwd, branch, runner)) {
      return { ref: branch, sha: await revParseCommit(projectCwd, branch, runner) };
    }
    return null;
  }

  const localRef = `refs/heads/${branch}`;
  const originRef = `refs/remotes/origin/${branch}`;

  if (await hasCommitRef(projectCwd, localRef, runner)) {
    const localSha = await revParseCommit(projectCwd, localRef, runner);
    if (await hasCommitRef(projectCwd, originRef, runner)) {
      const originSha = await revParseCommit(projectCwd, originRef, runner);
      if (localSha !== originSha) {
        const ancestorCheck = await execGit(
          projectCwd,
          ['merge-base', '--is-ancestor', localRef, originRef],
          { runner },
        );
        if (ancestorCheck.exitCode === 0) {
          return { ref: `origin/${branch}`, sha: originSha };
        }
      }
    }
    return { ref: branch, sha: localSha };
  }

  if (await hasCommitRef(projectCwd, originRef, runner)) {
    return {
      ref: `origin/${branch}`,
      sha: await revParseCommit(projectCwd, originRef, runner),
    };
  }

  // Handle callers passing `origin/<branch>` directly
  const remoteRef = `refs/remotes/${branch}`;
  if (await hasCommitRef(projectCwd, remoteRef, runner)) {
    return {
      ref: branch,
      sha: await revParseCommit(projectCwd, remoteRef, runner),
    };
  }

  // Handle tag or commit SHA
  if (await hasCommitRef(projectCwd, branch, runner)) {
    return {
      ref: branch,
      sha: await revParseCommit(projectCwd, branch, runner),
    };
  }

  return null;
}

/**
 * Automatically resolve the starting base reference for a project.
 * Priority: `preferredBranch` (and `origin/<preferredBranch>`) -> `main` -> `master` -> `HEAD`.
 */
export async function resolveBaseRef(
  projectCwd: string,
  preferredBranch?: string,
  opts: { runner?: CommandRunner } = {},
): Promise<ResolvedBaseRef> {
  const candidates: string[] = [];
  if (preferredBranch && preferredBranch.trim().length > 0) {
    candidates.push(preferredBranch.trim());
  }
  for (const fallback of ['main', 'master']) {
    if (!candidates.includes(fallback)) {
      candidates.push(fallback);
    }
  }

  for (const candidate of candidates) {
    const resolved = await tryResolveBranchCandidate(projectCwd, candidate, opts.runner);
    if (resolved) {
      return resolved;
    }
  }

  if (await hasCommitRef(projectCwd, 'HEAD', opts.runner)) {
    return {
      ref: 'HEAD',
      sha: await revParseCommit(projectCwd, 'HEAD', opts.runner),
    };
  }

  throw new Error(
    `Unable to resolve base ref in "${projectCwd}" (tried ${[...candidates, 'HEAD'].join(', ')})`,
  );
}

/**
 * Build Relay's canonical worktree path and branch name for a task.
 */
export function getTaskWorktreePaths(
  projectCwd: string,
  taskId: string,
): { worktreePath: string; branchName: string } {
  const safeId = validateTaskId(taskId);
  return {
    worktreePath: path.join(path.resolve(projectCwd), '.relay', 'worktrees', safeId),
    branchName: `relay/${safeId}`,
  };
}

/**
 * `relay/<id>` cannot exist next to a branch called `relay`, here or on a remote
 * it is pushed to. `relay-<id>` can. A branch the task already has is kept.
 */
async function taskBranch(projectCwd: string, taskId: string, runner?: CommandRunner): Promise<{ branchName: string; exists: boolean }> {
  const { branchName } = getTaskWorktreePaths(projectCwd, taskId);
  const flat = branchName.replace('/', '-');
  for (const name of [branchName, flat]) {
    if (await hasCommitRef(projectCwd, `refs/heads/${name}`, runner)) return { branchName: name, exists: true };
  }
  const taken = await execGitOrThrow(projectCwd, ['for-each-ref', '--format=%(refname)', 'refs/heads/relay', 'refs/remotes/*/relay'], { runner });
  const blocked = taken.split('\n').some((x) => /^refs\/(heads|remotes\/[^/]+)\/relay$/.test(x.trim()));
  return { branchName: blocked ? flat : branchName, exists: false };
}

/** Keep `.relay/` out of the main checkout's status without editing its .gitignore. */
async function ignoreWorktreeDir(projectCwd: string, runner?: CommandRunner): Promise<void> {
  const known = await execGit(projectCwd, ['check-ignore', '-q', '.relay/worktrees'], { runner });
  if (known.exitCode !== 1) return;
  const found = await execGit(projectCwd, ['rev-parse', '--path-format=absolute', '--git-common-dir'], { runner });
  const dir = found.stdout.trim();
  if (found.exitCode !== 0 || !dir.startsWith('/')) return;
  try {
    if (runner?.remote) {
      await runner('sh', ['-c', 'mkdir -p "$1/info" && printf "\\n.relay/\\n" >> "$1/info/exclude"', 'sh', dir], { cwd: projectCwd });
    } else {
      fs.mkdirSync(path.join(dir, 'info'), { recursive: true });
      fs.appendFileSync(path.join(dir, 'info', 'exclude'), '\n.relay/\n');
    }
  } catch { /* cosmetic only */ }
}

/**
 * Create an isolated Git worktree at `<projectCwd>/.relay/worktrees/<taskId>`
 * on branch `relay/<taskId>` (see taskBranch) starting from `startRef`.
 * Safely reuses an existing valid worktree/branch for the same task when present,
 * or throws a descriptive error if the path is occupied by an unrelated directory.
 */
export async function createWorktree(
  projectCwd: string,
  taskId: string,
  startRef: string,
  opts: { runner?: CommandRunner; reuseExisting?: boolean } = {},
): Promise<CreateWorktreeResult> {
  validateRefName(startRef);
  const { worktreePath } = getTaskWorktreePaths(projectCwd, taskId);
  const reuseExisting = opts.reuseExisting ?? true;

  const baseSha = await revParseCommit(projectCwd, startRef, opts.runner);
  const { branchName, exists: branchExists } = await taskBranch(projectCwd, taskId, opts.runner);
  const dirExists = (opts.runner?.remote ? (await opts.runner('test', ['-d', worktreePath], { cwd: projectCwd })).exitCode === 0 : fs.existsSync(worktreePath));

  if (dirExists) {
    // Verify whether this directory is already our valid worktree for `branchName`
    const curBranchRes = await execGit(
      worktreePath,
      ['branch', '--show-current'],
      { runner: opts.runner },
    );
    const curBranch = curBranchRes.exitCode === 0 ? curBranchRes.stdout.trim() : '';
    if (reuseExisting && curBranch === branchName) {
      return { worktreePath, branchName, baseSha };
    }
    throw new Error(
      `Worktree path "${worktreePath}" already exists` +
        (curBranch
          ? ` on branch "${curBranch}" (expected "${branchName}")`
          : ' and is not a valid git worktree'),
    );
  }

  if (!opts.runner?.remote) fs.mkdirSync(path.dirname(worktreePath), { recursive: true });
  await ignoreWorktreeDir(projectCwd, opts.runner);
  // Prune any stale worktree admin entries whose directory was previously removed
  await execGit(projectCwd, ['worktree', 'prune'], { runner: opts.runner });

  if (branchExists) {
    if (!reuseExisting) {
      throw new Error(
        `Branch "${branchName}" already exists; pass reuseExisting: true or clean it first`,
      );
    }
    await execGitOrThrow(
      projectCwd,
      ['worktree', 'add', worktreePath, branchName],
      { runner: opts.runner },
    );
    return { worktreePath, branchName, baseSha };
  }

  await execGitOrThrow(
    projectCwd,
    ['worktree', 'add', '-b', branchName, worktreePath, baseSha],
    { runner: opts.runner },
  );

  return { worktreePath, branchName, baseSha };
}

/**
 * Resolve git author/committer config overrides if the repository/environment
 * lacks `user.name` or `user.email` (prevents failures in clean CI/test repos).
 */
export async function getFallbackIdentityArgs(
  cwd: string,
  opts: { runner?: CommandRunner; authorName?: string; authorEmail?: string } = {},
): Promise<string[]> {
  const args: string[] = [];
  const nameRes = await execGit(cwd, ['config', '--get', 'user.name'], {
    runner: opts.runner,
  });
  if (nameRes.exitCode !== 0 || nameRes.stdout.trim().length === 0) {
    args.push('-c', `user.name=${opts.authorName ?? FALLBACK_AUTHOR_NAME}`);
  }
  const emailRes = await execGit(cwd, ['config', '--get', 'user.email'], {
    runner: opts.runner,
  });
  if (emailRes.exitCode !== 0 || emailRes.stdout.trim().length === 0) {
    args.push('-c', `user.email=${opts.authorEmail ?? FALLBACK_AUTHOR_EMAIL}`);
  }
  return args;
}

/**
 * Stage all working tree changes and create a candidate commit in `worktreePath`.
 * Provides a fallback identity (`Relay Bot <relay@local>`) without modifying git config.
 */
export async function commitCandidate(
  worktreePath: string,
  message: string,
  opts: { runner?: CommandRunner; authorName?: string; authorEmail?: string } = {},
): Promise<CommitCandidateResult> {
  const statusOut = await execGitOrThrow(
    worktreePath,
    ['status', '--porcelain=v1', '--untracked-files=all'],
    { runner: opts.runner },
  );

  const hasChanges = statusOut
    .split('\n')
    .some((line) => line.trim().length > 0);

  if (!hasChanges) {
    const headSha = (
      await execGitOrThrow(worktreePath, ['rev-parse', 'HEAD'], {
        runner: opts.runner,
      })
    ).trim();
    return { sha: headSha, committed: false };
  }

  await execGitOrThrow(worktreePath, ['add', '-A'], { runner: opts.runner });

  const cachedCheck = await execGit(worktreePath, ['diff', '--cached', '--quiet'], {
    runner: opts.runner,
  });
  if (cachedCheck.exitCode === 0) {
    const headSha = (
      await execGitOrThrow(worktreePath, ['rev-parse', 'HEAD'], {
        runner: opts.runner,
      })
    ).trim();
    return { sha: headSha, committed: false };
  }

  const identityArgs = await getFallbackIdentityArgs(worktreePath, opts);
  const safeMessage = message.trim() || 'Saidone candidate commit';
  await execGitOrThrow(
    worktreePath,
    [...identityArgs, 'commit', '-m', safeMessage],
    { runner: opts.runner },
  );

  const newSha = (
    await execGitOrThrow(worktreePath, ['rev-parse', 'HEAD'], {
      runner: opts.runner,
    })
  ).trim();
  return { sha: newSha, committed: true };
}

/**
 * Resolve a target ref (accepts full ref, local branch, or `origin/<branch>`).
 */
async function resolveTargetCommitRef(
  projectCwd: string,
  targetRef: string,
  runner?: CommandRunner,
): Promise<string | null> {
  validateRefName(targetRef);
  const candidates = targetRef.startsWith('refs/')
    ? [targetRef]
    : [targetRef, `refs/heads/${targetRef}`, `refs/remotes/origin/${targetRef}`];
  for (const ref of candidates) {
    if (await hasCommitRef(projectCwd, ref, runner)) {
      return ref;
    }
  }
  return null;
}

/**
 * Offline merge-content check ported from Catmux `content_merged`:
 * Returns `true` when `branchName` is either an ancestor of `targetRef` OR
 * running `git merge-tree --write-tree <targetRef> <branchName>` produces the
 * exact same tree OID as `targetRef` (covers fast-forward, regular merge, and
 * squash merges without checking out or writing objects to `.git/objects`).
 */
export async function isContentMerged(
  projectCwd: string,
  branchName: string,
  targetRef: string,
  opts: { runner?: CommandRunner } = {},
): Promise<boolean> {
  validateRefName(branchName);
  validateRefName(targetRef);

  const branchRef = branchName.startsWith('refs/')
    ? branchName
    : (await hasCommitRef(projectCwd, `refs/heads/${branchName}`, opts.runner))
      ? `refs/heads/${branchName}`
      : branchName;

  if (!(await hasCommitRef(projectCwd, branchRef, opts.runner))) {
    return false;
  }

  const resolvedTarget = await resolveTargetCommitRef(projectCwd, targetRef, opts.runner);
  if (!resolvedTarget) {
    return false;
  }

  // Fast path: standard ancestry check (fast-forward / merge commit / 0-ahead)
  const ancestorRes = await execGit(
    projectCwd,
    ['merge-base', '--is-ancestor', branchRef, resolvedTarget],
    { runner: opts.runner },
  );
  if (ancestorRes.exitCode === 0) {
    return true;
  }

  if (opts.runner?.remote) return false;
  // Offline squash-safe merge-tree check using a disposable GIT_OBJECT_DIRECTORY
  const commonDirRes = await execGit(
    projectCwd,
    ['rev-parse', '--path-format=absolute', '--git-common-dir'],
    { runner: opts.runner },
  );
  if (commonDirRes.exitCode !== 0 || !commonDirRes.stdout.trim()) {
    return false;
  }

  const commonDir = commonDirRes.stdout.trim();
  const scratchObjDir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-mt-'));
  try {
    const mtRes = await execGit(
      projectCwd,
      ['merge-tree', '--write-tree', resolvedTarget, branchRef],
      {
        runner: opts.runner,
        envExtra: {
          GIT_OBJECT_DIRECTORY: scratchObjDir,
          GIT_ALTERNATE_OBJECT_DIRECTORIES: path.join(commonDir, 'objects'),
        },
      },
    );

    if (mtRes.exitCode === 1) {
      // Merge conflicts -> content is definitely not contained in target
      return false;
    }

    if (mtRes.exitCode === 0 && mtRes.stdout.trim().length > 0) {
      const mergedTreeOid = mtRes.stdout.split('\n')[0]?.trim();
      const targetTreeRes = await execGit(
        projectCwd,
        ['rev-parse', `${resolvedTarget}^{tree}`],
        { runner: opts.runner },
      );
      if (targetTreeRes.exitCode === 0) {
        return mergedTreeOid === targetTreeRes.stdout.trim();
      }
    }
  } finally {
    fs.rmSync(scratchObjDir, { recursive: true, force: true });
  }

  return false;
}

/**
 * Safely remove a task worktree and delete its local branch.
 * Refuses to delete dirty worktrees or unmerged branches unless
 * `forceAfterBoarded: true` is explicitly supplied after a verified train boarding.
 * Never passes `--force` to `git worktree remove`.
 */
export async function safeCleanWorktree(
  projectCwd: string,
  worktreePath: string,
  branchName: string,
  targetRef: string,
  opts: SafeCleanOptions = {},
): Promise<SafeCleanResult> {
  validateRefName(branchName);
  validateRefName(targetRef);

  const forceAfterBoarded = Boolean(opts.forceAfterBoarded);
  const worktreeExists = (opts.runner?.remote ? (await opts.runner('test', ['-d', worktreePath], { cwd: projectCwd })).exitCode === 0 : fs.existsSync(worktreePath));
  const branchRef = `refs/heads/${branchName}`;
  const branchExists = await hasCommitRef(projectCwd, branchRef, opts.runner);

  if (worktreeExists) {
    const statusOut = await execGitOrThrow(
      worktreePath,
      ['status', '--porcelain=v1', '--untracked-files=all'],
      { runner: opts.runner },
    );
    const dirtyLines = statusOut
      .split('\n')
      .filter((line) => line.trim().length > 0);
    if (dirtyLines.length > 0) {
      throw new Error(
        `Refusing to clean worktree "${worktreePath}": ${dirtyLines.length} uncommitted or untracked change(s) present`,
      );
    }
  }

  let contentMerged = false;
  if (branchExists && !forceAfterBoarded) {
    contentMerged = await isContentMerged(projectCwd, branchName, targetRef, {
      runner: opts.runner,
    });
    if (!contentMerged) {
      throw new Error(
        `Refusing to clean unmerged branch "${branchName}": content is not merged into "${targetRef}"`,
      );
    }
  }

  let removedWorktree = false;
  if (worktreeExists) {
    // Deliberately never uses --force
    await execGitOrThrow(
      projectCwd,
      ['worktree', 'remove', worktreePath],
      { runner: opts.runner },
    );
    removedWorktree = true;
  }

  await execGit(projectCwd, ['worktree', 'prune'], { runner: opts.runner });

  let deletedBranch = false;
  if (branchExists) {
    if (forceAfterBoarded) {
      await execGitOrThrow(
        projectCwd,
        ['branch', '-D', branchName],
        { runner: opts.runner },
      );
      deletedBranch = true;
    } else {
      // Try safe `git branch -d` first; only fall back to `-D` if `isContentMerged`
      // already proved squash/non-HEAD merge equivalence.
      const safeDel = await execGit(
        projectCwd,
        ['branch', '-d', branchName],
        { runner: opts.runner },
      );
      if (safeDel.exitCode === 0) {
        deletedBranch = true;
      } else if (contentMerged) {
        await execGitOrThrow(
          projectCwd,
          ['branch', '-D', branchName],
          { runner: opts.runner },
        );
        deletedBranch = true;
      } else {
        throw new Error(
          `Failed to safely delete branch "${branchName}": ${safeDel.stderr.trim() || safeDel.stdout.trim()}`,
        );
      }
    }
  }

  return {
    cleaned: removedWorktree || deletedBranch || (!worktreeExists && !branchExists),
    removedWorktree,
    deletedBranch,
    worktreePath,
    branchName,
  };
}

/** A disposable checkout of one commit, for checks and releases. Recreated when it points elsewhere. */
export async function addDetachedWorktree(
  projectCwd: string,
  name: string,
  sha: string,
  opts: { runner?: CommandRunner } = {},
): Promise<string> {
  const { worktreePath } = getTaskWorktreePaths(projectCwd, name);
  const at = await execGit(worktreePath, ['rev-parse', '--show-toplevel', 'HEAD'], { runner: opts.runner }).catch(() => null);
  const [top, head] = at?.exitCode === 0 ? at.stdout.trim().split('\n') : [];
  // Without the top-level check a leftover plain folder would answer for the main checkout.
  if (head === sha && top?.endsWith(`/${path.basename(worktreePath)}`)) return worktreePath;
  await removeDetachedWorktree(projectCwd, name, opts);
  await ignoreWorktreeDir(projectCwd, opts.runner);
  await execGitOrThrow(projectCwd, ['-c', 'core.hooksPath=/dev/null', 'worktree', 'add', '--detach', worktreePath, sha], { runner: opts.runner });
  return worktreePath;
}

/** Only for checkouts made by addDetachedWorktree: build output in them is thrown away. */
export async function removeDetachedWorktree(projectCwd: string, name: string, opts: { runner?: CommandRunner } = {}): Promise<void> {
  const { worktreePath } = getTaskWorktreePaths(projectCwd, name);
  await execGit(projectCwd, ['worktree', 'remove', '--force', worktreePath], { runner: opts.runner });
  await execGit(projectCwd, ['worktree', 'prune'], { runner: opts.runner });
}
