// ============================================================================
// Lane 2B: 0-Token Deterministic Verification Gate Engine
// Orchestrates all 4 checks (scope, static_anti_gaming, typecheck, test)
// and compresses failures into a strict <= 2048-byte UTF-8 JSON payload
// for Wave 3 Strike-1 targeted self-repair.
// ============================================================================

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type { GateCheckResult, GateReport, ProjectConfig } from '@relay/shared';
import { scanDiffAntiGaming } from './anti-gaming.js';
import { buildSanitizedEnv, runShellGateCommand } from './command.js';
import { runScopeCheck } from './scope.js';

export { scanDiffAntiGaming, type AntiGamingScanResult } from './anti-gaming.js';
export {
  buildSanitizedEnv,
  extractFileLine,
  extractTailError,
  runShellGateCommand,
  stripAnsi,
  type ShellGateCommandResult,
} from './command.js';
export { runScopeCheck } from './scope.js';

const execFileAsync = promisify(execFile);

const MAX_UNTRACKED_DIFF_FILE_BYTES = 512 * 1024; // 512 KiB per untracked text file

export interface VerificationGateInput {
  worktreePath: string;
  baseSha?: string;
  config?: ProjectConfig;
  timeoutMs?: number;
}

interface CompactFailedCheck {
  checkId: GateCheckResult['checkId'];
  file?: string;
  line?: number;
  summary: string;
  tailError?: string;
  violations?: string[];
}

function utf8Bytes(str: string): number {
  return Buffer.byteLength(str, 'utf8');
}

/**
 * Truncate a string from the end so its UTF-8 byte length is <= maxBytes,
 * preserving valid UTF-16/UTF-8 character boundaries.
 */
function truncateUtf8Head(str: string, maxBytes: number): string {
  if (maxBytes <= 0) return '';
  if (utf8Bytes(str) <= maxBytes) return str;
  const suffix = '...';
  const suffixBytes = utf8Bytes(suffix);
  if (maxBytes <= suffixBytes) {
    return sliceUtf8ByCodePoints(str, maxBytes);
  }
  return `${sliceUtf8ByCodePoints(str, maxBytes - suffixBytes)}${suffix}`;
}

/**
 * Truncate a string from the start (keeping the tail) so its UTF-8 byte length is <= maxBytes.
 */
function truncateUtf8Tail(str: string, maxBytes: number): string {
  if (maxBytes <= 0) return '';
  if (utf8Bytes(str) <= maxBytes) return str;
  const prefix = '...';
  const prefixBytes = utf8Bytes(prefix);
  if (maxBytes <= prefixBytes) {
    return sliceUtf8TailByCodePoints(str, maxBytes);
  }
  return `${prefix}${sliceUtf8TailByCodePoints(str, maxBytes - prefixBytes)}`;
}

function sliceUtf8ByCodePoints(str: string, maxBytes: number): string {
  let out = '';
  let used = 0;
  for (const ch of str) {
    const chBytes = utf8Bytes(ch);
    if (used + chBytes > maxBytes) break;
    out += ch;
    used += chBytes;
  }
  return out;
}

function sliceUtf8TailByCodePoints(str: string, maxBytes: number): string {
  const chars = Array.from(str);
  const kept: string[] = [];
  let used = 0;
  for (let i = chars.length - 1; i >= 0; i -= 1) {
    const ch = chars[i];
    const chBytes = utf8Bytes(ch);
    if (used + chBytes > maxBytes) break;
    kept.push(ch);
    used += chBytes;
  }
  kept.reverse();
  return kept.join('');
}

function toCompactCheck(check: GateCheckResult): CompactFailedCheck {
  const item: CompactFailedCheck = {
    checkId: check.checkId,
    summary: check.summary,
  };
  if (check.file !== undefined) item.file = check.file;
  if (check.line !== undefined) item.line = check.line;
  if (check.tailError) item.tailError = check.tailError;
  if (check.violations && check.violations.length > 0) {
    item.violations = [...check.violations];
  }
  return item;
}

