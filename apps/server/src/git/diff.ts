import fs from 'node:fs';
import path from 'node:path';
import type { DiffFile, ReadFileResponse } from '@relay/shared';
import {
  execGit,
  execGitOrThrow,
  validateRefName,
  type CommandRunner,
} from './exec.js';

export const DEFAULT_MAX_FILE_BYTES = 262_144; // 256 KiB

const PROTECTED_EXACT_NAMES = new Set([
  '.git',
  '.ssh',
  '.aws',
  '.azure',
  '.gnupg',
  '.config',
  '.codex',
  '.claude',
  '.gemini',
  '.docker',
  '.kube',
  '.npmrc',
  '.netrc',
  'auth.json',
  'credentials.json',
  'secrets.json',
  'secrets.yaml',
  'secrets.yml',
]);

const PROTECTED_PREFIXES = [
  '.env',
  'id_rsa',
  'id_ed25519',
  'id_ecdsa',
  'id_dsa',
];

const PROTECTED_EXTENSIONS = [
  '.pem',
  '.key',
  '.env',
  '.p12',
  '.pfx',
  '.jks',
  '.keystore',
];

export interface GitFileChange {
  path: string;
  status: DiffFile['status'];
  additions: number;
  deletions: number;
  staged: boolean;
  unstaged: boolean;
  untracked: boolean;
  originalPath?: string;
}

export interface GitChangesSummary {
  root: string;
  cwd: string;
  branch: string;
  head: string | null;
  baseRef?: string;
  files: GitFileChange[];
  added: number;
  modified: number;
  deleted: number;
  renamed: number;
  totalAdditions: number;
  totalDeletions: number;
}

/**
 * Returns true if a single path segment corresponds to a protected secret,
 * credential store, `.env` file, private key, or `.git` metadata.
 */
export function isProtectedName(segment: string): boolean {
  const lower = segment.toLowerCase();
  if (lower === '.relay-data' || PROTECTED_EXACT_NAMES.has(lower)) return true;
  if (PROTECTED_PREFIXES.some((prefix) => lower.startsWith(prefix))) return true;
  if (PROTECTED_EXTENSIONS.some((ext) => lower.endsWith(ext))) return true;
  if (lower.includes('private') && lower.includes('key')) return true;
  return false;
}

/**
 * Validate a workspace-relative path lexically (no traversal, no control chars,
 * no absolute paths, no protected segments).
 */
export function isSafeRelativePath(relPath: string): boolean {
  if (typeof relPath !== 'string' || relPath.length === 0 || relPath.length > 4096) {
    return false;
  }
  if (/[\x00-\x1f\x7f]/.test(relPath)) return false;
  if (relPath.startsWith('/') || relPath.startsWith('\\') || path.isAbsolute(relPath)) {
    return false;
  }
  // Reject Windows drive letters like C:\foo
  if (/^[A-Za-z]:/.test(relPath)) return false;

  const segments = relPath.split(/[\\/]/);
  for (const seg of segments) {
    if (seg === '' || seg === '.' || seg === '..') return false;
    if (isProtectedName(seg)) return false;
  }
  return true;
}

function isInsideRoot(realRoot: string, realTarget: string): boolean {
  if (realTarget === realRoot) return false;
  const prefix = realRoot.endsWith(path.sep) ? realRoot : realRoot + path.sep;
  return realTarget.startsWith(prefix);
}

/**
 * Safely resolve a regular file located within `rootCwd`.
 * Strictly defends against:
 * - Path traversal (`..`, absolute paths, control bytes)
 * - Symlink escape (verifies every symlink target via `fs.realpathSync` stays inside `realpath(rootCwd)`)
 * - Sensitive files (`.env*`, private keys `*.pem`/`*.key`/`id_rsa*`, `.ssh`, `.git`, etc.)
 */
