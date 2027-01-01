import { execFile as nodeExecFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ORIGIN_HOST_ID, type AgentCli, type RemoteHost, type RemoteHostProbeResult } from '@relay/shared';

export interface ReverseTunnelSpec {
  remotePort: number;
  localHost: string;
  localPort: number;
}

export interface BuildSshBaseArgsOptions {
  controlPath?: string;
  controlDir?: string;
  interactivePty?: boolean;
  /** Override BatchMode=yes behavior (defaults to true when interactivePty is falsy). */
  batchMode?: boolean;
  connectTimeoutSec?: number;
  controlPersist?: string;
  reverseTunnel?: ReverseTunnelSpec;
}

export interface ExecFileFnOptions {
  timeout?: number;
  maxBuffer?: number;
  encoding?: BufferEncoding | 'buffer';
  env?: NodeJS.ProcessEnv;
  stdin?: string;
}

export interface ExecFileFnOutput {
  stdout: string | Buffer;
  stderr: string | Buffer;
  exitCode?: number;
}

export type ExecFileFn = (
  file: string,
  args: string[],
  options: ExecFileFnOptions,
) => Promise<ExecFileFnOutput>;

export interface ExecRemoteCommandOptions {
  timeoutMs?: number;
  maxBuffer?: number;
  sshBinary?: string;
  controlPath?: string;
  controlDir?: string;
  connectTimeoutSec?: number;
  controlPersist?: string;
  env?: NodeJS.ProcessEnv;
  execFileFn?: ExecFileFn;
  /** Text the command reads; keeps long or secret text off the command line. */
  stdin?: string;
}

export interface ExecRemoteCommandResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  /** Raw stdout bytes preserved before UTF-8 string decoding (used by RemoteJsonlObserver). */
  stdoutBuffer: Buffer;
}

export interface CloseControlMasterResult {
  closed: boolean;
  stdout: string;
  stderr: string;
  exitCode: number;
}

const HOSTNAME_RE =
  /^(?:[A-Za-z0-9][A-Za-z0-9.:%_-]{0,252}|\[[0-9a-fA-F:%]+\]|[0-9a-fA-F:]{2,45})$/;
const USERNAME_RE = /^[A-Za-z0-9_][A-Za-z0-9_.@-]{0,99}$/;
const PROXY_JUMP_RE = /^[A-Za-z0-9_][A-Za-z0-9_.,:@%[\]-]{0,255}$/;
const LOCAL_HOST_RE = /^(?:[A-Za-z0-9][A-Za-z0-9._-]{0,252}|\[[0-9a-fA-F:%]+\]|[0-9a-fA-F:]{2,45})$/;
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/;

/**
 * Strict POSIX single-quote escaping to prevent remote shell command injection.
 * Rejects NUL bytes because POSIX argv cannot contain them.
 */
export function shellQuote(value: string): string {
  const str = String(value);
  if (str.includes('\0')) {
    throw new Error('shellQuote: NUL byte is not allowed in POSIX shell arguments');
  }
  return `'${str.replace(/'/g, "'\\''")}'`;
}

/**
 * Safely quote a remote POSIX path, preserving safe leading `~` / `~/` home expansion
 * while single-quoting everything else to prevent injection.
 */
export function shellQuoteRemotePath(remotePath: string): string {
  const str = String(remotePath);
  if (!str || CONTROL_CHARS_RE.test(str)) {
    throw new Error('Remote path must be non-empty and contain no control characters');
  }
  if (str === '~') {
    return '"$HOME"';
  }
  if (str.startsWith('~/')) {
    return `"$HOME/"${shellQuote(str.slice(2))}`;
  }
  return shellQuote(str);
}

/**
 * Validate a RemoteHost configuration before passing any field to OpenSSH CLI.
 * Prevents OpenSSH option injection (leading '-') and control-character smuggling.
 */