/**
 * Compress failed gate checks into a structured JSON string strictly <= maxBytes (UTF-8).
 * Retains only `checkId`, `file`, `line`, `summary`, `tailError`, and `violations`.
 */
export function compressGateFailure(checks: GateCheckResult[], maxBytes = 2048): string {
  const failed = checks.filter((c) => c.status === 'fail').map(toCompactCheck);
  const serialize = (items: CompactFailedCheck[]): string =>
    JSON.stringify({ failedChecks: items });

  let json = serialize(failed);
  if (utf8Bytes(json) <= maxBytes) {
    return json;
  }

  // Stage 1: Progressive shrinking of tailError, violations, and summary
  let items: CompactFailedCheck[] = failed.map((c) => ({
    ...c,
    ...(c.violations ? { violations: [...c.violations] } : {}),
  }));

  let tailBudget = Math.max(64, Math.floor(maxBytes / Math.max(1, items.length) / 2));
  let maxViolationsPerCheck = 5;
  let violationItemBudget = 160;
  let summaryBudget = 200;

  for (let round = 0; round < 12; round += 1) {
    items = items.map((c) => {
      const next: CompactFailedCheck = {
        checkId: c.checkId,
        summary: truncateUtf8Head(c.summary, summaryBudget),
      };
      if (c.file !== undefined) next.file = truncateUtf8Head(c.file, 160);
      if (c.line !== undefined) next.line = c.line;
      if (c.tailError && tailBudget > 0) {
        next.tailError = truncateUtf8Tail(c.tailError, tailBudget);
      }
      if (c.violations && c.violations.length > 0 && maxViolationsPerCheck > 0 && violationItemBudget > 0) {
        next.violations = c.violations
          .slice(0, maxViolationsPerCheck)
          .map((v) => truncateUtf8Head(v, violationItemBudget));
      }
      return next;
    });

    json = serialize(items);
    if (utf8Bytes(json) <= maxBytes) {
      return json;
    }

    // Tighten budgets for next round
    tailBudget = tailBudget > 24 ? Math.floor(tailBudget / 2) : 0;
    violationItemBudget = violationItemBudget > 32 ? Math.floor(violationItemBudget / 2) : 0;
    if (round >= 2) {
      maxViolationsPerCheck = Math.max(1, maxViolationsPerCheck - 1);
    }
    if (round >= 4) {
      summaryBudget = Math.max(24, Math.floor(summaryBudget / 2));
    }
  }

  // Stage 2: Drop optional verbose fields while preserving checkId, file, line, summary
  items = items.map((c) => ({
    checkId: c.checkId,
    ...(c.file !== undefined ? { file: truncateUtf8Head(c.file, 64) } : {}),
    ...(c.line !== undefined ? { line: c.line } : {}),
    summary: truncateUtf8Head(c.summary, 48),
  }));
  json = serialize(items);
  if (utf8Bytes(json) <= maxBytes) {
    return json;
  }

  // Stage 3: Minimal guarantee if maxBytes is extraordinarily small
  while (items.length > 0) {
    json = serialize(items);
    if (utf8Bytes(json) <= maxBytes) {
      return json;
    }
    items.pop();
  }

  const emptyJson = serialize([]);
  return utf8Bytes(emptyJson) <= maxBytes ? emptyJson : '{}';
}

async function runGitSafe(worktreePath: string, args: string[]): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync('git', args, {
      cwd: worktreePath,
      env: buildSanitizedEnv(),
      maxBuffer: 16 * 1024 * 1024,
    });
    return stdout;
  } catch {
    return null;
  }
}

