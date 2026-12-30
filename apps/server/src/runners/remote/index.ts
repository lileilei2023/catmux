import { randomUUID } from 'node:crypto';
import os from 'node:os';
import {
  normalizePermissionModeForAgent,
  type AgentCli,
  type ClaudeHookPayload,
  type EffortLevel,
  type PermissionMode,
  type RemoteHost,
  type RunnerAdapter,
  type RunnerCallbacks,
  type StartSessionInput,
  type SystemEventPayload,
} from '@relay/shared';
import {
  type GenerateClaudeHooksOptions,
  type HookBridgeState,
  type InstallHooksResult,
  RELAY_CLAUDE_HOOK_EVENTS,
  createHookBridgeState,
  generateClaudeHooksConfig,
  handleClaudeHookEvent,
} from '../native/hooks-bridge.js';
import { PromptQueue } from '../prompt-queue.js';
import { PtyProcess } from '../native/pty-process.js';
import {
  RemoteJsonlObserver,
  type RemoteTailExecutor,
  resolveRemoteClaudeTranscriptPath,
} from './remote-jsonl-observer.js';
import {
  type ExecFileFn,
  type ExecRemoteCommandOptions,
  type ReverseTunnelSpec,
  buildSshBaseArgs,
  execRemoteCommand,
  formatSshDestination,
  loginCommand,
  resolveControlPath,
  shellQuote,
  shellQuoteRemotePath,
  validateRemoteHost,
} from './ssh-control.js';

export interface RemoteNativeCliRunnerOptions {
  /** Local SSH client binary (default: 'ssh'). Can be overridden with a fake script in tests. */
  sshBinary?: string;
  /** Optional Python 3 binary for the local PtyProcess helper (default: 'python3'). */
  pythonBinary?: string;
  /** Local working directory for spawning the local ssh PTY process (default: os.tmpdir()). */
  localSpawnCwd?: string;
  /** Optional local directory for SSH ControlPath sockets (0700). */
  controlDir?: string;
  /** Optional SSH ControlPersist value (default: '10m'). */
  controlPersist?: string;
  /** Optional SSH ConnectTimeout in seconds (default: 10). */
  connectTimeoutSec?: number;
  /** Optional reverse tunnel (`-R`) so B-machine Claude Hooks can callback A-machine Relay. */
  reverseTunnel?: ReverseTunnelSpec;
  /** Override remote `~/.claude/projects` root directory. */
  remoteClaudeProjectsRoot?: string;
  /** Remote JSONL polling interval in ms (default: 1000). */
  jsonlPollIntervalMs?: number;
  /** Optional readiness timeout. Claude waits for its input prompt by default. */
  initialPromptDelayMs?: number;
  /** Optional auto-install of official Relay Claude hooks onto B-machine `.claude/settings.local.json`. */
  autoInstallHooks?: GenerateClaudeHooksOptions;
  /** Injectable remote command executor for RemoteJsonlObserver. */
  execRemoteFn?: RemoteTailExecutor;
  /** Injectable execFileFn for SSH control commands (hooks install / observer fallback). */
  execFileFn?: ExecFileFn;
  /** Extra local environment variables passed to the spawned `ssh` PTY process. */
  env?: NodeJS.ProcessEnv;
}

interface ManagedRemoteSession {
  sessionId: string;
  agentCli: AgentCli;
  claudeSessionId: string;
  host: RemoteHost;
  leaseGeneration: number;
  cwd: string;
  pty: PtyProcess;
  observer: RemoteJsonlObserver | null;
  callbacks: RunnerCallbacks;
  hookState: HookBridgeState;
  disposing: boolean;
  prompts: PromptQueue;
}

const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/;
const VALID_NON_DEFAULT_EFFORTS = new Set<EffortLevel>([
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
]);

function normalizeRemoteModel(model: string | null | undefined): string | null {
  if (typeof model !== 'string') return null;
  const trimmed = model.trim();
  if (!trimmed || trimmed === 'custom-default') return null;
  if (CONTROL_CHARS_RE.test(trimmed)) {
    throw new Error('Invalid model parameter');
  }
  return trimmed;
}

