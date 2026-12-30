// ============================================================================
// Lane 2B: Scope & Security Gate Check
// Deterministic checks for path traversal/symlink escape, secret/credential
// files, oversized binary files, and forbiddenPaths (including .github/workflows/).
// ============================================================================

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type { GateCheckResult, ProjectConfig } from '@relay/shared';
import { buildSanitizedEnv } from './command.js';

const execFileAsync = promisify(execFile);

const DEFAULT_MAX_BINARY_BYTES = 2 * 1024 * 1024; // 2 MiB
const BINARY_SCAN_CHUNK_BYTES = 64 * 1024;
const DEFAULT_FORBIDDEN_WORKFLOW_PREFIX = '.github/workflows/';

const ALLOWED_ENV_BASENAMES = new Set<string>([
  '.env.example',
  '.env.sample',
  '.env.template',
]);

const SENSITIVE_EXACT_BASENAMES = new Set<string>([
  '.env',
  '.npmrc',
  'id_rsa',
  'id_ed25519',
  'id_ecdsa',
  'id_dsa',
  'credentials.json',
]);

const SENSITIVE_EXTENSIONS = ['.pem', '.key'];

interface ChangedEntry {
  relPath: string;
  deleted: boolean;
}

function toPosixPath(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\.\//, '');
}

function isInsideRoot(rootReal: string, target: string): boolean {
  const rel = path.relative(rootReal, target);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function isCredentialFile(relPath: string): boolean {
  const posix = toPosixPath(relPath);
  const base = path.posix.basename(posix);
  const lowerBase = base.toLowerCase();

  if (ALLOWED_ENV_BASENAMES.has(lowerBase)) {
    return false;
  }
  if (SENSITIVE_EXACT_BASENAMES.has(lowerBase)) {
    return true;
  }
  if (lowerBase.startsWith('.env.')) {
    return true;
  }
  for (const ext of SENSITIVE_EXTENSIONS) {
    if (lowerBase.endsWith(ext)) {
      return true;
    }
  }
  return false;
}

function hasGlobChars(pattern: string): boolean {
  return /[*?[\]]/.test(pattern);
}

function globToRegExp(glob: string): RegExp {
  let regexStr = '^';
  let i = 0;
  while (i < glob.length) {
    const ch = glob[i];
    if (ch === '*') {
      if (glob[i + 1] === '*') {
        if (glob[i + 2] === '/') {
          regexStr += '(?:.*/)?';
          i += 3;
        } else {
          regexStr += '.*';
          i += 2;
        }
      } else {
        regexStr += '[^/]*';
        i += 1;
      }
    } else if (ch === '?') {
      regexStr += '[^/]';
      i += 1;
    } else {
      regexStr += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
      i += 1;
    }
  }
  regexStr += '$';
  return new RegExp(regexStr);
}

function matchesPathRule(relPath: string, rawRule: string): boolean {
  const normalizedPath = toPosixPath(relPath);
  const normalizedRule = toPosixPath(rawRule.trim());
  if (!normalizedRule) return false;

  if (!hasGlobChars(normalizedRule)) {
    if (normalizedRule.endsWith('/')) {
      return normalizedPath.startsWith(normalizedRule);
    }
    return (
      normalizedPath === normalizedRule ||
      normalizedPath.startsWith(`${normalizedRule}/`)
    );
  }

  const re = globToRegExp(normalizedRule);
  if (re.test(normalizedPath)) {
    return true;
  }
  // Bare filename glob such as `*.lock` matches at any depth
  if (!normalizedRule.includes('/')) {
    return re.test(path.posix.basename(normalizedPath));
  }
  return false;
}

function findForbiddenRuleMatch(relPath: string, config?: ProjectConfig): string | null {
  const configured = config?.forbiddenPaths ?? [];
  const allowRules: string[] = [];
  const denyRules: string[] = [];

  for (const entry of configured) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('!')) {
      allowRules.push(trimmed.slice(1));
    } else {
      denyRules.push(trimmed);
    }
  }

  // Default unattended guard against modifying GitHub Actions workflows
  // unless explicitly opted out via a negation rule (e.g. `!.github/workflows/`).
  const workflowExplicitlyAllowed = allowRules.some((rule) =>
    matchesPathRule(`${DEFAULT_FORBIDDEN_WORKFLOW_PREFIX}ci.yml`, rule),
  );
  if (!workflowExplicitlyAllowed) {
    denyRules.push(DEFAULT_FORBIDDEN_WORKFLOW_PREFIX);
  }

  if (allowRules.some((rule) => matchesPathRule(relPath, rule))) {
    return null;
  }

  for (const rule of denyRules) {
    if (matchesPathRule(relPath, rule)) {
      return rule;
    }
  }
  return null;
}

