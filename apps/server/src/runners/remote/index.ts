import { randomUUID } from 'node:crypto';
import os from 'node:os';
import { withOutputNote } from '@relay/shared';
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
  type HookBridgeState,
  type RemoveHooksResult,
  createHookBridgeState,
  handleClaudeHookEvent,
  withoutRelayHooks,
} from '../native/hooks-bridge.js';
import { claudeSettingsArg } from '../claude-settings.js';
import { agyRecords } from '../agy-transcript.js';
import { CodexSessionObserver, codexStatusCallbacks, codexTailCommand } from '../codex-transcript.js';
import type { HookRoute } from '../hook-route.js';
import {
  CliLink, claudeResumeCommand, cliRootScript, endScript, reportCodexEnd, stopCodexTurn, posixCommand, reportEnd, shellExec, type LinkEnd, type TmuxOptions,
} from '../tmux.js';
import { PtyProcess } from '../native/pty-process.js';
import { STATUS_LINE_INSTALL } from '../status-line.js';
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
  /** Run CLIs in tmux on the executor, so that a dropped connection does not end them. */
  tmux?: TmuxOptions;
  /** Reports Claude's hook events to Relay. */
  hooks?: HookRoute;
  /** Give Claude a status line command that keeps the plan's limits for Relay, then runs the user's. */
  statusLine?: boolean;
  /** Injectable remote command executor for RemoteJsonlObserver. */
  execRemoteFn?: RemoteTailExecutor;
  /** Injectable execFileFn for SSH control commands (hooks install / observer fallback). */
  execFileFn?: ExecFileFn;
  /** Extra local environment variables passed to the spawned `ssh` PTY process. */
  env?: NodeJS.ProcessEnv;
}

interface ManagedRemoteSession {
  relayOut?: string;
  sessionId: string;
  agentCli: AgentCli;
  claudeSessionId: string;
  host: RemoteHost;
  leaseGeneration: number;
  cwd: string;
  link: CliLink;
  observer: RemoteJsonlObserver | null;
  /** Codex's or Antigravity's own record of the conversation, on the executor. */
  codex: CodexSessionObserver | null;
  /** What Relay typed into this CLI. */
  sent: string[];
  callbacks: RunnerCallbacks;
  hookState: HookBridgeState;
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
      // Not every model takes max; unless this one is known to, stay below it.
      const codexEffort = effort === 'max' && !input.effortChecked ? 'xhigh' : effort;
      args.push('-c', shellQuote(`model_reasoning_effort=${codexEffort}`));
    }
    if (input.fastMode === true) {
      args.push('-c', shellQuote('service_tier="fast"'));
    }
    if (input.relayOut) args.push('--add-dir', shellQuote(input.relayOut));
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
  if (input.relayOut) claudeArgs.push('--add-dir', shellQuote(input.relayOut));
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