function resolveRemoteEffort(
  effort: EffortLevel | undefined,
): Exclude<EffortLevel, 'default'> | null {
  if (!effort || effort === 'default' || !VALID_NON_DEFAULT_EFFORTS.has(effort)) {
    return null;
  }
  return effort;
}

function resolveRemotePermissionArgs(
  agentCli: AgentCli,
  permissionMode: PermissionMode | undefined,
): string[] {
  if (permissionMode === undefined) return [];
  const normalized = normalizePermissionModeForAgent(agentCli, permissionMode);
  if (agentCli === 'claude') {
    switch (normalized) {
      case 'ask':
        return ['--permission-mode', shellQuote('manual')];
      case 'accept_edits':
        return ['--permission-mode', shellQuote('acceptEdits')];
      case 'auto':
        return ['--permission-mode', shellQuote('auto')];
      case 'full_access':
        return ['--dangerously-skip-permissions'];
    }
  }
  if (agentCli === 'codex') {
    switch (normalized) {
      case 'ask':
        return ['-a', shellQuote('on-request'), '-s', shellQuote('workspace-write')];
      case 'accept_edits':
        return ['-a', shellQuote('never'), '-s', shellQuote('workspace-write')];
      case 'auto':
        return ['--approve-for-me'];
      case 'full_access':
        return ['--dangerously-bypass-approvals-and-sandbox'];
    }
  }
  if (agentCli === 'agy') {
    switch (normalized) {
      case 'ask':
        return ['--sandbox'];
      case 'accept_edits':
        return ['--mode', shellQuote('accept-edits')];
      case 'auto':
        return ['--mode', shellQuote('auto')];
      case 'full_access':
        return ['--dangerously-skip-permissions'];
    }
  }
  return [];
}

/**
 * Build the remote shell command that enters `cwd` and `exec`s the unmodified native
 * `claude` / `codex` / `agy` / `custom` CLI with POSIX-quoted model, effort, fastMode,
 * and session flags (never --system-prompt or SDK OAuth).
 */
