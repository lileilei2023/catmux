import { existsSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const DEFAULT_GIT_TIMEOUT_MS = 60_000;
export const DEFAULT_GH_TIMEOUT_MS = 60_000;
export const DEFAULT_MAX_BUFFER_BYTES = 16 * 1024 * 1024;

/**
 * Environment variables stripped from git/gh subprocesses to prevent accidental
 * leakage of unrelated LLM or cloud credentials.
 */
const STRIPPED_ENV_KEYS = new Set([
  'ANTHROPIC_API_KEY',
  'OPENAI_API_KEY',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
]);

/**
 * Non-interactive environment overrides forced on every git/gh invocation.
 */
const FORCED_NON_INTERACTIVE_ENV: Record<string, string> = {
  GIT_TERMINAL_PROMPT: '0',
  // A status read in the background must not hold the index just when the agent in that worktree commits.
  GIT_OPTIONAL_LOCKS: '0',
  GH_PROMPT_DISABLED: '1',
  GH_NO_UPDATE_NOTIFIER: '1',
  NO_COLOR: '1',
  GIT_PAGER: 'cat',
};

const VALID_REF_RE =
  /^(?!-)(?!.*\.\.)(?!.*\/\/)(?!.*@\{)(?!.*\.lock$)(?!.*\/$)(?!.*\.$)[A-Za-z0-9._/+-]{1,200}$/;

const VALID_TASK_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export interface ExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
}

export interface ExecOptions {
  cwd?: string;
  timeoutMs?: number;
  envExtra?: Record<string, string | undefined>;
  maxBuffer?: number;
}

export type CommandRunner = ((
  cmd: string,
  args: string[],
  options?: ExecOptions,
) => Promise<ExecResult>) & { remote?: boolean };

export type GhExecFn = (
  args: string[],
  options?: ExecOptions,
) => Promise<ExecResult>;

export class GitCommandError extends Error {
  readonly cmd: string;
  readonly args: string[];
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;

  constructor(
    message: string,
    details: {
      cmd: string;
      args: string[];
      exitCode: number;
      stdout: string;
      stderr: string;
      timedOut?: boolean;
    },
  ) {
    super(message);
    this.name = 'GitCommandError';
    this.cmd = details.cmd;
    this.args = details.args;
    this.exitCode = details.exitCode;
    this.stdout = details.stdout;
    this.stderr = details.stderr;
    this.timedOut = Boolean(details.timedOut);
  }
}

/**
 * Validate a Git ref/branch name to block option injection (leading `-`) and
 * illegal ref syntax (ported from Catmux `remote-tasks.js`).
 */
export function validateRefName(ref: string): string {
  if (typeof ref !== 'string' || !VALID_REF_RE.test(ref)) {
    throw new Error(`Invalid git ref name: ${String(ref)}`);
  }
  return ref;
}

/**
 * Validate a Relay task ID before deriving worktree paths or branch names.
 */
export function validateTaskId(taskId: string): string {
  if (
    typeof taskId !== 'string' ||
    !VALID_TASK_ID_RE.test(taskId) ||
    taskId.includes('..')
  ) {
    throw new Error(`Invalid task ID: ${String(taskId)}`);
  }
  return taskId;
}

/**
 * Build a sanitized, non-interactive environment for git/gh child processes.
 */
export function buildSafeGitEnv(
  envExtra?: Record<string, string | undefined>,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !STRIPPED_ENV_KEYS.has(key)) {
      env[key] = value;
    }
  }
  if (envExtra) {
    for (const [key, value] of Object.entries(envExtra)) {
      if (value === undefined) {
        delete env[key];
      } else {
        env[key] = value;
      }
    }
  }
  // Always enforce non-interactive flags last so callers cannot disable them.
  for (const [key, value] of Object.entries(FORCED_NON_INTERACTIVE_ENV)) {
    env[key] = value;
  }
  return env;
}

/**
 * Safely execute a command via `child_process.execFile` (never invokes a shell).
 * Never throws on non-zero exit codes; returns structured `ExecResult`.
 */