function fileContainsNullByte(filePath: string): boolean {
  let fd: number | undefined;
  try {
    fd = fs.openSync(filePath, 'r');
    const buf = Buffer.allocUnsafe(BINARY_SCAN_CHUNK_BYTES);
    let offset = 0;
    while (true) {
      const bytesRead = fs.readSync(fd, buf, 0, BINARY_SCAN_CHUNK_BYTES, offset);
      if (bytesRead <= 0) break;
      if (buf.subarray(0, bytesRead).includes(0)) {
        return true;
      }
      offset += bytesRead;
    }
    return false;
  } finally {
    if (fd !== undefined) {
      fs.closeSync(fd);
    }
  }
}

async function runGit(worktreePath: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, {
    cwd: worktreePath,
    env: buildSanitizedEnv(),
    maxBuffer: 16 * 1024 * 1024,
  });
  return stdout;
}

function parsePorcelainZ(output: string): ChangedEntry[] {
  const entries: ChangedEntry[] = [];
  if (!output) return entries;

  const tokens = output.split('\0');
  let i = 0;
  while (i < tokens.length) {
    const token = tokens[i];
    i += 1;
    if (!token || token.length < 4) continue;
    const x = token[0];
    const y = token[1];
    const relPath = token.slice(3);
    const deleted = x === 'D' || y === 'D';
    if (relPath) {
      entries.push({ relPath, deleted });
    }
    // For renames/copies in porcelain -z, the next NUL token is the original path
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
      const origPath = tokens[i];
      i += 1;
      if (origPath) {
        entries.push({ relPath: origPath, deleted: true });
      }
    }
  }
  return entries;
}

async function collectChangedEntries(
  worktreePath: string,
  baseSha?: string,
): Promise<ChangedEntry[]> {
  const map = new Map<string, ChangedEntry>();

  const statusOut = await runGit(worktreePath, ['status', '--porcelain', '-uall', '-z']);
  for (const entry of parsePorcelainZ(statusOut)) {
    const key = toPosixPath(entry.relPath);
    const existing = map.get(key);
    if (!existing || !entry.deleted) {
      map.set(key, { relPath: entry.relPath, deleted: entry.deleted });
    }
  }

  if (baseSha && baseSha.trim()) {
    const diffOut = await runGit(worktreePath, [
      'diff',
      '--name-status',
      '-z',
      baseSha.trim(),
    ]);
    const tokens = diffOut.split('\0');
    let i = 0;
    while (i < tokens.length) {
      const status = tokens[i];
      i += 1;
      if (!status) continue;
      if (status.startsWith('R') || status.startsWith('C')) {
        const oldPath = tokens[i] ?? '';
        const newPath = tokens[i + 1] ?? '';
        i += 2;
        if (oldPath) {
          const oldKey = toPosixPath(oldPath);
          if (!map.has(oldKey)) map.set(oldKey, { relPath: oldPath, deleted: true });
        }
        if (newPath) {
          map.set(toPosixPath(newPath), { relPath: newPath, deleted: false });
        }
      } else {
        const filePath = tokens[i] ?? '';
        i += 1;
        if (!filePath) continue;
        const deleted = status === 'D';
        const key = toPosixPath(filePath);
        const existing = map.get(key);
        if (!existing || !deleted) {
          map.set(key, { relPath: filePath, deleted });
        }
      }
    }
  }

  return Array.from(map.values());
}

/**
 * Check 1 (`scope`): Verify all modified/untracked files stay inside worktreePath,
 * contain no secrets/credentials, no oversized binary blobs, and do not violate forbiddenPaths.
 */