export function buildRemoteAgentCliCommand(
  host: RemoteHost,
  input: StartSessionInput,
  claudeSessionId: string,
): string {
  validateRemoteHost(host);

  const cwd = (input.cwd || host.default_cwd || '').trim();
  if (!cwd) {
    throw new Error('RemoteNativeCliRunner: cwd (or remoteHost.default_cwd) is required');
  }

  const agentCli: AgentCli = input.agentCli ?? host.default_agent ?? 'claude';
  const model = normalizeRemoteModel(input.model);
  const effort = resolveRemoteEffort(input.effort);

  if (agentCli === 'custom') {
    const customBin = (host.claude_bin || 'claude').trim() || 'claude';
    return `cd ${shellQuoteRemotePath(cwd)} && exec ${shellQuoteRemotePath(customBin)}`;
  }

  if (agentCli === 'codex') {
    const codexBin = (host.codex_bin || 'codex').trim() || 'codex';
    const args: string[] = [];
    if (input.forkFromClaudeSessionId) {
      if (CONTROL_CHARS_RE.test(input.forkFromClaudeSessionId)) {
        throw new Error('Invalid forkFromClaudeSessionId');
      }
      args.push('fork', shellQuote(input.forkFromClaudeSessionId));
    } else if (input.claudeSessionId) {
      if (CONTROL_CHARS_RE.test(input.claudeSessionId)) {
        throw new Error('Invalid claudeSessionId');
      }
      args.push('resume', shellQuote(input.claudeSessionId));
    }
    if (model) {
      args.push('--model', shellQuote(model));
    }
    if (effort) {
      const codexEffort = effort === 'max' ? 'xhigh' : effort;
      args.push('-c', shellQuote(`model_reasoning_effort=${codexEffort}`));
    }
    if (input.fastMode === true) {
      args.push('-c', shellQuote('service_tier="fast"'));
    }
    args.push(...resolveRemotePermissionArgs('codex', input.permissionMode));
    const argSuffix = args.length > 0 ? ` ${args.join(' ')}` : '';
    return `cd ${shellQuoteRemotePath(cwd)} && exec ${shellQuoteRemotePath(codexBin)}${argSuffix}`;
  }

  if (agentCli === 'agy') {
    const agyBin = (host.agy_bin || 'agy').trim() || 'agy';
    const args: string[] = [];
    if (input.claudeSessionId) {
      if (CONTROL_CHARS_RE.test(input.claudeSessionId)) {
        throw new Error('Invalid claudeSessionId');
      }
      args.push('--resume', shellQuote(input.claudeSessionId));
    }
    if (model) {
      args.push('--model', shellQuote(model));
    }
    if (effort) {
      args.push('--effort', shellQuote(effort));
    }
    args.push(...resolveRemotePermissionArgs('agy', input.permissionMode));
    const argSuffix = args.length > 0 ? ` ${args.join(' ')}` : '';
    return `cd ${shellQuoteRemotePath(cwd)} && exec ${shellQuoteRemotePath(agyBin)}${argSuffix}`;
  }

  // Default: 'claude'
  const claudeBin = (host.claude_bin || 'claude').trim() || 'claude';
  const claudeArgs: string[] = [];

  if (input.forkFromClaudeSessionId) {
    if (CONTROL_CHARS_RE.test(input.forkFromClaudeSessionId)) {
      throw new Error('Invalid forkFromClaudeSessionId');
    }
    claudeArgs.push('--resume', shellQuote(input.forkFromClaudeSessionId), '--fork-session');
  } else if (input.claudeSessionId) {
    if (CONTROL_CHARS_RE.test(input.claudeSessionId)) {
      throw new Error('Invalid claudeSessionId');
    }
    claudeArgs.push('--resume', shellQuote(input.claudeSessionId));
  } else {
    if (!claudeSessionId || CONTROL_CHARS_RE.test(claudeSessionId)) {
      throw new Error('Invalid claudeSessionId');
    }
    claudeArgs.push('--session-id', shellQuote(claudeSessionId));
  }

  if (model) {
    claudeArgs.push('--model', shellQuote(model));
  }
  if (effort) {
    claudeArgs.push('--effort', shellQuote(effort));
  }
  claudeArgs.push(...resolveRemotePermissionArgs('claude', input.permissionMode));

  return `cd ${shellQuoteRemotePath(cwd)} && exec ${shellQuoteRemotePath(claudeBin)} ${claudeArgs.join(' ')}`;
}

/**
 * Backward-compatible alias for `buildRemoteAgentCliCommand`.
 */
export function buildRemoteClaudeCliCommand(
  host: RemoteHost,
  input: StartSessionInput,
  claudeSessionId: string,
): string {
  return buildRemoteAgentCliCommand(host, input, claudeSessionId);
}

const REMOTE_INSTALL_HOOKS_PY = `
import base64, json, os, sys, uuid

payload = json.loads(base64.b64decode(sys.argv[1]).decode("utf-8"))
cwd = os.path.expanduser(payload["projectCwd"])
marker = payload["hookMarker"]
generated = payload["hooks"]
events = payload["events"]

claude_dir = os.path.join(cwd, ".claude")
os.makedirs(claude_dir, exist_ok=True)
file_path = os.path.join(claude_dir, "settings.local.json")

existing = {}
if os.path.exists(file_path):
    with open(file_path, "r", encoding="utf-8") as f:
        raw = f.read().strip()
    if raw:
        parsed = json.loads(raw)
        if not isinstance(parsed, dict):
            raise SystemExit(f"Invalid JSON object in {file_path}")
        existing = parsed

existing_hooks = existing.get("hooks")
if not isinstance(existing_hooks, dict):
    existing_hooks = {}
else:
    existing_hooks = dict(existing_hooks)

def strip_relay(groups):
    if not isinstance(groups, list):
        return []
    cleaned = []
    for group in groups:
        if not isinstance(group, dict) or not isinstance(group.get("hooks"), list):
            cleaned.append(group)
            continue
        rem = [
            entry for entry in group["hooks"]
            if not (isinstance(entry, dict) and isinstance(entry.get("command"), str) and marker in entry["command"])
        ]
        if rem:
            g = dict(group)
            g["hooks"] = rem
            cleaned.append(g)
    return cleaned

for ev in events:
    cleaned = strip_relay(existing_hooks.get(ev))
    existing_hooks[ev] = cleaned + generated.get(ev, [])

merged = dict(existing)
merged["hooks"] = existing_hooks

tmp_path = f"{file_path}.{uuid.uuid4().hex}.tmp"
try:
    with open(tmp_path, "w", encoding="utf-8") as f:
        f.write(json.dumps(merged, indent=2, ensure_ascii=False) + "\\n")
    os.replace(tmp_path, file_path)
finally:
    if os.path.exists(tmp_path):
        os.unlink(tmp_path)

print(file_path)
`.trim();