export function resolveFileSafe(rootCwd: string, relPath: string): { path: string; realTarget: string; size: number } {
  if (typeof relPath !== 'string' || relPath.length === 0 || relPath.length > 4096) {
    throw new Error('Invalid relative path');
  }
  if (/[\x00-\x1f\x7f]/.test(relPath)) {
    throw new Error('Invalid control characters in path');
  }
  if (relPath.startsWith('/') || relPath.startsWith('\\') || path.isAbsolute(relPath) || /^[A-Za-z]:/.test(relPath)) {
    throw new Error(`Path traversal rejected: absolute path "${relPath}" is not allowed`);
  }

  const normalizedRel = relPath.replace(/\\/g, '/');
  const segments = normalizedRel.split('/');
  for (const seg of segments) {
    if (seg === '' || seg === '.' || seg === '..') {
      throw new Error(`Path traversal rejected: illegal segment in "${relPath}"`);
    }
    if (isProtectedName(seg)) {
      throw new Error(`Access denied to protected file or directory: "${relPath}"`);
    }
  }

  const realRoot = fs.realpathSync(rootCwd);
  const candidatePath = path.resolve(realRoot, normalizedRel);
  if (!isInsideRoot(realRoot, candidatePath)) {
    throw new Error(`Path traversal rejected: "${relPath}" escapes workspace root`);
  }

  // Inspect each segment for symlinks before resolving realpath, so even dangling
  // symlinks pointing outside the root produce a clear security error.
  let walk = realRoot;
  for (const seg of segments) {
    walk = path.join(walk, seg);
    let lstat: fs.Stats;
    try {
      lstat = fs.lstatSync(walk);
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') {
        throw new Error(`File not found: "${relPath}"`);
      }
      throw err;
    }

    if (lstat.isSymbolicLink()) {
      let resolvedStep: string;
      try {
        resolvedStep = fs.realpathSync(walk);
      } catch {
        throw new Error(`Symlink escape rejected: dangling symlink at "${relPath}"`);
      }
      if (!isInsideRoot(realRoot, resolvedStep)) {
        throw new Error(`Symlink escape rejected: "${relPath}" resolves outside workspace root`);
      }
      // Also verify the resolved target path does not point at a protected file inside root
      const resolvedRel = path.relative(realRoot, resolvedStep).replace(/\\/g, '/');
      if (!isSafeRelativePath(resolvedRel)) {
        throw new Error(`Symlink escape rejected: "${relPath}" targets a protected path`);
      }
    }
  }

  const realTarget = fs.realpathSync(candidatePath);
  if (!isInsideRoot(realRoot, realTarget)) {
    throw new Error(`Symlink escape rejected: "${relPath}" resolves outside workspace root`);
  }
  const finalRel = path.relative(realRoot, realTarget).replace(/\\/g, '/');
  if (!isSafeRelativePath(finalRel)) {
    throw new Error(`Access denied to protected file: "${relPath}"`);
  }

  const stat = fs.statSync(realTarget);
  if (!stat.isFile()) {
    throw new Error(`Not a regular file: "${relPath}"`);
  }
  return { path: normalizedRel, realTarget, size: stat.size };
}

/** The bytes of a file as they are, one more than `maxBytes` at most. Same path checks as readFileSafe. */
export function readBytesSafe(rootCwd: string, relPath: string, maxBytes: number): Buffer {
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) {
    throw new Error('maxBytes must be a positive number');
  }
  const { realTarget, size } = resolveFileSafe(rootCwd, relPath);
  const fd = fs.openSync(realTarget, 'r');
  try {
    const readCap = Math.floor(maxBytes) + 1;
    const buf = Buffer.allocUnsafe(Math.min(readCap, Math.max(1, size + 1)));
    let totalRead = 0;
    while (totalRead < readCap) {
      const chunk = fs.readSync(fd, buf, totalRead, buf.length - totalRead, totalRead);
      if (chunk === 0) break;
      totalRead += chunk;
      if (totalRead >= buf.length) break;
    }
    return buf.subarray(0, totalRead);
  } finally {
    fs.closeSync(fd);
  }
}

/** Safely read a UTF-8 text file within `rootCwd`; binary files are refused, long ones cut at `maxBytes`. */
export function readFileSafe(
  rootCwd: string,
  relPath: string,
  maxBytes = DEFAULT_MAX_FILE_BYTES,
): ReadFileResponse {
  const slice = readBytesSafe(rootCwd, relPath, maxBytes);
  if (slice.includes(0)) {
    throw new Error(`Binary file cannot be read as UTF-8 text: "${relPath}"`);
  }
  const truncated = slice.length > maxBytes;
  return {
    path: relPath.replace(/\\/g, '/'),
    content: (truncated ? slice.subarray(0, maxBytes) : slice).toString('utf8'),
    truncated,
  };
}

