// ============================================================================
// Lane 2B: Sanitized Subprocess Command Runner for 0-Token Gate
// Enforces GIT_TERMINAL_PROMPT=0, strips sensitive credentials, bounds output,
// and kills the entire detached process group (SIGTERM -> SIGKILL) on timeout.
// ============================================================================

import { spawn } from 'node:child_process';
import path from 'node:path';
import { DEFAULT_TOOL_TIMEOUT_MS } from '@relay/shared';

export interface ShellGateCommandResult {
  ok: boolean;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  durationMs: number;
  stdout: string;
  stderr: string;
  file?: string;
  line?: number;
  tailError?: string;
}

const SENSITIVE_EXACT_KEYS = new Set<string>([
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'CLAUDE_API_KEY',
  'OPENAI_API_KEY',
  'OPENAI_ORG_ID',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_ACCESS_KEY_ID',
  'AWS_SESSION_TOKEN',
  'GITHUB_TOKEN',
  'GH_TOKEN',
  'GITLAB_TOKEN',
  'NPM_TOKEN',
  'NODE_AUTH_TOKEN',
  'RELAY_HOOK_TOKEN',
  'GOOGLE_API_KEY',
  'GEMINI_API_KEY',
  'AZURE_OPENAI_API_KEY',
  'SLACK_TOKEN',
  'SLACK_BOT_TOKEN',
  'LINEAR_API_KEY',
  'STRIPE_SECRET_KEY',
]);

const SENSITIVE_KEY_PATTERNS: readonly RegExp[] = [
  /^ANTHROPIC_/i,
  /^OPENAI_/i,
  /^RELAY_HOOK_/i,
  /(?:^|_)(?:API_KEY|SECRET_KEY|ACCESS_KEY|SECRET_ACCESS_KEY|AUTH_TOKEN|PRIVATE_KEY|PASSWORD|PASSWD|CREDENTIALS?)$/i,
];

const MAX_STREAM_BYTES = 256 * 1024;
const MAX_TAIL_ERROR_CHARS = 1200;
const KILL_GRACE_MS = 500;

// eslint-disable-next-line no-control-regex
const ANSI_ESCAPE_RE = /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g;

export function stripAnsi(text: string): string {
  return text.replace(ANSI_ESCAPE_RE, '');
}

function isSensitiveEnvKey(key: string): boolean {
  if (SENSITIVE_EXACT_KEYS.has(key) || SENSITIVE_EXACT_KEYS.has(key.toUpperCase())) {
    return true;
  }
  return SENSITIVE_KEY_PATTERNS.some((re) => re.test(key));
}

/**
 * Build a sanitized environment for gate child processes:
 * - Removes API keys, cloud secrets, GitHub tokens, and Relay hook tokens
 * - Forces GIT_TERMINAL_PROMPT=0 and CI=true
 */
export function buildSanitizedEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const sanitized: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    if (isSensitiveEnvKey(key)) continue;
    sanitized[key] = value;
  }
  sanitized.GIT_TERMINAL_PROMPT = '0';
  sanitized.CI = 'true';
  return sanitized;
}

class BoundedTailBuffer {
  private chunks: Buffer[] = [];
  private totalBytes = 0;

  constructor(private readonly maxBytes: number) {}

  append(chunk: Buffer): void {
    if (chunk.length === 0) return;
    if (chunk.length >= this.maxBytes) {
      this.chunks = [chunk.subarray(chunk.length - this.maxBytes)];
      this.totalBytes = this.maxBytes;
      return;
    }
    this.chunks.push(chunk);
    this.totalBytes += chunk.length;
    while (this.totalBytes > this.maxBytes && this.chunks.length > 1) {
      const removed = this.chunks.shift()!;
      this.totalBytes -= removed.length;
    }
    if (this.totalBytes > this.maxBytes && this.chunks.length === 1) {
      const only = this.chunks[0];
      this.chunks[0] = only.subarray(only.length - this.maxBytes);
      this.totalBytes = this.maxBytes;
    }
  }

  toString(): string {
    if (this.chunks.length === 0) return '';
    return Buffer.concat(this.chunks).toString('utf8');
  }
}

const CODE_FILE_EXT =
  '(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|py|pyi|go|rs|java|kt|c|cc|cpp|h|hpp|rb|php|cs|swift|vue|svelte|json|yaml|yml)';

const FILE_LINE_PATTERNS: readonly RegExp[] = [
  // TypeScript tsc: src/foo.ts(42,10): error TS2322
  new RegExp(`([^\\s():'"<>]+\\.${CODE_FILE_EXT})\\((\\d+),\\d+\\)`),
  // Python traceback: File "/path/to/app.py", line 42
  /File "([^"]+)", line (\d+)/,
  // Standard compiler / stack trace: src/foo.ts:42:10 or src/foo.go:42
  new RegExp(`([^\\s():'"<>]+\\.${CODE_FILE_EXT}):(\\d+)(?::\\d+)?`),
];