const REMOTE_INSTALL_HOOKS_JS = `
const fs = require('fs'), path = require('path'), os = require('os'), crypto = require('crypto');
const payload = JSON.parse(Buffer.from(process.argv[1], 'base64').toString('utf8'));
const cwd = payload.projectCwd === '~' ? os.homedir() : payload.projectCwd.startsWith('~/') ? path.join(os.homedir(), payload.projectCwd.slice(2)) : payload.projectCwd;
const claudeDir = path.join(cwd, '.claude');
fs.mkdirSync(claudeDir, { recursive: true });
const filePath = path.join(claudeDir, 'settings.local.json');
let existing = {};
if (fs.existsSync(filePath)) {
  const raw = fs.readFileSync(filePath, 'utf8').trim();
  if (raw) {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Invalid JSON object in ' + filePath);
    existing = parsed;
  }
}
const existingHooks = existing.hooks && typeof existing.hooks === 'object' && !Array.isArray(existing.hooks) ? { ...existing.hooks } : {};
for (const ev of payload.events) {
  const groups = Array.isArray(existingHooks[ev]) ? existingHooks[ev] : [];
  const cleaned = [];
  for (const g of groups) {
    if (!g || typeof g !== 'object' || !Array.isArray(g.hooks)) { cleaned.push(g); continue; }
    const rem = g.hooks.filter(e => !(e && typeof e === 'object' && typeof e.command === 'string' && e.command.includes(payload.hookMarker)));
    if (rem.length) cleaned.push({ ...g, hooks: rem });
  }
  existingHooks[ev] = [...cleaned, ...(payload.hooks[ev] || [])];
}
const tmp = filePath + '.' + crypto.randomUUID() + '.tmp';
try {
  fs.writeFileSync(tmp, JSON.stringify({ ...existing, hooks: existingHooks }, null, 2) + '\\n', 'utf8');
  fs.renameSync(tmp, filePath);
} finally {
  if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
}
console.log(filePath);
`.trim();

/**
 * Safely and idempotently install official Relay Claude Hooks into `<projectCwd>/.claude/settings.local.json`
 * on remote host B over SSH ControlMaster without modifying unrelated user settings or custom hooks.
 */
export async function installRemoteClaudeHooks(
  host: RemoteHost,
  projectCwd: string,
  options: GenerateClaudeHooksOptions,
  execOpts: ExecRemoteCommandOptions = {},
): Promise<InstallHooksResult> {
  validateRemoteHost(host);
  if (!projectCwd || CONTROL_CHARS_RE.test(projectCwd)) {
    throw new Error('installRemoteClaudeHooks: projectCwd must be non-empty without control characters');
  }
  if (!options.hookUrl || !options.hookToken) {
    throw new Error('installRemoteClaudeHooks: hookUrl and hookToken are required');
  }

  const generated = generateClaudeHooksConfig(options);
  const payload = {
    projectCwd,
    hookMarker: 'X-Relay-Hook-Token:',
    events: [...RELAY_CLAUDE_HOOK_EVENTS],
    hooks: generated.hooks,
  };
  const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64');

  const remoteCmd = [
    `if command -v python3 >/dev/null 2>&1; then`,
    `python3 -c ${shellQuote(REMOTE_INSTALL_HOOKS_PY)} ${shellQuote(payloadB64)};`,
    `elif command -v node >/dev/null 2>&1; then`,
    `node -e ${shellQuote(REMOTE_INSTALL_HOOKS_JS)} ${shellQuote(payloadB64)};`,
    `else`,
    `echo "Neither python3 nor node is available on remote host" >&2; exit 127;`,
    `fi`,
  ].join(' ');

  const res = await execRemoteCommand(host, remoteCmd, {
    ...execOpts,
    timeoutMs: execOpts.timeoutMs ?? 15_000,
  });

  if (res.exitCode !== 0) {
    throw new Error(
      `Failed to install remote Claude hooks on ${host.host}: ${(res.stderr || res.stdout || `exit ${res.exitCode}`).trim()}`,
    );
  }

  const lines = res.stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const filePath =
    lines[lines.length - 1] ?? `${projectCwd.replace(/\/+$/, '')}/.claude/settings.local.json`;

  return { filePath, updated: true };
}