interface PorcelainEntry {
  path: string;
  code: string;
  staged: boolean;
  unstaged: boolean;
  untracked: boolean;
  originalPath?: string;
}

async function getPorcelainEntries(
  cwd: string,
  runner?: CommandRunner,
): Promise<PorcelainEntry[]> {
  const out = await execGitOrThrow(
    cwd,
    ['status', '--porcelain=v1', '-z', '--untracked-files=all'],
    { runner },
  );
  const records = out.split('\0');
  const entries: PorcelainEntry[] = [];
  let i = 0;
  while (i < records.length) {
    const row = records[i++];
    if (!row || row.length < 4) continue;
    const code = row.slice(0, 2);
    const filePath = row.slice(3);
    let originalPath: string | undefined;
    if (code.includes('R') || code.includes('C')) {
      originalPath = records[i++];
    }
    const untracked = code === '??';
    const staged = !untracked && code[0] !== ' ' && code[0] !== '!';
    const unstaged = untracked || code[1] !== ' ';
    entries.push({
      path: filePath,
      code,
      staged,
      unstaged,
      untracked,
      originalPath,
    });
  }
  return entries;
}

async function hasHeadCommit(cwd: string, runner?: CommandRunner): Promise<boolean> {
  const res = await execGit(cwd, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], {
    runner,
  });
  return res.exitCode === 0;
}

interface DiffStatRecord {
  path: string;
  status: DiffFile['status'];
  originalPath?: string;
  additions: number;
  deletions: number;
}

function mapGitStatusLetter(letter: string): DiffFile['status'] {
  if (letter.startsWith('A')) return 'added';
  if (letter.startsWith('D')) return 'deleted';
  if (letter.startsWith('R')) return 'renamed';
  return 'modified';
}

async function getTrackedDiffStats(
  cwd: string,
  compareRef: string | null,
  runner?: CommandRunner,
): Promise<Map<string, DiffStatRecord>> {
  const baseArgs = ['diff', '--no-ext-diff', '--no-textconv', '--find-renames', '-z'];
  const targetArgs = compareRef ? [compareRef] : ['--cached'];

  const nameStatusRes = await execGit(cwd, [...baseArgs, '--name-status', ...targetArgs], {
    runner,
  });
  const numstatRes = await execGit(cwd, [...baseArgs, '--numstat', ...targetArgs], {
    runner,
  });

  const map = new Map<string, DiffStatRecord>();

  if (nameStatusRes.exitCode === 0 && nameStatusRes.stdout.length > 0) {
    const tokens = nameStatusRes.stdout.split('\0');
    let i = 0;
    while (i < tokens.length) {
      const code = tokens[i++];
      if (!code) continue;
      const status = mapGitStatusLetter(code);
      if (status === 'renamed' || code.startsWith('C')) {
        const oldPath = tokens[i++];
        const newPath = tokens[i++];
        if (newPath) {
          map.set(newPath, {
            path: newPath,
            status: 'renamed',
            originalPath: oldPath,
            additions: 0,
            deletions: 0,
          });
        }
      } else {
        const filePath = tokens[i++];
        if (filePath) {
          map.set(filePath, {
            path: filePath,
            status,
            additions: 0,
            deletions: 0,
          });
        }
      }
    }
  }

  if (numstatRes.exitCode === 0 && numstatRes.stdout.length > 0) {
    const tokens = numstatRes.stdout.split('\0');
    let i = 0;
    while (i < tokens.length) {
      const row = tokens[i++];
      if (!row) continue;
      const parts = row.split('\t');
      if (parts.length < 3) continue;
      const additions = parts[0] === '-' ? 0 : Number.parseInt(parts[0], 10) || 0;
      const deletions = parts[1] === '-' ? 0 : Number.parseInt(parts[1], 10) || 0;
      let filePath = parts.slice(2).join('\t');
      // With `-z --numstat` and renames, git emits `add\tdel\t\0old\0new\0`
      if (filePath === '') {
        const oldPath = tokens[i++];
        const newPath = tokens[i++];
        if (newPath) {
          filePath = newPath;
          const existing = map.get(filePath);
          if (existing) {
            existing.additions = additions;
            existing.deletions = deletions;
            if (!existing.originalPath) existing.originalPath = oldPath;
          } else {
            map.set(filePath, {
              path: filePath,
              status: 'renamed',
              originalPath: oldPath,
              additions,
              deletions,
            });
          }
        }
        continue;
      }

      const existing = map.get(filePath);
      if (existing) {
        existing.additions = additions;
        existing.deletions = deletions;
      } else {
        map.set(filePath, {
          path: filePath,
          status: 'modified',
          additions,
          deletions,
        });
      }
    }
  }

  return map;
}