function normalizeExtractedFile(rawFile: string, cwd: string): string {
  const cleaned = rawFile.replace(/^file:\/\//, '').trim();
  if (path.isAbsolute(cleaned)) {
    const rel = path.relative(cwd, cleaned);
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
      return rel.split(path.sep).join('/');
    }
  }
  return cleaned.replace(/^\.\//, '');
}

function isExternalFrame(filePath: string): boolean {
  return (
    filePath.includes('node_modules/') ||
    filePath.includes('node_modules\\') ||
    filePath.startsWith('node:')
  );
}

/**
 * Extract the first relevant `file:line` error location from compiler/test output.
 */
export function extractFileLine(
  output: string,
  cwd: string,
): { file: string; line: number } | undefined {
  const clean = stripAnsi(output);
  const lines = clean.split(/\r?\n/);
  let fallback: { file: string; line: number } | undefined;

  for (const rawLine of lines) {
    for (const re of FILE_LINE_PATTERNS) {
      const match = re.exec(rawLine);
      if (!match) continue;
      const lineNum = Number.parseInt(match[2], 10);
      if (!Number.isFinite(lineNum) || lineNum <= 0) continue;
      const normalized = normalizeExtractedFile(match[1], cwd);
      const hit = { file: normalized, line: lineNum };
      if (!isExternalFrame(normalized)) {
        return hit;
      }
      if (!fallback) {
        fallback = hit;
      }
    }
  }
  return fallback;
}

/**
 * Extract a concise tail error snippet from stdout/stderr.
 */
export function extractTailError(
  stdout: string,
  stderr: string,
  timedOut: boolean,
  timeoutMs: number,
): string {
  const cleanStderr = stripAnsi(stderr).trim();
  const cleanStdout = stripAnsi(stdout).trim();
  const combined = [cleanStderr, cleanStdout].filter(Boolean).join('\n');
  const nonEmptyLines = combined
    .split(/\r?\n/)
    .map((l) => l.trimEnd())
    .filter((l) => l.trim().length > 0);

  const tailLines = nonEmptyLines.slice(-15).join('\n');
  let body = tailLines;
  if (body.length > MAX_TAIL_ERROR_CHARS) {
    body = `...${body.slice(body.length - (MAX_TAIL_ERROR_CHARS - 3))}`;
  }

  if (timedOut) {
    const prefix = `Command timed out after ${timeoutMs}ms`;
    return body ? `${prefix}\n${body}` : prefix;
  }
  return body || 'Command exited with non-zero status without error output';
}

function killProcessGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      // Process already exited
    }
  }
}

/**
 * Execute a shell gate command in an isolated detached process group with
 * sanitized environment, bounded output capture, and SIGTERM -> SIGKILL timeout enforcement.
 */
export async function runShellGateCommand(
  cmd: string,
  cwd: string,
  timeoutMs = DEFAULT_TOOL_TIMEOUT_MS,
): Promise<ShellGateCommandResult> {
  const startedAt = Date.now();
  const effectiveTimeout = Math.max(50, timeoutMs);

  return new Promise<ShellGateCommandResult>((resolve) => {
    const stdoutBuf = new BoundedTailBuffer(MAX_STREAM_BYTES);
    const stderrBuf = new BoundedTailBuffer(MAX_STREAM_BYTES);

    let settled = false;
    let timedOut = false;
    let timeoutTimer: NodeJS.Timeout | undefined;
    let killTimer: NodeJS.Timeout | undefined;

    const child = spawn('/bin/sh', ['-c', cmd], {
      cwd,
      env: buildSanitizedEnv(),
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const cleanupTimers = (): void => {
      if (timeoutTimer) {
        clearTimeout(timeoutTimer);
        timeoutTimer = undefined;
      }
      if (killTimer) {
        clearTimeout(killTimer);
        killTimer = undefined;
      }
    };

    const finish = (
      exitCode: number | null,
      signal: NodeJS.Signals | null,
      spawnError?: Error,
    ): void => {
      if (settled) return;
      settled = true;
      cleanupTimers();

      const durationMs = Date.now() - startedAt;
      const stdout = stdoutBuf.toString();
      const stderr = spawnError
        ? [stderrBuf.toString(), spawnError.message].filter(Boolean).join('\n')
        : stderrBuf.toString();
      const ok = !timedOut && !spawnError && exitCode === 0;

      if (ok) {
        resolve({
          ok: true,
          exitCode: 0,
          signal,
          timedOut: false,
          durationMs,
          stdout,
          stderr,
        });
        return;
      }

      const location = extractFileLine(`${stderr}\n${stdout}`, cwd);
      const tailError = extractTailError(stdout, stderr, timedOut, effectiveTimeout);
      resolve({
        ok: false,
        exitCode,
        signal,
        timedOut,
        durationMs,
        stdout,
        stderr,
        ...(location ? { file: location.file, line: location.line } : {}),
        tailError,
      });
    };

    child.stdout?.on('data', (chunk: Buffer) => {
      stdoutBuf.append(chunk);
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      stderrBuf.append(chunk);
    });

    child.on('error', (err) => {
      finish(null, null, err);
    });

    child.on('close', (code, signal) => {
      finish(code, signal);
    });

    timeoutTimer = setTimeout(() => {
      timedOut = true;
      if (child.pid !== undefined) {
        killProcessGroup(child.pid, 'SIGTERM');
        killTimer = setTimeout(() => {
          if (!settled && child.pid !== undefined) {
            killProcessGroup(child.pid, 'SIGKILL');
          }
        }, KILL_GRACE_MS);
        killTimer.unref();
      }
    }, effectiveTimeout);
    timeoutTimer.unref();
  });
}