/**
 * Wave 4 Engine A (Remote): Subscription-Safe Remote Native Claude CLI Runner over SSH.
 *
 * - Runs on A-machine Relay while launching unmodified native `claude` CLI on B-machine over `ssh -tt`.
 * - Reuses Lane 1B `PtyProcess` locally for interactive PTY streaming, resize, and SIGINT abort.
 * - Reuses SSH `ControlMaster` for read-only incremental remote JSONL observation (`RemoteJsonlObserver`).
 * - Tracks `lease_generation` per remote host and never auto-redispatches tasks on disconnect.
 * - Strictly forbids unattended / Cron execution (`supportsUnattended = false`).
 */
export class RemoteNativeCliRunner implements RunnerAdapter {
  readonly mode = 'native' as const;
  readonly supportsUnattended = false as const;

  private readonly options: RemoteNativeCliRunnerOptions;
  private readonly sessions = new Map<string, ManagedRemoteSession>();
  private readonly hostLeaseGenerations = new Map<string, number>();

  constructor(options: RemoteNativeCliRunnerOptions = {}) {
    this.options = options;
  }

  async start(
    input: StartSessionInput,
    cb: RunnerCallbacks,
  ): Promise<{ claudeSessionId: string }> {
    const host = input.remoteHost;
    if (!host) {
      throw new Error('RemoteNativeCliRunner.start requires input.remoteHost');
    }
    validateRemoteHost(host);

    // Red Line 3: lease_generation tracking — reject stale dispatch attempts.
    const knownGen = this.hostLeaseGenerations.get(host.id);
    if (knownGen !== undefined && host.lease_generation < knownGen) {
      throw new Error(
        `RemoteNativeCliRunner: stale lease_generation ${host.lease_generation} for host "${host.id}" (current: ${knownGen}); refusing to redispatch`,
      );
    }
    this.hostLeaseGenerations.set(host.id, host.lease_generation);

    if (this.sessions.has(input.sessionId)) {
      await this.dispose(input.sessionId);
    }

    const cwd = (input.cwd || host.default_cwd || '').trim();
    if (!cwd) {
      throw new Error('RemoteNativeCliRunner.start requires input.cwd or remoteHost.default_cwd');
    }

    const agentCli: AgentCli = input.agentCli ?? host.default_agent ?? 'claude';
    const claudeSessionId =
      agentCli === 'claude'
        ? (input.claudeSessionId ?? randomUUID())
        : (input.claudeSessionId ?? '');

    if (agentCli === 'claude' && this.options.autoInstallHooks) {
      await installRemoteClaudeHooks(host, cwd, this.options.autoInstallHooks, {
        sshBinary: this.options.sshBinary,
        controlDir: this.options.controlDir,
        connectTimeoutSec: this.options.connectTimeoutSec,
        controlPersist: this.options.controlPersist,
        execFileFn: this.options.execFileFn,
      });
    }

    const controlPath = resolveControlPath(host, this.options.controlDir);
    const sshBinary = this.options.sshBinary ?? 'ssh';
    const sshBaseArgs = buildSshBaseArgs(host, {
      controlPath,
      interactivePty: true,
      batchMode: false,
      connectTimeoutSec: this.options.connectTimeoutSec,
      controlPersist: this.options.controlPersist,
      reverseTunnel: this.options.reverseTunnel,
    });
    let remoteCliCommand = buildRemoteAgentCliCommand(
      host,
      { ...input, cwd, agentCli },
      claudeSessionId,
    );
    // Relay reserves a UUID before the PTY starts. A failed launch may never
    // create the transcript that Claude requires for --resume.
    if (agentCli === 'claude' && input.retryFailedStart && input.claudeSessionId && !input.forkFromClaudeSessionId) {
      const transcript = resolveRemoteClaudeTranscriptPath(cwd, claudeSessionId, this.options.remoteClaudeProjectsRoot);
      const fresh = buildRemoteAgentCliCommand(host, { ...input, cwd, agentCli, claudeSessionId: undefined }, claudeSessionId);
      remoteCliCommand = `if [ -f ${shellQuoteRemotePath(transcript)} ]; then ${remoteCliCommand}; else ${fresh}; fi`;
    }
    const sshArgs = [...sshBaseArgs, formatSshDestination(host), loginCommand(remoteCliCommand)];

    const pty = new PtyProcess({
      command: sshBinary,
      args: sshArgs,
      cwd: this.options.localSpawnCwd ?? os.tmpdir(),
      cols: input.cols ?? 120,
      rows: input.rows ?? 36,
      pythonBinary: this.options.pythonBinary,
      env: this.options.env,
    });

    const hookState = createHookBridgeState();
    const observer =
      agentCli === 'claude'
        ? new RemoteJsonlObserver(
            {
              sessionId: input.sessionId,
              host,
              cwd,
              claudeSessionId,
              remoteClaudeProjectsRoot: this.options.remoteClaudeProjectsRoot,
              pollIntervalMs: this.options.jsonlPollIntervalMs ?? 1000,
              sshBinary: this.options.sshBinary,
              controlPath,
              execRemoteFn: this.options.execRemoteFn,
              execFileFn: this.options.execFileFn,
            },
            {
              transcriptCursor: cb.transcriptCursor,
              onTranscriptOffset: cb.onTranscriptOffset,
              onTurnEnd: () => {
                if (!pty.exited && this.sessions.get(input.sessionId)?.pty === pty) cb.onStatus('idle');
              },
              onEvent: (event) => cb.onEvent(event),
              onUsage: (usage) => cb.onUsage(usage),
              onArtifact: (artifact) => cb.onArtifact?.(artifact),
              onSubagentCount: (count) => {
                const combined = Math.max(count, hookState.activeSubagents);
                cb.onSubagentCount?.(combined);
              },
            },
          )
        : null;

    const managed: ManagedRemoteSession = {
      sessionId: input.sessionId,
      agentCli,
      claudeSessionId,
      host,
      leaseGeneration: host.lease_generation,
      cwd,
      pty,
      observer,
      callbacks: cb,
      hookState,
      disposing: false,
      prompts: new PromptQueue(pty, agentCli, cb, {
        first: input.prompt, readyAfterMs: this.options.initialPromptDelayMs,
      }),
    };
    this.sessions.set(input.sessionId, managed);

    pty.onData((chunk) => {
      cb.onTerminalData?.(chunk);
      managed.prompts.feed(chunk);
    });

    pty.onExit((info) => {
      managed.prompts.close();

      // Drain any final remote JSONL lines before stopping the observer (Claude only)
      if (observer) {
        void observer.pollNow().finally(() => {
          observer.stop();
        });
      }

      const current = this.sessions.get(input.sessionId);
      if (current === managed) {
        this.sessions.delete(input.sessionId);
      }

      // Red Line 3: never auto-restart or auto-redispatch a remote session on disconnect.
      if (!managed.disposing) {
        if (info.exitCode === 0) {
          cb.onStatus('done', `remote ssh session exited cleanly (lease gen ${managed.leaseGeneration})`);
        } else if (info.exitCode === 255 || info.signal !== null) {
          const detail =
            info.signal !== null
              ? `remote ssh connection interrupted by signal ${info.signal} (lease gen ${managed.leaseGeneration}; no auto-redispatch)`
              : `remote ssh transport disconnected (exit 255, lease gen ${managed.leaseGeneration}; no auto-redispatch)`;
          const sysPayload: SystemEventPayload = {
            level: 'warn',
            message: detail,
            code: 'remote_ssh_disconnected',
            meta: {
              remoteHostId: managed.host.id,
              leaseGeneration: managed.leaseGeneration,
              exitCode: info.exitCode,
              signal: info.signal,
            },
          };
          cb.onEvent({
            kind: 'system',
            payload: sysPayload as unknown as Record<string, unknown>,
            createdAt: Date.now(),
          });
          cb.onStatus('interrupted', detail);
        } else {
          const detail = `remote ssh session exited with code ${info.exitCode ?? 'unknown'} (lease gen ${managed.leaseGeneration})`;
          cb.onStatus('error', detail);
        }
      }
    });

    observer?.start();
    cb.onStatus(input.prompt ? 'running' : 'idle');

    return { claudeSessionId };
  }

