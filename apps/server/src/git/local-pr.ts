// Pull requests without a host: trial merges, merge commits and moving a branch,
// all without switching branches or touching files the user has open.

import fs from 'node:fs';
import { execGit, execGitOrThrow, validateRefName, type CommandRunner } from './exec.js';
import { getFallbackIdentityArgs } from './worktree.js';

interface Opts { runner?: CommandRunner }

export type TrialMerge = { tree: string; conflicts: null } | { tree: null; conflicts: string[] };

/** Merge two commits in the object store only. */
export async function trialMerge(cwd: string, ours: string, theirs: string, opts: Opts = {}): Promise<TrialMerge> {
  const res = await execGit(cwd, ['merge-tree', '--write-tree', '--name-only', '--no-messages', ours, theirs], opts);
  const [tree, ...names] = res.stdout.split('\n').map((x) => x.trim());
  if (res.exitCode === 0 && tree) return { tree, conflicts: null };
  if (res.exitCode === 1 && tree) return { tree: null, conflicts: [...new Set(names.filter(Boolean))] };
  const version = (await execGit(cwd, ['--version'], opts)).stdout.match(/(\d+)\.(\d+)/);
  if (version && (Number(version[1]) < 2 || (Number(version[1]) === 2 && Number(version[2]) < 38))) {
    throw new Error(`执行机上的 git 是 ${version[0]}，合并需要 2.38 以上，请先升级`);
  }
  throw new Error(`试合并失败：${(res.stderr || res.stdout).trim().slice(-400)}`);
}

/** Make the step from one state to another on top of a third one. In the object store only. */
export async function transplant(cwd: string, from: string, to: string, onto: string, opts: Opts = {}): Promise<TrialMerge> {
  // A common root made for the occasion gives the merge the base we want, also with a git that has no --merge-base.
  const root = await commitTree(cwd, await treeOf(cwd, from, opts), [], 'from', opts);
  const [ours, theirs] = [await commitTree(cwd, await treeOf(cwd, onto, opts), [root], 'onto', opts), await commitTree(cwd, await treeOf(cwd, to, opts), [root], 'to', opts)];
  return trialMerge(cwd, ours, theirs, opts);
}

export async function commitTree(cwd: string, tree: string, parents: string[], message: string, opts: Opts = {}): Promise<string> {
  const identity = await getFallbackIdentityArgs(cwd, opts);
  return (await execGitOrThrow(cwd, [...identity, 'commit-tree', tree, ...parents.flatMap((p) => ['-p', p]), '-m', message], opts)).trim();
}

export async function revParse(cwd: string, ref: string, opts: Opts = {}): Promise<string | null> {
  const res = await execGit(cwd, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], opts);
  return res.exitCode === 0 ? res.stdout.trim() : null;
}

export async function treeOf(cwd: string, ref: string, opts: Opts = {}): Promise<string> {
  return (await execGitOrThrow(cwd, ['rev-parse', '--verify', `${ref}^{tree}`], opts)).trim();
}

export async function isAncestor(cwd: string, ancestor: string, ref: string, opts: Opts = {}): Promise<boolean> {
  return (await execGit(cwd, ['merge-base', '--is-ancestor', ancestor, ref], opts)).exitCode === 0;
}

/** The checkout that has this branch out, if any. */
export async function checkoutOf(cwd: string, branch: string, opts: Opts = {}): Promise<string | null> {
  const out = await execGitOrThrow(cwd, ['worktree', 'list', '--porcelain'], opts);
  for (const entry of out.split('\n\n')) {
    const path = /^worktree (.+)$/m.exec(entry)?.[1];
    if (path && entry.split('\n').includes(`branch refs/heads/${branch}`) && !/^prunable/m.test(entry) &&
        (opts.runner?.remote || fs.existsSync(path))) return path;
  }
  return null;
}

export type MoveResult =
  | { moved: true }
  /** raced: someone else moved the branch first; look again. */
  | { moved: false; raced: true }
  | { moved: false; raced: false; files: string[]; detail: string };

/**
 * Fast-forward a branch from `from` to `to`. Where it is checked out, git itself
 * updates the files and refuses when that would overwrite uncommitted work.
 * Never stashes, resets or runs the repository's hooks.
 */
export async function moveBranch(cwd: string, branch: string, to: string, from: string | null, opts: Opts = {}): Promise<MoveResult> {
  validateRefName(branch);
  if (from === to) return { moved: true };
  const checkout = from ? await checkoutOf(cwd, branch, opts) : null;
  if (!checkout) {
    const res = await execGit(cwd, ['update-ref', `refs/heads/${branch}`, to, from ?? '0'.repeat(40)], opts);
    if (res.exitCode === 0) return { moved: true };
    if (await revParse(cwd, `refs/heads/${branch}`, opts) !== from) return { moved: false, raced: true };
    throw new Error(`更新分支 ${branch} 失败：${res.stderr.trim()}`);
  }
  if (await revParse(checkout, 'HEAD', opts) !== from) return { moved: false, raced: true };
  const res = await execGit(checkout, ['-c', 'core.hooksPath=/dev/null', '-c', 'advice.diverging=false',
    'merge', '--no-autostash', '--ff-only', to], { ...opts, envExtra: { LC_ALL: 'C' } });
  if (res.exitCode === 0) return { moved: true };
  const text = `${res.stderr}\n${res.stdout}`;
  const files = text.split('\n').filter((x) => /^\t\S/.test(x)).map((x) => x.trim());
  return { moved: false, raced: false, files, detail: text.trim().slice(0, 600) };
}

/** Commits of a lane, by the number in their `Relay-Item:` line. */
export async function laneCommits(cwd: string, base: string, opts: Opts = {}): Promise<{
  byItem: Map<number, string[]>; untagged: string[]; subjects: string[];
}> {
  const out = await execGitOrThrow(cwd, ['log', '--first-parent', '--format=%H%x1f%s%x1f%(trailers:key=Relay-Item,valueonly,separator=%x2C)%x1f%b%x1e',
    `${base}..HEAD`], opts);
  const byItem = new Map<number, string[]>(); const untagged: string[] = []; const subjects: string[] = [];
  for (const row of out.split('\x1e').map((x) => x.trim()).filter(Boolean)) {
    const [sha, subject, trailers, body] = row.split('\x1f');
    // A line that git does not take for a trailer (text right after it) still counts.
    const text = `${trailers ?? ''},${[...(body ?? '').matchAll(/^\s*Relay-Item:\s*(.+)$/gmi)].map((m) => m[1]).join(',')}`;
    const numbers = [...new Set([...text.matchAll(/#?(\d+)/g)].map((m) => Number(m[1])))];
    subjects.push(subject);
    if (!numbers.length) untagged.push(sha);
    for (const n of numbers) byItem.set(n, [...byItem.get(n) ?? [], sha]);
  }
  return { byItem, untagged, subjects };
}