export async function runScopeCheck(
  worktreePath: string,
  baseSha?: string,
  config?: ProjectConfig,
): Promise<GateCheckResult> {
  const startedAt = Date.now();
  const label = '变更范围与安全检查';

  if (!fs.existsSync(worktreePath)) {
    return {
      checkId: 'scope',
      label,
      status: 'fail',
      durationMs: Date.now() - startedAt,
      summary: `Worktree path does not exist: ${worktreePath}`,
      tailError: `Worktree path does not exist: ${worktreePath}`,
    };
  }

  let realWorktreeRoot: string;
  try {
    realWorktreeRoot = fs.realpathSync(worktreePath);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      checkId: 'scope',
      label,
      status: 'fail',
      durationMs: Date.now() - startedAt,
      summary: `Failed to resolve worktree path: ${msg}`,
      tailError: msg,
    };
  }

  let entries: ChangedEntry[];
  try {
    entries = await collectChangedEntries(realWorktreeRoot, baseSha);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      checkId: 'scope',
      label,
      status: 'fail',
      durationMs: Date.now() - startedAt,
      summary: 'Failed to inspect git status/diff in worktree',
      tailError: msg,
    };
  }

  const maxBinaryBytes = config?.maxBinaryBytes ?? DEFAULT_MAX_BINARY_BYTES;
  const violations: string[] = [];
  let firstFile: string | undefined;

  const recordViolation = (file: string, detail: string): void => {
    if (firstFile === undefined) firstFile = file;
    violations.push(detail);
  };

  for (const entry of entries) {
    const rawRel = entry.relPath;
    const posixRel = toPosixPath(rawRel);

    // 1. Lexical path traversal check
    const segments = posixRel.split('/');
    const candidateAbs = path.resolve(realWorktreeRoot, rawRel);
    if (
      path.isAbsolute(rawRel) ||
      segments.includes('..') ||
      !isInsideRoot(realWorktreeRoot, candidateAbs)
    ) {
      recordViolation(
        posixRel,
        `[SCOPE_PATH_ESCAPE] ${posixRel} — Path escapes worktree root`,
      );
      continue;
    }

    // 2. Forbidden paths check (applies even to deletions to guard workflows)
    const matchedForbidden = findForbiddenRuleMatch(posixRel, config);
    if (matchedForbidden !== null) {
      recordViolation(
        posixRel,
        `[SCOPE_FORBIDDEN_PATH] ${posixRel} — Matches forbidden path rule "${matchedForbidden}"`,
      );
    }

    // Check filesystem state if file currently exists in the worktree
    let lstat: fs.Stats | null = null;
    try {
      lstat = fs.lstatSync(candidateAbs);
    } catch {
      lstat = null;
    }

    // 3. Symlink / realpath escape check
    if (lstat !== null) {
      if (lstat.isSymbolicLink()) {
        let resolvedTarget: string;
        try {
          resolvedTarget = fs.realpathSync(candidateAbs);
        } catch {
          // Broken symlink: still resolve its link target lexically against its parent directory
          const linkTarget = fs.readlinkSync(candidateAbs);
          resolvedTarget = path.resolve(path.dirname(candidateAbs), linkTarget);
        }
        if (!isInsideRoot(realWorktreeRoot, resolvedTarget)) {
          recordViolation(
            posixRel,
            `[SCOPE_SYMLINK_ESCAPE] ${posixRel} — Symlink points outside worktree root`,
          );
          continue;
        }
      } else {
        try {
          const resolvedReal = fs.realpathSync(candidateAbs);
          if (!isInsideRoot(realWorktreeRoot, resolvedReal)) {
            recordViolation(
              posixRel,
              `[SCOPE_SYMLINK_ESCAPE] ${posixRel} — Resolved path escapes worktree root`,
            );
            continue;
          }
        } catch {
          // Ignore if vanished concurrently
        }
      }
    }

    // 4. Sensitive / credential file check (only when file is present/added/modified)
    if (!entry.deleted && isCredentialFile(posixRel)) {
      recordViolation(
        posixRel,
        `[SCOPE_CREDENTIAL_FILE] ${posixRel} — Sensitive credential or secret file is forbidden`,
      );
    }

    // 5. Oversized binary file check
    if (lstat !== null && lstat.isFile() && lstat.size > maxBinaryBytes) {
      if (fileContainsNullByte(candidateAbs)) {
        recordViolation(
          posixRel,
          `[SCOPE_OVERSIZED_BINARY] ${posixRel} — Binary file (${lstat.size} bytes) exceeds maxBinaryBytes (${maxBinaryBytes} bytes)`,
        );
      }
    }
  }

  const durationMs = Date.now() - startedAt;
  if (violations.length > 0) {
    return {
      checkId: 'scope',
      label,
      status: 'fail',
      durationMs,
      summary: `Scope check failed with ${violations.length} violation(s)`,
      ...(firstFile !== undefined ? { file: firstFile } : {}),
      tailError: violations.slice(0, 5).join('\n'),
      violations,
    };
  }

  return {
    checkId: 'scope',
    label,
    status: 'pass',
    durationMs,
    summary: `Scope check passed (${entries.length} changed file(s) verified)`,
  };
}