  async sendMessage(sessionId: string, text: string): Promise<void> {
    const managed = this.requireSession(sessionId);
    const currentGen = this.hostLeaseGenerations.get(managed.host.id);
    if (currentGen !== undefined && managed.leaseGeneration < currentGen) {
      throw new Error(
        `RemoteNativeCliRunner: session "${sessionId}" belongs to stale lease_generation ${managed.leaseGeneration} (current: ${currentGen})`,
      );
    }
    managed.prompts.send(text);
    managed.callbacks.onStatus('running');
  }

  async abort(sessionId: string): Promise<void> {
    const managed = this.sessions.get(sessionId);
    if (!managed) return;
    managed.prompts.clear();
    // Signal the remote CLI through the PTY. Killing the local ssh client
    // would turn an ordinary stop into an exit-255 transport failure.
    managed.pty.write(managed.agentCli === 'claude' ? '\x1b' : '\x03');
    const agentLabel = managed.agentCli === 'claude' ? 'Claude' : managed.agentCli;
    const sysPayload: SystemEventPayload = {
      level: 'info',
      message: `已请求停止远端 ${agentLabel} 当前回合`,
      code: 'remote_native_abort',
      meta: {
        remoteHostId: managed.host.id,
        leaseGeneration: managed.leaseGeneration,
      },
    };
    managed.callbacks.onEvent({
      kind: 'system',
      payload: sysPayload as unknown as Record<string, unknown>,
      createdAt: Date.now(),
    });
  }