function buildUntrackedSyntheticDiff(worktreePath: string, relPaths: string[]): string {
  const parts: string[] = [];
  for (const rel of relPaths) {
    if (!rel) continue;
    const abs = path.resolve(worktreePath, rel);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(abs);
    } catch {
      continue;
    }
    if (!stat.isFile() || stat.size === 0 || stat.size > MAX_UNTRACKED_DIFF_FILE_BYTES) {
      continue;
    }
    let buf: Buffer;
    try {
      buf = fs.readFileSync(abs);
    } catch {
      continue;
    }
    if (buf.includes(0)) {
      // Binary file, skip diff scanning
      continue;
    }
    const text = buf.toString('utf8').replace(/\r\n/g, '\n');
    const lines = text.endsWith('\n') ? text.slice(0, -1).split('\n') : text.split('\n');
    const posixRel = rel.replace(/\\/g, '/');
    parts.push(
      `diff --git a/${posixRel} b/${posixRel}\n` +
        `--- /dev/null\n` +
        `+++ b/${posixRel}\n` +
        `@@ -0,0 +1,${lines.length} @@\n` +
        lines.map((l) => `+${l}`).join('\n') +
        '\n',
    );
  }
  return parts.join('');
}

async function collectWorktreeUnifiedDiff(
  worktreePath: string,
  baseSha?: string,
): Promise<string> {
  const diffParts: string[] = [];

  if (baseSha && baseSha.trim()) {
    const diffOut = await runGitSafe(worktreePath, [
      'diff',
      '--no-color',
      '--no-ext-diff',
      '--no-textconv',
      baseSha.trim(),
    ]);
    if (diffOut) diffParts.push(diffOut);
  } else {
    const headDiff = await runGitSafe(worktreePath, [
      'diff',
      '--no-color',
      '--no-ext-diff',
      '--no-textconv',
      'HEAD',
    ]);
    if (headDiff !== null) {
      if (headDiff) diffParts.push(headDiff);
    } else {
      // Unborn HEAD fallback: combine staged and unstaged diffs
      const staged = await runGitSafe(worktreePath, [
        'diff',
        '--cached',
        '--no-color',
        '--no-ext-diff',
        '--no-textconv',
      ]);
      const unstaged = await runGitSafe(worktreePath, [
        'diff',
        '--no-color',
        '--no-ext-diff',
        '--no-textconv',
      ]);
      if (staged) diffParts.push(staged);
      if (unstaged) diffParts.push(unstaged);
    }
  }

  // Include untracked text files so newly added test files cannot bypass anti-gaming
  const untrackedOut = await runGitSafe(worktreePath, [
    'ls-files',
    '--others',
    '--exclude-standard',
    '-z',
  ]);
  if (untrackedOut) {
    const untrackedFiles = untrackedOut.split('\0').filter(Boolean);
    const synthetic = buildUntrackedSyntheticDiff(worktreePath, untrackedFiles);
    if (synthetic) diffParts.push(synthetic);
  }

  return diffParts.join('\n');
}

async function runStaticAntiGamingCheck(
  worktreePath: string,
  baseSha?: string,
  config?: ProjectConfig,
  timeoutMs?: number,
): Promise<GateCheckResult> {
  const startedAt = Date.now();
  const label = '静态检查与反作弊 Diff 扫描';

  const unifiedDiff = await collectWorktreeUnifiedDiff(worktreePath, baseSha);
  const scan = scanDiffAntiGaming(unifiedDiff);

  const lintCmd = config?.lintCmd?.trim();
  const lintResult = lintCmd
    ? await runShellGateCommand(lintCmd, worktreePath, timeoutMs)
    : null;

  const durationMs = Date.now() - startedAt;
  const antiGamingFailed = !scan.passed;
  const lintFailed = lintResult !== null && !lintResult.ok;

  if (!antiGamingFailed && !lintFailed) {
    return {
      checkId: 'static_anti_gaming',
      label,
      status: 'pass',
      durationMs,
      summary: lintCmd
        ? 'Diff anti-gaming scan and lintCmd passed'
        : 'Diff anti-gaming scan passed (lintCmd not configured)',
    };
  }

  const summaryParts: string[] = [];
  if (antiGamingFailed) {
    summaryParts.push(`Anti-gaming detected ${scan.violations.length} violation(s)`);
  }
  if (lintFailed) {
    summaryParts.push(
      lintResult.timedOut
        ? 'lintCmd timed out'
        : `lintCmd failed (exit ${lintResult.exitCode ?? 'signal'})`,
    );
  }

  const file = scan.file ?? lintResult?.file;
  const line = scan.file !== undefined ? scan.line : lintResult?.line;
  const tailParts: string[] = [];
  if (antiGamingFailed) {
    tailParts.push(scan.violations.slice(0, 5).join('\n'));
  }
  if (lintFailed && lintResult.tailError) {
    tailParts.push(lintResult.tailError);
  }

  return {
    checkId: 'static_anti_gaming',
    label,
    status: 'fail',
    durationMs,
    summary: summaryParts.join('; '),
    ...(file !== undefined ? { file } : {}),
    ...(line !== undefined ? { line } : {}),
    ...(tailParts.length > 0 ? { tailError: tailParts.join('\n') } : {}),
    ...(scan.violations.length > 0 ? { violations: scan.violations } : {}),
  };
}