function countUntrackedFileLines(repoRoot: string, relPath: string): {
  lines: number;
  patch: string;
} {
  if (!isSafeRelativePath(relPath)) {
    return {
      lines: 0,
      patch: `--- /dev/null\n+++ b/${relPath}\n[redacted protected file]\n`,
    };
  }
  try {
    const file = readFileSafe(repoRoot, relPath, DEFAULT_MAX_FILE_BYTES);
    if (file.content.length === 0) {
      return {
        lines: 0,
        patch: `--- /dev/null\n+++ b/${relPath}\n`,
      };
    }
    const rawLines = file.content.split('\n');
    // Avoid counting trailing empty element after final newline
    if (rawLines.length > 0 && rawLines[rawLines.length - 1] === '') {
      rawLines.pop();
    }
    const body = rawLines.map((line) => `+${line}`).join('\n');
    const suffix = file.truncated ? '\n... (truncated)' : '';
    return {
      lines: rawLines.length,
      patch: `--- /dev/null\n+++ b/${relPath}\n@@ -0,0 +1,${rawLines.length} @@\n${body}${suffix}\n`,
    };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'unreadable file';
    return {
      lines: 0,
      patch: `--- /dev/null\n+++ b/${relPath}\n[${msg}]\n`,
    };
  }
}

/**
 * Return structured statistics of modified/added/deleted/renamed files in `cwd`.
 * When `baseRef` is supplied, includes all committed changes since `baseRef` plus
 * staged, unstaged, and untracked working tree changes.
 */
export async function getGitChanges(
  cwd: string,
  baseRef?: string,
  opts: { runner?: CommandRunner } = {},
): Promise<GitChangesSummary> {
  if (baseRef) {
    validateRefName(baseRef);
  }

  const root = fs.realpathSync(
    (await execGitOrThrow(cwd, ['rev-parse', '--show-toplevel'], { runner: opts.runner })).trim(),
  );
  const realCwd = fs.realpathSync(cwd);
  const branchRes = await execGit(cwd, ['branch', '--show-current'], { runner: opts.runner });
  const branch = branchRes.exitCode === 0 ? branchRes.stdout.trim() : '';
  const hasHead = await hasHeadCommit(cwd, opts.runner);
  const head = hasHead
    ? (await execGitOrThrow(cwd, ['rev-parse', '--short', 'HEAD'], { runner: opts.runner })).trim()
    : null;

  const compareRef = baseRef ?? (hasHead ? 'HEAD' : null);
  const trackedStats = await getTrackedDiffStats(cwd, compareRef, opts.runner);
  const porcelain = await getPorcelainEntries(cwd, opts.runner);
  const porcelainByPath = new Map(porcelain.map((p) => [p.path, p]));

  const files: GitFileChange[] = [];

  for (const stat of trackedStats.values()) {
    const pEntry = porcelainByPath.get(stat.path);
    files.push({
      path: stat.path,
      status: stat.status,
      additions: stat.additions,
      deletions: stat.deletions,
      staged: pEntry?.staged ?? false,
      unstaged: pEntry?.unstaged ?? false,
      untracked: false,
      originalPath: stat.originalPath,
    });
  }

  for (const entry of porcelain) {
    if (!entry.untracked || trackedStats.has(entry.path)) continue;
    const { lines } = countUntrackedFileLines(root, entry.path);
    files.push({
      path: entry.path,
      status: 'added',
      additions: lines,
      deletions: 0,
      staged: false,
      unstaged: true,
      untracked: true,
    });
  }

  files.sort((a, b) => a.path.localeCompare(b.path));

  let added = 0;
  let modified = 0;
  let deleted = 0;
  let renamed = 0;
  let totalAdditions = 0;
  let totalDeletions = 0;

  for (const f of files) {
    if (f.status === 'added') added++;
    else if (f.status === 'deleted') deleted++;
    else if (f.status === 'renamed') renamed++;
    else modified++;
    totalAdditions += f.additions;
    totalDeletions += f.deletions;
  }

  return {
    root,
    cwd: realCwd,
    branch,
    head,
    baseRef,
    files,
    added,
    modified,
    deleted,
    renamed,
    totalAdditions,
    totalDeletions,
  };
}