  async dispose(sessionId: string): Promise<void> {
    const managed = this.sessions.get(sessionId);
    if (!managed) return;
    managed.disposing = true;
    this.sessions.delete(sessionId);

    managed.prompts.close();
    managed.observer?.stop();
    await managed.pty.kill();
  }

  async writeTerminal(sessionId: string, data: string): Promise<void> {
    const managed = this.requireSession(sessionId);
    managed.pty.write(data);
  }

  async resizeTerminal(sessionId: string, cols: number, rows: number): Promise<void> {
    const managed = this.requireSession(sessionId);
    managed.pty.resize(cols, rows);
  }

  handleHookEvent(sessionId: string, payload: ClaudeHookPayload): void {
    const managed = this.findSessionForHook(sessionId, payload);
    if (!managed) return;

    if (typeof payload.transcript_path === 'string' && payload.transcript_path) {
      managed.observer?.retargetTranscriptPath(payload.transcript_path);
    } else if (
      typeof payload.session_id === 'string' &&
      payload.session_id &&
      payload.session_id !== managed.claudeSessionId
    ) {
      managed.claudeSessionId = payload.session_id;
      managed.observer?.retargetTranscriptPath(
        resolveRemoteClaudeTranscriptPath(
          managed.cwd,
          payload.session_id,
          this.options.remoteClaudeProjectsRoot,
        ),
      );
    }

    handleClaudeHookEvent(
      managed.sessionId,
      payload,
      managed.callbacks,
      managed.hookState,
    );

    void managed.observer?.pollNow();
  }