async function runConfiguredCommandCheck(
  checkId: 'typecheck' | 'test',
  label: string,
  cmdName: 'typecheckCmd' | 'testCmd',
  cmd: string | undefined,
  worktreePath: string,
  timeoutMs?: number,
): Promise<GateCheckResult> {
  const trimmed = cmd?.trim();
  if (!trimmed) {
    return {
      checkId,
      label,
      status: 'skipped',
      durationMs: 0,
      summary: `${cmdName} not configured, skipped`,
    };
  }

  const result = await runShellGateCommand(trimmed, worktreePath, timeoutMs);
  if (result.ok) {
    return {
      checkId,
      label,
      status: 'pass',
      durationMs: result.durationMs,
      summary: `${cmdName} passed`,
    };
  }

  return {
    checkId,
    label,
    status: 'fail',
    durationMs: result.durationMs,
    summary: result.timedOut
      ? `${cmdName} timed out after ${timeoutMs ?? 'default'}ms`
      : `${cmdName} failed (exit ${result.exitCode ?? result.signal ?? 'unknown'})`,
    ...(result.file !== undefined ? { file: result.file } : {}),
    ...(result.line !== undefined ? { line: result.line } : {}),
    ...(result.tailError !== undefined ? { tailError: result.tailError } : {}),
  };
}

/**
 * Run all 4 deterministic 0-Token verification gate checks in order:
 * 1. `scope`
 * 2. `static_anti_gaming` (Diff anti-gaming scan + optional `config.lintCmd`)
 * 3. `typecheck` (optional `config.typecheckCmd`, else `skipped`)
 * 4. `test` (optional `config.testCmd`, else `skipped`)
 */
export async function runVerificationGate(
  input: VerificationGateInput,
): Promise<GateReport> {
  const { worktreePath, baseSha, config, timeoutMs } = input;

  const scopeResult = await runScopeCheck(worktreePath, baseSha, config);
  const staticResult = await runStaticAntiGamingCheck(
    worktreePath,
    baseSha,
    config,
    timeoutMs,
  );
  const typecheckResult = await runConfiguredCommandCheck(
    'typecheck',
    '类型检查',
    'typecheckCmd',
    config?.typecheckCmd,
    worktreePath,
    timeoutMs,
  );
  const testResult = await runConfiguredCommandCheck(
    'test',
    '单元测试',
    'testCmd',
    config?.testCmd,
    worktreePath,
    timeoutMs,
  );

  const checks: GateCheckResult[] = [
    scopeResult,
    staticResult,
    typecheckResult,
    testResult,
  ];
  const passed = checks.every((c) => c.status !== 'fail');
  const checkedAt = Date.now();

  return {
    passed,
    checkedAt,
    checks,
    ...(!passed ? { compactFailureJson: compressGateFailure(checks, 2048) } : {}),
  };
}