export function validateRemoteHost(host: RemoteHost): void {
  if (!host || typeof host !== 'object') {
    throw new Error('RemoteHost configuration is required');
  }

  const hostname = String(host.host ?? '').trim();
  if (!hostname || hostname.startsWith('-') || !HOSTNAME_RE.test(hostname)) {
    throw new Error(`Invalid SSH host: "${hostname}"`);
  }

  const username = String(host.username ?? '').trim();
  if (!username || username.startsWith('-') || !USERNAME_RE.test(username)) {
    throw new Error(`Invalid SSH username: "${username}"`);
  }

  const port = Number(host.port ?? 22);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid SSH port: ${String(host.port)}`);
  }

  if (host.identity_file !== null && host.identity_file !== undefined && host.identity_file !== '') {
    const identity = String(host.identity_file).trim();
    if (identity.startsWith('-') || CONTROL_CHARS_RE.test(identity)) {
      throw new Error('Invalid SSH identity_file path');
    }
    if (identity.endsWith('.pub')) {
      throw new Error('SSH identity_file must be a private key path, not a .pub public key');
    }
  }

  if (host.proxy_jump !== null && host.proxy_jump !== undefined && host.proxy_jump !== '') {
    const jump = String(host.proxy_jump).trim();
    if (jump.startsWith('-') || CONTROL_CHARS_RE.test(jump) || !PROXY_JUMP_RE.test(jump)) {
      throw new Error(`Invalid SSH proxy_jump: "${jump}"`);
    }
  }

const VALID_AGENT_CLIS = new Set<AgentCli>(['claude', 'codex', 'agy', 'custom']);

  if (host.claude_bin !== undefined && host.claude_bin !== null && host.claude_bin !== '') {
    if (CONTROL_CHARS_RE.test(host.claude_bin)) {
      throw new Error('Invalid remote claude_bin path');
    }
  }

  if (host.codex_bin !== undefined && host.codex_bin !== null && host.codex_bin !== '') {
    if (CONTROL_CHARS_RE.test(host.codex_bin)) {
      throw new Error('Invalid remote codex_bin path');
    }
  }

  if (host.agy_bin !== undefined && host.agy_bin !== null && host.agy_bin !== '') {
    if (CONTROL_CHARS_RE.test(host.agy_bin)) {
      throw new Error('Invalid remote agy_bin path');
    }
  }

  if (host.default_agent !== undefined && host.default_agent !== null) {
    if (!VALID_AGENT_CLIS.has(host.default_agent)) {
      throw new Error(`Invalid remote default_agent: "${String(host.default_agent)}"`);
    }
  }
}

export function formatSshDestination(host: RemoteHost): string {
  validateRemoteHost(host);
  return `${host.username.trim()}@${host.host.trim()}`;
}

function defaultControlDir(): string {
  const uid = typeof process.getuid === 'function' ? String(process.getuid()) : 'user';
  return path.join(os.tmpdir(), `relay-ssh-${uid}`);
}

/**
 * Ensure the local SSH ControlPath directory exists with strict 0700 permissions
 * and is not a symlink.
 */
export function ensureControlDir(dir = defaultControlDir()): string {
  if (CONTROL_CHARS_RE.test(dir)) {
    throw new Error('Invalid SSH ControlPath directory');
  }

  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(dir);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`SSH ControlPath directory is not a regular directory: ${dir}`);
  }
  if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) {
    throw new Error(`SSH ControlPath directory is not owned by current user: ${dir}`);
  }
  if ((stat.mode & 0o077) !== 0) {
    fs.chmodSync(dir, 0o700);
  }
  return dir;
}

/**
 * Compute a deterministic, short local Unix domain socket path for SSH ControlMaster
 * under a 0700-protected directory (keeping well under the 104-byte sun_path limit).
 */
export function resolveControlPath(host: RemoteHost, controlDir?: string): string {
  validateRemoteHost(host);
  const dir = ensureControlDir(controlDir);
  // An edited identity or jump host must not reuse the previous connection.
  const key = JSON.stringify([host.id, host.username.trim(), host.host.trim(), host.port || 22,
    host.identity_file?.trim() || '', host.proxy_jump?.trim() || '']);
  const hash = createHash('sha256').update(key).digest('hex').slice(0, 16);
  return path.join(dir, `cm-${hash}`);
}

function formatReverseTunnelArg(tunnel: ReverseTunnelSpec): string {
  if (!Number.isInteger(tunnel.remotePort) || tunnel.remotePort < 1 || tunnel.remotePort > 65535) {
    throw new Error(`Invalid reverseTunnel.remotePort: ${String(tunnel.remotePort)}`);
  }
  if (!Number.isInteger(tunnel.localPort) || tunnel.localPort < 1 || tunnel.localPort > 65535) {
    throw new Error(`Invalid reverseTunnel.localPort: ${String(tunnel.localPort)}`);
  }
  const localHost = String(tunnel.localHost ?? '').trim();
  if (!localHost || localHost.startsWith('-') || !LOCAL_HOST_RE.test(localHost)) {
    throw new Error(`Invalid reverseTunnel.localHost: "${localHost}"`);
  }
  const formattedHost =
    localHost.includes(':') && !localHost.startsWith('[') ? `[${localHost}]` : localHost;
  return `${tunnel.remotePort}:${formattedHost}:${tunnel.localPort}`;
}

/**
 * Build safe OpenSSH base arguments (ControlMaster multiplexing, keepalive, host-key
 * policy, optional BatchMode/-tt, port, identity_file, proxy_jump, and -R reverse tunnel).
 */
export function buildSshBaseArgs(
  host: RemoteHost,
  opts: BuildSshBaseArgsOptions = {},
): string[] {
  validateRemoteHost(host);

  const controlPath = opts.controlPath ?? resolveControlPath(host, opts.controlDir);
  if (CONTROL_CHARS_RE.test(controlPath)) {
    throw new Error('Invalid SSH ControlPath');
  }

  const controlPersist = opts.controlPersist ?? '10m';
  if (CONTROL_CHARS_RE.test(controlPersist)) {
    throw new Error('Invalid SSH ControlPersist value');
  }

  const connectTimeout = Math.max(1, Math.floor(opts.connectTimeoutSec ?? 10));
  const useBatchMode = opts.batchMode ?? !opts.interactivePty;

  const args: string[] = [
    '-o',
    'ControlMaster=auto',
    '-o',
    `ControlPersist=${controlPersist}`,
    '-o',
    `ControlPath=${controlPath}`,
    '-o',
    'ServerAliveInterval=15',
    '-o',
    'ServerAliveCountMax=3',
    '-o',
    'StrictHostKeyChecking=accept-new',
    '-o',
    `ConnectTimeout=${connectTimeout}`,
  ];

  if (useBatchMode) {
    args.push('-o', 'BatchMode=yes');
  }

  if (opts.interactivePty) {
    args.push('-tt');
  }

  if (host.port) {
    args.push('-p', String(host.port));
  }

  if (host.identity_file && host.identity_file.trim().length > 0) {
    args.push('-i', host.identity_file.trim(), '-o', 'IdentitiesOnly=yes');
  }

  if (host.proxy_jump && host.proxy_jump.trim().length > 0) {
    args.push('-J', host.proxy_jump.trim());
  }

  if (opts.reverseTunnel) {
    args.push('-R', formatReverseTunnelArg(opts.reverseTunnel));
  }

  return args;
}

const defaultExecFileFn: ExecFileFn = (file, args, options) =>
  new Promise((resolve, reject) => {
    const child = nodeExecFile(
      file,
      args,
      {
        timeout: options.timeout,
        maxBuffer: options.maxBuffer,
        encoding: 'buffer',
        env: options.env,
      },
      (err, stdout, stderr) => {
        if (err) {
          const enriched = err as Error & {
            code?: number | string;
            killed?: boolean;
            stdout?: Buffer | string;
            stderr?: Buffer | string;
          };
          enriched.stdout = stdout;
          enriched.stderr = stderr;
          reject(enriched);
          return;
        }
        resolve({ stdout, stderr, exitCode: 0 });
      },
    );
    if (options.stdin !== undefined) {
      child.stdin?.on('error', () => {});
      child.stdin?.end(options.stdin);
    }
  });

function toBuffer(value: string | Buffer | undefined): Buffer {
  if (Buffer.isBuffer(value)) return value;
  if (typeof value === 'string') return Buffer.from(value, 'utf8');
  return Buffer.alloc(0);
}

function toUtf8String(value: string | Buffer | undefined): string {
  if (typeof value === 'string') return value;
  if (Buffer.isBuffer(value)) return value.toString('utf8');
  return '';
}

/**
 * Execute a single non-interactive command on a remote host via SSH ControlMaster.
 */
export async function execRemoteCommand(
  host: RemoteHost,
  remoteCommand: string,
  opts: ExecRemoteCommandOptions = {},
): Promise<ExecRemoteCommandResult> {
  validateRemoteHost(host);
  if (typeof remoteCommand !== 'string' || remoteCommand.includes('\0')) {
    throw new Error('Invalid remoteCommand');
  }

  if (host.id === ORIGIN_HOST_ID) {
    const stderr = `这是「${host.name}」上的内容，Saidone 现在常驻在别的机器上，够不着它。切回轻量模式就能用`;
    return { stdout: '', stderr, exitCode: 255, stdoutBuffer: Buffer.alloc(0) };
  }

  const sshBinary = opts.sshBinary ?? 'ssh';
  const baseArgs = buildSshBaseArgs(host, {
    controlPath: opts.controlPath,
    controlDir: opts.controlDir,
    interactivePty: false,
    batchMode: true,
    connectTimeoutSec: opts.connectTimeoutSec,
    controlPersist: opts.controlPersist,
  });
  const args = [...baseArgs, '-T', formatSshDestination(host), remoteCommand];
  const execFileFn = opts.execFileFn ?? defaultExecFileFn;

  try {
    const res = await execFileFn(sshBinary, args, {
      timeout: opts.timeoutMs ?? 15_000,
      maxBuffer: opts.maxBuffer ?? 16 * 1024 * 1024,
      encoding: 'buffer',
      env: opts.env,
      stdin: opts.stdin,
    });
    const stdoutBuffer = toBuffer(res.stdout);
    const stdout = typeof res.stdout === 'string' ? res.stdout : stdoutBuffer.toString('utf8');
    const stderr = toUtf8String(res.stderr);
    const exitCode = typeof res.exitCode === 'number' ? res.exitCode : 0;
    return { stdout, stderr, exitCode, stdoutBuffer };
  } catch (err) {
    const e = err as Error & {
      code?: number | string;
      killed?: boolean;
      stdout?: Buffer | string;
      stderr?: Buffer | string;
    };
    const stdoutBuffer = toBuffer(e.stdout);
    const stdout = typeof e.stdout === 'string' ? e.stdout : stdoutBuffer.toString('utf8');
    const stderr = toUtf8String(e.stderr) || e.message || 'SSH command failed';
    let exitCode = 1;
    if (typeof e.code === 'number') {
      exitCode = e.code;
    } else if (e.code === 'ENOENT') {
      exitCode = 127;
    } else if (e.killed) {
      exitCode = 124;
    }
    return { stdout, stderr, exitCode, stdoutBuffer };
  }
}

// SSH command sessions otherwise skip login PATH setup (notably Homebrew on macOS).
export function loginCommand(script: string): string {
  return 'exec "${SHELL:-/bin/sh}" -lc ' + shellQuote(script);
}

/**
 * ssh answers 255 when the connection fails, but so may the command itself: git
 * does when it cannot add a worktree. Moved to 254 there, 255 only means ssh.
 */
export function without255(script: string): string {
  return `(\n${script}\n); c=$?; [ "$c" -ne 255 ] || c=254; exit "$c"`;
}

const PROBE_BEGIN_MARKER = '__RELAY_PROBE_BEGIN__';
const PROBE_END_MARKER = '__RELAY_PROBE_END__';

function buildProbeRemoteScript(host: RemoteHost): string {
  const claudeBin = host.claude_bin?.trim() || 'claude';
  const codexBin = host.codex_bin?.trim() || 'codex';
  const agyBin = host.agy_bin?.trim() || 'agy';
  const claudeQuoted = shellQuoteRemotePath(claudeBin);
  const codexQuoted = shellQuoteRemotePath(codexBin);
  const agyQuoted = shellQuoteRemotePath(agyBin);
  const parts = [
    `printf '${PROBE_BEGIN_MARKER}\\n'`,
    `printf 'HOSTNAME=%s\\n' "$(hostname 2>/dev/null || uname -n 2>/dev/null || true)"`,
    `printf 'OS=%s\\n' "$(uname -s 2>/dev/null || true)"`,
    `printf 'CLAUDE=%s\\n' "$(${claudeQuoted} --version 2>/dev/null | head -n 1 || true)"`,
    `printf 'CODEX=%s\\n' "$(${codexQuoted} --version 2>/dev/null | head -n 1 || true)"`,
    `printf 'AGY=%s\\n' "$(${agyQuoted} --version 2>/dev/null | head -n 1 || true)"`,
    `printf 'GIT=%s\\n' "$(git --version 2>/dev/null | head -n 1 || true)"`,
  ];

  if (host.default_cwd && host.default_cwd.trim().length > 0) {
    const cwdQuoted = shellQuoteRemotePath(host.default_cwd.trim());
    parts.push(`printf 'CWD_EXISTS=%s\\n' "$([ -d ${cwdQuoted} ] && echo 1 || echo 0)"`);
  }

  parts.push(`printf '${PROBE_END_MARKER}\\n'`);
  return parts.join('; ');
}

function parseProbeOutput(stdout: string): Record<string, string> | null {
  const beginIdx = stdout.indexOf(PROBE_BEGIN_MARKER);
  if (beginIdx === -1) return null;
  const afterBegin = stdout.slice(beginIdx + PROBE_BEGIN_MARKER.length);
  const endIdx = afterBegin.indexOf(PROBE_END_MARKER);
  const block = endIdx === -1 ? afterBegin : afterBegin.slice(0, endIdx);

  const fields: Record<string, string> = {};
  for (const rawLine of block.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const eqIdx = line.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = line.slice(0, eqIdx).trim();
    const val = line.slice(eqIdx + 1).trim();
    fields[key] = val;
  }
  return fields;
}

/**
 * Probe a remote host over SSH ControlMaster for connectivity, round-trip latency,
 * hostname, OS (`uname -s`), `<claude_bin> --version`, `git --version`, and `default_cwd`.
 */
export async function probeRemoteHost(
  host: RemoteHost,
  opts: ExecRemoteCommandOptions = {},
): Promise<RemoteHostProbeResult> {
  const startedAt = Date.now();
  try {
    validateRemoteHost(host);
  } catch (err) {
    const now = Date.now();
    return {
      hostId: host?.id ?? 'unknown',
      reachable: false,
      latencyMs: Math.max(0, now - startedAt),
      error: err instanceof Error ? err.message : String(err),
      checkedAt: now,
    };
  }

  const probeScript = loginCommand(buildProbeRemoteScript(host));
  const res = await execRemoteCommand(host, probeScript, {
    ...opts,
    timeoutMs: opts.timeoutMs ?? 12_000,
  });
  const checkedAt = Date.now();
  const latencyMs = Math.max(0, checkedAt - startedAt);

  const fields = parseProbeOutput(res.stdout);
  if (res.exitCode !== 0 && !fields) {
    const errText = (res.stderr || res.stdout || `SSH probe exited with code ${res.exitCode}`)
      .trim()
      .slice(0, 500);
    return {
      hostId: host.id,
      reachable: false,
      latencyMs,
      error: errText,
      checkedAt,
    };
  }

  if (!fields) {
    const errText = (res.stderr || 'SSH probe returned unexpected output').trim().slice(0, 500);
    return {
      hostId: host.id,
      reachable: false,
      latencyMs,
      error: errText,
      checkedAt,
    };
  }

  const hasDefaultCwd = Boolean(host.default_cwd && host.default_cwd.trim().length > 0);

  return {
    hostId: host.id,
    reachable: true,
    latencyMs,
    hostname: fields.HOSTNAME || undefined,
    os: fields.OS || undefined,
    claudeVersion: fields.CLAUDE ? fields.CLAUDE : null,
    codexVersion: fields.CODEX ? fields.CODEX : null,
    agyVersion: fields.AGY ? fields.AGY : null,
    gitVersion: fields.GIT ? fields.GIT : null,
    ...(hasDefaultCwd ? { defaultCwdExists: fields.CWD_EXISTS === '1' } : {}),
    checkedAt,
  };
}

/**
 * Asks the shared connection for a port on the executor that leads back to
 * 127.0.0.1:<localPort>. The executor picks a free one: a fixed port can stay
 * taken for a long time by a connection that dropped.
 */
export async function openReversePort(host: RemoteHost, localPort: number, opts: ExecRemoteCommandOptions = {}): Promise<number | null> {
  const controlPath = opts.controlPath ?? resolveControlPath(host, opts.controlDir);
  const args = ['-o', `ControlPath=${controlPath}`, '-o', 'BatchMode=yes', '-O', 'forward',
    '-R', `0:127.0.0.1:${Math.floor(localPort)}`, formatSshDestination(host)];
  try {
    const res = await (opts.execFileFn ?? defaultExecFileFn)(opts.sshBinary ?? 'ssh', args, {
      timeout: opts.timeoutMs ?? 8000, maxBuffer: 1024 * 1024, encoding: 'buffer', env: opts.env,
    });
    const port = Number(/^\s*(\d+)\s*$/m.exec(toUtf8String(res.stdout))?.[1]);
    return port > 0 && port < 65536 ? port : null;
  } catch {
    return null;
  }
}

/**
 * Makes a port of the executor's own localhost reachable through a socket file here, over
 * the shared connection. A file instead of a port: no web page can get at it, and it is
 * readable by this user only. Null when it worked, else what ssh said.
 */
export async function openLocalSocket(host: RemoteHost, socketPath: string, port: number, opts: ExecRemoteCommandOptions = {}): Promise<string | null> {
  // The shared connection may have ended meanwhile; any command brings it back.
  const up = await execRemoteCommand(host, 'true', { ...opts, timeoutMs: opts.timeoutMs ?? 12_000 });
  if (up.exitCode !== 0) return up.stderr.trim() || 'ssh failed';
  fs.rmSync(socketPath, { force: true });
  const res = await forwardLocalSocket('forward', host, socketPath, port, opts);
  return res.exitCode === 0 ? null : res.stderr.trim() || 'ssh failed';
}

export async function closeLocalSocket(host: RemoteHost, socketPath: string, port: number, opts: ExecRemoteCommandOptions = {}): Promise<void> {
  await forwardLocalSocket('cancel', host, socketPath, port, opts);
  fs.rmSync(socketPath, { force: true });
}

async function forwardLocalSocket(
  action: 'forward' | 'cancel', host: RemoteHost, socketPath: string, port: number, opts: ExecRemoteCommandOptions,
): Promise<{ exitCode: number; stderr: string }> {
  const controlPath = opts.controlPath ?? resolveControlPath(host, opts.controlDir);
  const args = ['-o', `ControlPath=${controlPath}`, '-o', 'BatchMode=yes', '-O', action,
    '-L', `${socketPath}:localhost:${Math.floor(port)}`, formatSshDestination(host)];
  try {
    const res = await (opts.execFileFn ?? defaultExecFileFn)(opts.sshBinary ?? 'ssh', args, {
      timeout: opts.timeoutMs ?? 8000, maxBuffer: 1024 * 1024, encoding: 'buffer', env: opts.env,
    });
    return { exitCode: res.exitCode ?? 0, stderr: toUtf8String(res.stderr) };
  } catch (err) {
    const e = err as Error & { stderr?: Buffer | string };
    return { exitCode: 1, stderr: toUtf8String(e.stderr) || e.message };
  }
}

/**
 * Cleanly terminate the multiplexed SSH ControlMaster process using `ssh -O exit`.
 */
export async function closeControlMaster(
  host: RemoteHost,
  opts: ExecRemoteCommandOptions = {},
): Promise<CloseControlMasterResult> {
  validateRemoteHost(host);

  const sshBinary = opts.sshBinary ?? 'ssh';
  const controlPath = opts.controlPath ?? resolveControlPath(host, opts.controlDir);
  const connectTimeout = Math.max(1, Math.floor(opts.connectTimeoutSec ?? 5));

  const args: string[] = [
    '-o',
    `ControlPath=${controlPath}`,
    '-o',
    'BatchMode=yes',
    '-o',
    `ConnectTimeout=${connectTimeout}`,
  ];

  if (host.port) {
    args.push('-p', String(host.port));
  }
  if (host.identity_file && host.identity_file.trim().length > 0) {
    args.push('-i', host.identity_file.trim(), '-o', 'IdentitiesOnly=yes');
  }
  if (host.proxy_jump && host.proxy_jump.trim().length > 0) {
    args.push('-J', host.proxy_jump.trim());
  }

  args.push('-O', 'exit', formatSshDestination(host));

  const execFileFn = opts.execFileFn ?? defaultExecFileFn;
  try {
    const res = await execFileFn(sshBinary, args, {
      timeout: opts.timeoutMs ?? 8_000,
      maxBuffer: opts.maxBuffer ?? 1024 * 1024,
      encoding: 'buffer',
      env: opts.env,
    });
    const exitCode = typeof res.exitCode === 'number' ? res.exitCode : 0;
    return {
      closed: exitCode === 0,
      stdout: toUtf8String(res.stdout),
      stderr: toUtf8String(res.stderr),
      exitCode,
    };
  } catch (err) {
    const e = err as Error & {
      code?: number | string;
      stdout?: Buffer | string;
      stderr?: Buffer | string;
    };
    return {
      closed: false,
      stdout: toUtf8String(e.stdout),
      stderr: toUtf8String(e.stderr) || e.message || 'Failed to close SSH ControlMaster',
      exitCode: typeof e.code === 'number' ? e.code : 1,
    };
  }
}