  /**
   * Advance the tracked `lease_generation` for a remote host (e.g. after disconnect/recovery).
   * Any active sessions from an older lease generation are interrupted and torn down locally
   * without auto-redispatching remote work.
   */
  async advanceHostLeaseGeneration(hostId: string, nextGeneration: number): Promise<string[]> {
    const prev = this.hostLeaseGenerations.get(hostId);
    if (prev !== undefined && nextGeneration < prev) {
      return [];
    }
    this.hostLeaseGenerations.set(hostId, nextGeneration);

    const interruptedIds: string[] = [];
    for (const [sessionId, managed] of this.sessions.entries()) {
      if (managed.host.id === hostId && managed.leaseGeneration < nextGeneration) {
        interruptedIds.push(sessionId);
        managed.disposing = true;
        this.sessions.delete(sessionId);
        managed.prompts.close();
        managed.observer?.stop();
        await managed.pty.kill();

        const detail = `host "${hostId}" lease_generation advanced (${managed.leaseGeneration} -> ${nextGeneration}); session interrupted without auto-redispatch`;
        const sysPayload: SystemEventPayload = {
          level: 'warn',
          message: detail,
          code: 'remote_lease_superseded',
          meta: {
            remoteHostId: hostId,
            previousGeneration: managed.leaseGeneration,
            nextGeneration,
          },
        };
        managed.callbacks.onEvent({
          kind: 'system',
          payload: sysPayload as unknown as Record<string, unknown>,
          createdAt: Date.now(),
        });
        managed.callbacks.onStatus('interrupted', detail);
      }
    }
    return interruptedIds;
  }

  getHostLeaseGeneration(hostId: string): number | undefined {
    return this.hostLeaseGenerations.get(hostId);
  }

  getSessionLeaseGeneration(sessionId: string): number | undefined {
    return this.sessions.get(sessionId)?.leaseGeneration;
  }

  hasSession(sessionId: string): boolean {
    return this.sessions.has(sessionId);
  }

  async disposeAll(): Promise<void> {
    const ids = [...this.sessions.keys()];
    await Promise.all(ids.map((id) => this.dispose(id)));
  }

  private requireSession(sessionId: string): ManagedRemoteSession {
    const managed = this.sessions.get(sessionId);
    if (!managed) {
      throw new Error(`RemoteNativeCliRunner: session "${sessionId}" is not active`);
    }
    return managed;
  }

  private findSessionForHook(
    sessionId: string,
    payload: ClaudeHookPayload,
  ): ManagedRemoteSession | undefined {
    const direct = this.sessions.get(sessionId);
    if (direct) return direct;
    if (typeof payload.session_id === 'string' && payload.session_id) {
      for (const candidate of this.sessions.values()) {
        if (candidate.claudeSessionId === payload.session_id) {
          return candidate;
        }
      }
    }
    return undefined;
  }
}

export function createRemoteNativeCliRunner(
  options?: RemoteNativeCliRunnerOptions,
): RemoteNativeCliRunner {
  return new RemoteNativeCliRunner(options);
}

export {
  buildSshBaseArgs,
  closeControlMaster,
  ensureControlDir,
  execRemoteCommand,
  formatSshDestination,
  probeRemoteHost,
  resolveControlPath,
  shellQuote,
  shellQuoteRemotePath,
  validateRemoteHost,
  type BuildSshBaseArgsOptions,
  type CloseControlMasterResult,
  type ExecFileFn,
  type ExecFileFnOptions,
  type ExecFileFnOutput,
  type ExecRemoteCommandOptions,
  type ExecRemoteCommandResult,
  type ReverseTunnelSpec,
} from './ssh-control.js';

export {
  RemoteJsonlObserver,
  buildRemoteTailCommand,
  resolveRemoteClaudeTranscriptPath,
  type RemoteJsonlObserverCallbacks,
  type RemoteJsonlObserverOptions,
  type RemoteTailCommandContext,
  type RemoteTailExecutor,
} from './remote-jsonl-observer.js';