export async function execCommand(
  cmd: string,
  args: string[],
  options: ExecOptions = {},
): Promise<ExecResult> {
  const timeout = options.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS;
  const maxBuffer = options.maxBuffer ?? DEFAULT_MAX_BUFFER_BYTES;
  const env = buildSafeGitEnv(options.envExtra);

  try {
    const { stdout, stderr } = await execFileAsync(cmd, args, {
      cwd: options.cwd,
      timeout,
      maxBuffer,
      env,
      encoding: 'utf8',
      windowsHide: true,
    });
    return {
      exitCode: 0,
      stdout: typeof stdout === 'string' ? stdout : String(stdout),
      stderr: typeof stderr === 'string' ? stderr : String(stderr),
      timedOut: false,
    };
  } catch (err: unknown) {
    const e = err as NodeJS.ErrnoException & {
      code?: string | number;
      killed?: boolean;
      signal?: string | null;
      stdout?: string | Buffer;
      stderr?: string | Buffer;
    };

    const stdout =
      typeof e.stdout === 'string'
        ? e.stdout
        : e.stdout
          ? e.stdout.toString('utf8')
          : '';
    const stderr =
      typeof e.stderr === 'string'
        ? e.stderr
        : e.stderr
          ? e.stderr.toString('utf8')
          : '';

    if (e.code === 'ENOENT') {
      return {
        exitCode: 127,
        stdout,
        stderr: stderr || `Command not found: ${cmd}`,
        timedOut: false,
      };
    }

    if (e.killed || e.signal === 'SIGTERM' || e.code === 'ETIMEDOUT') {
      return {
        exitCode: 124,
        stdout,
        stderr: stderr || `Command timed out after ${timeout}ms: ${cmd} ${args.slice(0, 3).join(' ')}`,
        timedOut: true,
      };
    }

    const exitCode = typeof e.code === 'number' ? e.code : 1;
    return {
      exitCode,
      stdout,
      stderr: stderr || e.message || `${cmd} exited with code ${exitCode}`,
      timedOut: false,
    };
  }
}

export interface GitExecOptions extends Omit<ExecOptions, 'cwd'> {
  runner?: CommandRunner;
}

/**
 * Execute a `git` command in `cwd` using `execFile` with non-interactive env.
 */
export async function execGit(
  cwd: string,
  args: string[],
  options: GitExecOptions = {},
): Promise<ExecResult> {
  const runner = options.runner ?? execCommand;
  const fullArgs = ['--no-pager', '-c', 'core.quotepath=false', '-C', cwd, ...args];
  return runner('git', fullArgs, {
    cwd,
    timeoutMs: options.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS,
    envExtra: options.envExtra,
    maxBuffer: options.maxBuffer,
  });
}

/**
 * Execute a `git` command and throw `GitCommandError` if exit code is non-zero.
 */
export async function execGitOrThrow(
  cwd: string,
  args: string[],
  options: GitExecOptions = {},
): Promise<string> {
  const res = await execGit(cwd, args, options);
  if (res.exitCode !== 0) {
    const detail = (res.stderr || res.stdout || `git exited with code ${res.exitCode}`).trim();
    throw new GitCommandError(`git ${args[0] ?? ''} failed: ${detail}`, {
      cmd: 'git',
      args,
      exitCode: res.exitCode,
      stdout: res.stdout,
      stderr: res.stderr,
      timedOut: res.timedOut,
    });
  }
  return res.stdout;
}

export interface GhExecOptions extends Omit<ExecOptions, 'cwd'> {
  ghExec?: GhExecFn;
  runner?: CommandRunner;
}

/**
 * Execute a `gh` (GitHub CLI) command safely with optional mock injection.
 */
export async function execGh(
  cwd: string,
  args: string[],
  options: GhExecOptions = {},
): Promise<ExecResult> {
  const execOpts: ExecOptions = {
    cwd,
    timeoutMs: options.timeoutMs ?? DEFAULT_GH_TIMEOUT_MS,
    envExtra: options.envExtra,
    maxBuffer: options.maxBuffer,
  };
  if (options.ghExec) {
    return options.ghExec(args, execOpts);
  }
  const runner = options.runner ?? execCommand;
  if (!options.runner && !existsSync(cwd)) throw new Error('本地仓库目录不存在，请检查项目路径或 SSH 执行器绑定');
  const res = await runner('gh', args, execOpts);
  if (!options.runner && res.exitCode === 127) {
    const gh = ['/opt/homebrew/bin/gh', '/usr/local/bin/gh'].find(p => existsSync(p));
    if (gh) return runner(gh, args, execOpts);
  }
  return res;
}

/**
 * Execute a `gh` command and throw `GitCommandError` if exit code is non-zero.
 */
export async function execGhOrThrow(
  cwd: string,
  args: string[],
  options: GhExecOptions = {},
): Promise<string> {
  const res = await execGh(cwd, args, options);
  if (res.exitCode !== 0) {
    const detail = (res.stderr || res.stdout || `gh exited with code ${res.exitCode}`).trim();
    throw new GitCommandError(`gh ${args.slice(0, 2).join(' ')} failed: ${detail}`, {
      cmd: 'gh',
      args,
      exitCode: res.exitCode,
      stdout: res.stdout,
      stderr: res.stderr,
      timedOut: res.timedOut,
    });
  }
  return res.stdout;
}