/**
 * Split a unified `git diff` stdout into a map keyed by destination file path.
 */
function parseUnifiedDiffByFile(rawDiff: string, maxPatchBytes: number): Map<string, string> {
  const patches = new Map<string, string>();
  if (!rawDiff) return patches;

  const chunks = rawDiff.split(/(?=^diff --git )/m);
  for (const chunk of chunks) {
    if (!chunk.startsWith('diff --git ')) continue;
    const lines = chunk.split('\n');
    const header = lines[0] ?? '';

    let filePath = '';
    for (const line of lines.slice(1, 10)) {
      if (line.startsWith('rename to ')) {
        filePath = line.slice('rename to '.length).trim();
        break;
      }
      if (line.startsWith('+++ b/')) {
        filePath = line.slice('+++ b/'.length);
        break;
      }
    }
    if (!filePath) {
      // Handle deleted files where `+++ /dev/null` is emitted
      for (const line of lines.slice(1, 10)) {
        if (line.startsWith('--- a/')) {
          filePath = line.slice('--- a/'.length);
          break;
        }
      }
    }
    if (!filePath) {
      const m = /^diff --git a\/(.+?) b\/(.+)$/.exec(header);
      if (m) filePath = m[2];
    }
    if (!filePath) continue;

    let patch = chunk;
    if (Buffer.byteLength(patch, 'utf8') > maxPatchBytes) {
      patch =
        Buffer.from(patch, 'utf8').subarray(0, maxPatchBytes).toString('utf8') +
        '\n... (diff truncated)\n';
    }
    patches.set(filePath, patch);
  }
  return patches;
}

/**
 * Return structured `DiffFile[]` covering both committed changes relative to
 * `baseRef` (when supplied) and uncommitted/untracked working tree changes.
 */
export async function getGitDiff(
  cwd: string,
  baseRef?: string,
  opts: { runner?: CommandRunner; maxPatchBytes?: number } = {},
): Promise<DiffFile[]> {
  if (baseRef) {
    validateRefName(baseRef);
  }

  const maxPatchBytes = opts.maxPatchBytes ?? DEFAULT_MAX_FILE_BYTES;
  const root = fs.realpathSync(
    (await execGitOrThrow(cwd, ['rev-parse', '--show-toplevel'], { runner: opts.runner })).trim(),
  );
  const hasHead = await hasHeadCommit(cwd, opts.runner);
  const compareRef = baseRef ?? (hasHead ? 'HEAD' : null);

  const trackedStats = await getTrackedDiffStats(cwd, compareRef, opts.runner);
  const diffArgs = [
    'diff',
    '--no-ext-diff',
    '--no-textconv',
    '--no-color',
    '--find-renames',
    ...(compareRef ? [compareRef] : ['--cached']),
  ];
  const diffRes = await execGit(cwd, diffArgs, {
    runner: opts.runner,
    maxBuffer: Math.max(16 * 1024 * 1024, maxPatchBytes * 16),
  });
  const patchMap =
    diffRes.exitCode === 0
      ? parseUnifiedDiffByFile(diffRes.stdout, maxPatchBytes)
      : new Map<string, string>();

  const result: DiffFile[] = [];

  for (const stat of trackedStats.values()) {
    const rawPatch = patchMap.get(stat.path) ?? '';
    const safePatch = isSafeRelativePath(stat.path)
      ? rawPatch
      : `[redacted protected file diff: ${stat.path}]`;
    result.push({
      path: stat.path,
      status: stat.status,
      additions: stat.additions,
      deletions: stat.deletions,
      patch: safePatch,
    });
  }

  const porcelain = await getPorcelainEntries(cwd, opts.runner);
  for (const entry of porcelain) {
    if (!entry.untracked || trackedStats.has(entry.path)) continue;
    const { lines, patch } = countUntrackedFileLines(root, entry.path);
    result.push({
      path: entry.path,
      status: 'added',
      additions: lines,
      deletions: 0,
      patch,
    });
  }

  result.sort((a, b) => a.path.localeCompare(b.path));
  return result;
}