/** Removes the hooks Relay used to write into a project on the executor; the rest stays. */
export async function removeRemoteClaudeHooks(
  host: RemoteHost,
  projectCwd: string,
  execOpts: ExecRemoteCommandOptions = {},
): Promise<RemoveHooksResult> {
  const filePath = `${projectCwd.replace(/\/+$/, '') || projectCwd}/.claude/settings.local.json`;
  const exec = shellExec(host, execOpts);
  const read = await exec(`F=${shellQuoteRemotePath(filePath)}; [ -f "$F" ] || exit 44; cat "$F"`);
  if (read.exitCode === 44) return { filePath, removed: false };
  const next = read.exitCode === 0 ? withoutRelayHooks(read.stdout) : null;
  if (read.exitCode === 0 && next === null) return { filePath, removed: false };
  // Written through the existing file, so that its mode and any link stay.
  const wrote = next === null ? read : await exec(
    `F=${shellQuoteRemotePath(filePath)}; umask 077; cat > "$F.relay" && cat "$F.relay" > "$F" && rm -f "$F.relay"`, { stdin: next },
  );
  if (wrote.exitCode !== 0) throw new Error(`清理执行机 ${host.host} 上的 Claude 钩子失败：${wrote.stderr.trim()}`);
  return { filePath, removed: true };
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
  readonly needsCli = true;
  fit?: RunnerAdapter['fit'];
  readonly persistent: boolean;
  /** CLIs that could not be ended because the executor was out of reach. */
  private readonly toEnd = new Map<string, NodeJS.Timeout>();

  constructor(options: RemoteNativeCliRunnerOptions = {}) {
    this.options = options;
    this.persistent = Boolean(options.tmux);
  }

  async start(
    input: StartSessionInput,
    cb: RunnerCallbacks,
  ): Promise<{ claudeSessionId: string }> {
    if (this.fit) input = await this.fit(input);
    if (this.sessions.has(input.sessionId)) {
      await this.dispose(input.sessionId);
    }
    const managed = this.manage(input, cb);
    const pending = this.toEnd.get(input.sessionId);
    if (pending) clearTimeout(pending);
    const fresh = this.toEnd.delete(input.sessionId);
    managed.link.start({
      cwd: managed.cwd, command: this.cliCommand(input, managed), fresh,
      prepare: managed.agentCli === 'claude' && this.options.statusLine ? STATUS_LINE_INSTALL : undefined,
    }, input.relayOut && input.prompt && (managed.agentCli === 'claude' || managed.agentCli === 'codex') ? withOutputNote(input.prompt) : input.prompt);
    managed.observer?.start();
    managed.codex?.start();
    cb.onStatus(input.prompt ? 'running' : 'idle');
    return { claudeSessionId: managed.claudeSessionId };
  }

  async reattach(input: StartSessionInput, cb: RunnerCallbacks): Promise<'alive' | 'gone' | 'waiting'> {
    if (this.sessions.has(input.sessionId)) return 'alive';
    const managed = this.manage(input, cb, true);
    managed.observer?.start();
    managed.codex?.start();
    return managed.link.reattach();
  }

  private sshOptions(): ExecRemoteCommandOptions {
    return {
      sshBinary: this.options.sshBinary,
      controlDir: this.options.controlDir,
      connectTimeoutSec: this.options.connectTimeoutSec,
      controlPersist: this.options.controlPersist,
      execFileFn: this.options.execFileFn,
      env: this.options.env ? { ...process.env, ...this.options.env } : undefined,
    };
  }

  private cliCommand(input: StartSessionInput, managed: ManagedRemoteSession): string {
    const { host, cwd, agentCli, claudeSessionId } = managed;
    const json = agentCli === 'claude' ? claudeSettingsArg({ ...this.options, fastMode: input.fastMode, promptSuggestions: managed.callbacks.promptSuggestions }) : null;
    const settings = json ? ` --settings ${shellQuote(json)}` : '';
    const line = (resume: boolean) => buildRemoteAgentCliCommand(
      host, { ...input, cwd, agentCli, ...(resume ? {} : { claudeSessionId: undefined }) }, claudeSessionId,
    ) + settings;
    const env = input.relayOut ? `export RELAY_OUT=${shellQuote(input.relayOut)}; ` : '';
    if (agentCli !== 'claude' || !input.claudeSessionId || input.forkFromClaudeSessionId) return env + line(true);
    if (this.options.tmux) return env + claudeResumeCommand(claudeSessionId, line(true), line(false), this.options.remoteClaudeProjectsRoot);
    // Relay reserves a UUID before the PTY starts. A failed launch may never
    // create the transcript that Claude requires for --resume.
    if (!input.retryFailedStart) return env + line(true);
    const transcript = resolveRemoteClaudeTranscriptPath(cwd, claudeSessionId, this.options.remoteClaudeProjectsRoot);
    return `${env}if [ -f ${shellQuoteRemotePath(transcript)} ]; then ${line(true)}; else ${line(false)}; fi`;
  }

  /** Without tmux everything has to fit into the one command of this connection. */
  private plainCommand(input: StartSessionInput, managed: ManagedRemoteSession): string {
    const command = this.cliCommand(input, managed);
    return managed.agentCli === 'claude' && this.options.statusLine
      ? `/bin/sh -c ${shellQuote(STATUS_LINE_INSTALL)} </dev/null >/dev/null 2>&1; ${command}` : command;
  }

  /** `again`: back to a CLI from before, whose record may already say a lot. */
  private manage(input: StartSessionInput, cb: RunnerCallbacks, again = false): ManagedRemoteSession {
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

    const cwd = (input.cwd || host.default_cwd || '').trim();
    if (!cwd) {
      throw new Error('RemoteNativeCliRunner.start requires input.cwd or remoteHost.default_cwd');
    }

    const agentCli: AgentCli = input.agentCli ?? host.default_agent ?? 'claude';
    const claudeSessionId =
      agentCli === 'claude'
        ? (input.claudeSessionId ?? randomUUID())
        : (input.claudeSessionId ?? '');
    const controlPath = resolveControlPath(host, this.options.controlDir);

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
                if (!managed.link.closed && this.sessions.get(input.sessionId) === managed) cb.onStatus('idle');
              },
              onEvent: (event) => cb.onEvent(event),
              onUsage: (usage) => cb.onUsage(usage),
              onArtifact: (artifact) => cb.onArtifact?.(artifact),
              onTaskNotice: (notice) => cb.onTaskNotice?.(notice),
              onSubagentCount: (count) => {
                const combined = Math.max(count, hookState.activeSubagents);
                cb.onSubagentCount?.(combined);
              },
            },
          )
        : null;

    const knownId = input.forkFromClaudeSessionId ? undefined : input.claudeSessionId || undefined;
    const { tmux } = this.options;
    const exec = shellExec(host, this.sshOptions());
    const codex = agentCli === 'codex' || agentCli === 'agy'
      ? new CodexSessionObserver({
        ...(agentCli === 'agy' ? { kind: agyRecords() } : {}),
        sessionId: input.sessionId,
        cwd,
        hostKey: host.id,
        io: {
          locate: async (script) => (await exec(script)).stdout,
          read: async (file, offset) => {
            const res = await execRemoteCommand(host, codexTailCommand(file, offset), {
              ...this.sshOptions(), controlPath, timeoutMs: 8000, maxBuffer: 256 * 1024 * 1024,
            });
            return res.exitCode === 0 ? res.stdoutBuffer : null;
          },
        },
        // Without tmux the CLI's pid is only known when it is recorded by the launch script.
        root: () => (tmux ? { script: cliRootScript(tmux, input.sessionId) } : null),
        knownId,
        sent: () => managed.sent,
        catchUp: again || Boolean(knownId),
        pollIntervalMs: this.options.jsonlPollIntervalMs ?? 1000,
      }, codexStatusCallbacks(cb, () => !managed.link.closed && this.sessions.get(input.sessionId) === managed, again, agentCli === 'agy' ? 'Antigravity' : 'Codex'))
      : null;

    const managed: ManagedRemoteSession = {
      relayOut: input.relayOut,
      sessionId: input.sessionId,
      agentCli,
      claudeSessionId,
      host,
      leaseGeneration: host.lease_generation,
      cwd,
      observer,
      codex,
      sent: [...(input.earlierMessages ?? []), ...(input.prompt ? [input.prompt] : [])],
      callbacks: cb,
      hookState,
      link: new CliLink({
        sessionId: input.sessionId,
        agentCli,
        tmux: this.options.tmux,
        exec,
        open: (script, size) => new PtyProcess({
          command: this.options.sshBinary ?? 'ssh',
          args: [
            ...buildSshBaseArgs(host, {
              controlPath,
              interactivePty: true,
              batchMode: false,
              connectTimeoutSec: this.options.connectTimeoutSec,
              controlPersist: this.options.controlPersist,
              reverseTunnel: this.options.reverseTunnel,
            }),
            formatSshDestination(host),
            script === null ? loginCommand(this.plainCommand(input, managed)) : posixCommand(script),
          ],
          cwd: this.options.localSpawnCwd ?? os.tmpdir(),
          ...size,
          pythonBinary: this.options.pythonBinary,
          env: { ...this.options.env, ...(script === null ? {} : { TERM: 'xterm-256color' }) },
        }),
        callbacks: cb,
        cols: input.cols,
        rows: input.rows,
        readyAfterMs: this.options.initialPromptDelayMs,
        // Signal the remote CLI through the PTY. Killing the local ssh client
        // would turn an ordinary stop into an exit-255 transport failure.
        interruptDirect: (pty) => (agentCli === 'codex' ? stopCodexTurn(pty, managed.codex?.turnActive ?? null) : pty.write(agentCli === 'claude' ? '\x1b' : '\x03')),
        onConnected: () => { if (agentCli === 'claude') void this.options.hooks?.prepare(host); },
        onEnd: (end) => this.onEnd(managed, end),
      }),
    };
    this.sessions.set(input.sessionId, managed);
    return managed;
  }

  private onEnd(managed: ManagedRemoteSession, end: LinkEnd): void {
    const { observer, codex, callbacks: cb } = managed;
    // Drain any final remote JSONL lines before stopping the observer (Claude only)
    if (observer) void observer.pollNow().finally(() => observer.stop());
    if (codex) void codex.pollNow().finally(() => codex.stop());
    if (this.sessions.get(managed.sessionId) === managed) this.sessions.delete(managed.sessionId);
    // 255 is ssh itself: the connection, not Codex, ended; that is said below.
    if (managed.agentCli === 'codex' && (end.kind === 'session' ? end.exitCode !== null : end.exitCode !== 255 && end.signal === null)) {
      return reportCodexEnd(cb, end, Boolean(managed.codex?.transcriptPath || managed.claudeSessionId));
    }
    if (end.kind === 'session') return reportEnd(cb, managed.agentCli, end.exitCode);

    // Red Line 3: never auto-restart or auto-redispatch a remote session on disconnect.
    if (end.exitCode === 0) {
      cb.onStatus('done', `remote ssh session exited cleanly (lease gen ${managed.leaseGeneration})`);
    } else if (end.exitCode === 255 || end.signal !== null) {
      const detail =
        end.signal !== null
          ? `remote ssh connection interrupted by signal ${end.signal} (lease gen ${managed.leaseGeneration}; no auto-redispatch)`
          : `remote ssh transport disconnected (exit 255, lease gen ${managed.leaseGeneration}; no auto-redispatch)`;
      const sysPayload: SystemEventPayload = {
        level: 'warn',
        message: detail,
        code: 'remote_ssh_disconnected',
        meta: {
          remoteHostId: managed.host.id,
          leaseGeneration: managed.leaseGeneration,
          exitCode: end.exitCode,
          signal: end.signal,
        },
      };
      cb.onEvent({
        kind: 'system',
        payload: sysPayload as unknown as Record<string, unknown>,
        createdAt: Date.now(),
      });
      cb.onStatus('interrupted', detail);
    } else {
      const detail = `remote ssh session exited with code ${end.exitCode ?? 'unknown'} (lease gen ${managed.leaseGeneration})`;
      cb.onStatus('error', detail);
    }
  }

  async sendMessage(sessionId: string, text: string): Promise<void> {
    const managed = this.requireSession(sessionId);
    const currentGen = this.hostLeaseGenerations.get(managed.host.id);
    // In tmux there is exactly one CLI per chat, whatever happened to the connection since.
    if (!managed.link.persistent && currentGen !== undefined && managed.leaseGeneration < currentGen) {
      throw new Error(
        `RemoteNativeCliRunner: session "${sessionId}" belongs to stale lease_generation ${managed.leaseGeneration} (current: ${currentGen})`,
      );
    }
    managed.link.send(managed.relayOut && (managed.agentCli === 'claude' || managed.agentCli === 'codex') ? withOutputNote(text) : text);
    managed.sent.push(text);
    managed.callbacks.onStatus('running');
  }

  async abort(sessionId: string): Promise<void> {
    const managed = this.sessions.get(sessionId);
    if (!managed) return;
    const codexIdle = managed.agentCli === 'codex' && managed.link.isDirect && managed.codex?.turnActive === false;
    await managed.link.interrupt();
    const agentLabel = managed.agentCli === 'claude' ? 'Claude' : managed.agentCli;
    const sysPayload: SystemEventPayload = {
      level: 'info',
      message: codexIdle ? '远端 Codex 现在没有在回答，没有发送中断。' : `已请求停止远端 ${agentLabel} 当前回合`,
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
    const managed = this.release(sessionId);
    if (managed && !(await managed.link.end())) this.endLater(sessionId, managed.host);
  }

  async detach(sessionId: string): Promise<void> {
    await this.release(sessionId)?.link.detach();
  }

  async end(sessionId: string, host: RemoteHost | null): Promise<void> {
    if (this.sessions.has(sessionId)) return this.dispose(sessionId);
    if (!this.options.tmux || !host) return;
    const res = await shellExec(host, this.sshOptions())(endScript(this.options.tmux, sessionId));
    if (res.exitCode !== 0) this.endLater(sessionId, host);
  }

  /** `start` for the same chat takes over: it replaces the old CLI. */
  private endLater(sessionId: string, host: RemoteHost): void {
    const timer = setTimeout(() => {
      if (this.toEnd.get(sessionId) !== timer) return;
      this.toEnd.delete(sessionId);
      void this.end(sessionId, host);
    }, 30_000);
    timer.unref?.();
    this.toEnd.set(sessionId, timer);
  }

  private release(sessionId: string): ManagedRemoteSession | undefined {
    const managed = this.sessions.get(sessionId);
    this.sessions.delete(sessionId);
    managed?.observer?.stop();
    managed?.codex?.stop();
    return managed;
  }

  async writeTerminal(sessionId: string, data: string): Promise<void> {
    this.requireSession(sessionId).link.write(data);
  }

  async resizeTerminal(sessionId: string, cols: number, rows: number): Promise<void> {
    this.requireSession(sessionId).link.resize(cols, rows);
  }

  async answerPermission(sessionId: string, allow: boolean): Promise<boolean> {
    return this.requireSession(sessionId).link.answer(allow);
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
        await this.detach(sessionId);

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

  /** Relay is closing: CLIs in tmux go on, the others end. */
  async disposeAll(): Promise<void> {
    const ids = [...this.sessions.keys()];
    await Promise.all(ids.map((id) => (this.persistent ? this.detach(id) : this.dispose(id))));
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
  closeLocalSocket,
  ensureControlDir,
  execRemoteCommand,
  formatSshDestination,
  openLocalSocket,
  openReversePort,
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
