import { randomUUID } from 'node:crypto';
import os from 'node:os';
import { withOutputNote } from '@relay/shared';
import {
  normalizePermissionModeForAgent,
  type AgentCli,
  type ClaudeHookPayload,
  type EffortLevel,
  type PermissionMode,
  type RunnerAdapter,
  type RunnerCallbacks,
  type StartSessionInput,
  type SystemEventPayload,
} from '@relay/shared';
import {
  type HookBridgeState,
  createHookBridgeState,
  handleClaudeHookEvent,
} from './hooks-bridge.js';
import {
  JsonlSessionObserver,
  resolveClaudeTranscriptPath,
} from './jsonl-observer.js';
import { claudeSettingsArg } from '../claude-settings.js';
import { agyRecords } from '../agy-transcript.js';
import { CodexSessionObserver, codexStatusCallbacks, localCodexRead } from '../codex-transcript.js';
import type { HookRoute } from '../hook-route.js';
import { shellQuote } from '../remote/ssh-control.js';
import { installStatusLine, STATUS_LINE_INSTALL } from '../status-line.js';
import {
  CliLink, claudeResumeCommand, cliRootScript, endScript, posixCommand, reportCodexEnd, reportEnd, shellExec, stopCodexTurn, type LinkEnd, type ShellExec, type TmuxOptions,
} from '../tmux.js';
import { PtyProcess } from './pty-process.js';

export interface NativeAgentBinaries {
  /** Path or binary name for unmodified native Claude CLI (default: 'claude'). */
  claudeBinary?: string;
  /** Path or binary name for unmodified native Codex CLI (default: 'codex'). */
  codexBinary?: string;
  /** Path or binary name for unmodified native Antigravity CLI (default: 'agy'). */
  agyBinary?: string;
  /** Optional binary name for custom CLI mode (falls back to claudeBinary or 'claude'). */
  customBinary?: string;
}

export interface NativeAgentInvocation {
  agentCli: AgentCli;
  command: string;
  args: string[];
}

export interface NativeCliObserverRunnerOptions extends NativeAgentBinaries {
  /** Optional Python 3 binary name for the zero-C++ PTY helper (default: 'python3'). */
  pythonBinary?: string;
  /** Override `~/.claude/projects` root directory (useful for tests). */
  claudeProjectsRoot?: string;
  /** JSONL observer polling fallback interval in ms (default: 400). */
  jsonlPollIntervalMs?: number;
  /** Optional readiness timeout. Claude waits for its input line by default. */
  initialPromptDelayMs?: number;
  /** Run CLIs in tmux, so that they survive Relay. Without it they end with Relay. */
  tmux?: TmuxOptions;
  /** Reports Claude's hook events to Relay. */
  hooks?: HookRoute;
  /** Give Claude a status line command that keeps the plan's limits for Relay, then runs the user's. */
  statusLine?: boolean;
  /** Extra environment variables passed to spawned CLI (never alters OAuth or systemPrompt). */
  env?: NodeJS.ProcessEnv;
  /** Override Codex's home folder, where its session records are (default: $CODEX_HOME or ~/.codex). */
  codexHome?: string;
  /** Override Antigravity's folder, where its conversations are (default: ~/.gemini/antigravity-cli). */
  agyHome?: string;
}

interface ManagedNativeSession {
  relayOut?: string;
  sessionId: string;
  agentCli: AgentCli;
  claudeSessionId: string;
  cwd: string;
  link: CliLink;
  observer: JsonlSessionObserver | null;
  /** Codex's or Antigravity's own record of the conversation. */
  codex: CodexSessionObserver | null;
  /** What Relay typed into this CLI. */
  sent: string[];
  callbacks: RunnerCallbacks;
  hookState: HookBridgeState;
}

const VALID_NON_DEFAULT_EFFORTS = new Set<EffortLevel>([
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
]);

function normalizeModelArg(model: string | null | undefined): string | null {
  if (typeof model !== 'string') return null;
  const trimmed = model.trim();
  if (!trimmed || trimmed === 'custom-default') return null;
  return trimmed;
}

function resolveNonDefaultEffort(effort: EffortLevel | undefined): Exclude<EffortLevel, 'default'> | null {
  if (!effort || effort === 'default' || !VALID_NON_DEFAULT_EFFORTS.has(effort)) {
    return null;
  }
  return effort;
}

function resolveNativePermissionArgs(
  agentCli: AgentCli,
  permissionMode: PermissionMode | undefined,
): string[] {
  if (permissionMode === undefined) return [];
  const normalized = normalizePermissionModeForAgent(agentCli, permissionMode);
  if (agentCli === 'claude') {
    switch (normalized) {
      case 'ask':
        return ['--permission-mode', 'manual'];
      case 'accept_edits':
        return ['--permission-mode', 'acceptEdits'];
      case 'auto':
        return ['--permission-mode', 'auto'];
      case 'full_access':
        return ['--dangerously-skip-permissions'];
    }
  }
  if (agentCli === 'codex') {
    switch (normalized) {
      case 'ask':
        return ['-a', 'on-request', '-s', 'workspace-write'];
      case 'accept_edits':
        return ['-a', 'never', '-s', 'workspace-write'];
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
        return ['--mode', 'accept-edits'];
      case 'auto':
        return ['--mode', 'auto'];
      case 'full_access':
        return ['--dangerously-skip-permissions'];
    }
  }
  return [];
}

/**
 * Pure helper that resolves the native CLI binary and compliance-safe argv array
 * for `claude`, `codex`, `agy`, and `custom` agents.
 *
 * Compliance invariants:
 * - Never passes `--system-prompt` or `--append-system-prompt` with dynamic state.
 * - Preserves unmodified native CLI flags verified against real local binaries.
 */
export function buildNativeAgentInvocation(
  input: StartSessionInput,
  claudeSessionId: string,
  binaries: NativeAgentBinaries = {},
): NativeAgentInvocation {
  const agentCli: AgentCli = input.agentCli ?? 'claude';
  const model = normalizeModelArg(input.model);
  const effort = resolveNonDefaultEffort(input.effort);

  if (agentCli === 'custom') {
    const command =
      binaries.customBinary?.trim() || binaries.claudeBinary?.trim() || 'claude';
    return {
      agentCli,
      command,
      args: [],
    };
  }

  if (agentCli === 'codex') {
    const command = binaries.codexBinary?.trim() || 'codex';
    const args: string[] = [];
    if (input.forkFromClaudeSessionId) {
      args.push('fork', input.forkFromClaudeSessionId);
    } else if (input.claudeSessionId) {
      args.push('resume', input.claudeSessionId);
    }
    if (model) {
      args.push('--model', model);
    }
    if (effort) {
      // Not every model takes max; unless this one is known to, stay below it.
      const codexEffort = effort === 'max' && !input.effortChecked ? 'xhigh' : effort;
      args.push('-c', `model_reasoning_effort=${codexEffort}`);
    }
    if (input.fastMode === true) {
      args.push('-c', 'service_tier="fast"');
    }
    if (input.relayOut) args.push('--add-dir', input.relayOut);
    args.push(...resolveNativePermissionArgs('codex', input.permissionMode));
    return {
      agentCli,
      command,
      args,
    };
  }

  if (agentCli === 'agy') {
    const command = binaries.agyBinary?.trim() || 'agy';
    const args: string[] = [];
    if (input.claudeSessionId) {
      args.push('--resume', input.claudeSessionId);
    }
    if (model) {
      args.push('--model', model);
    }
    if (effort) {
      args.push('--effort', effort);
    }
    args.push(...resolveNativePermissionArgs('agy', input.permissionMode));
    return {
      agentCli,
      command,
      args,
    };
  }

  // Default: 'claude'
  const command = binaries.claudeBinary?.trim() || 'claude';
  const args: string[] = [];
  if (input.forkFromClaudeSessionId) {
    args.push('--resume', input.forkFromClaudeSessionId, '--fork-session');
  } else if (input.claudeSessionId) {
    args.push('--resume', input.claudeSessionId);
  } else {
    args.push('--session-id', claudeSessionId);
  }
  if (model) {
    args.push('--model', model);
  }
  if (effort) {
    args.push('--effort', effort);
  }
  args.push(...resolveNativePermissionArgs('claude', input.permissionMode));
  return {
    agentCli: 'claude',
    command,
    args,
  };
}

/**
 * Engine A: Subscription-Safe Native Multi-Agent CLI Observer Runner.
 *
 * - Spawns unmodified native `claude` / `codex` / `agy` / `custom` CLI inside a pure-Python 3 PTY helper.
 * - For `claude`, observes `~/.claude/projects/<encoded-cwd>/<claudeSessionId>.jsonl` read-only at 0 Tokens
 *   and receives official Claude Code Hook events for precise status & NeedsYou notifications.
 * - For `codex` and `agy`, follows the CLI's own record of the conversation, also read-only.
 * - For `codex` / `agy` / `custom`, provides full interactive PTY terminal streaming and lifecycle management.
 * - Explicitly forbids unattended / Cron execution (`supportsUnattended = false`).
 */
export class NativeCliObserverRunner implements RunnerAdapter {
  readonly mode = 'native' as const;
  readonly supportsUnattended = false as const;
  readonly needsCli = true;
  fit?: RunnerAdapter['fit'];
  readonly persistent: boolean;

  private readonly options: NativeCliObserverRunnerOptions;
  private readonly sessions = new Map<string, ManagedNativeSession>();
  private readonly exec: ShellExec;

  constructor(options: NativeCliObserverRunnerOptions = {}) {
    this.options = options;
    this.persistent = Boolean(options.tmux);
    this.exec = shellExec(null, {}, options.env);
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
    const statusLine = managed.agentCli === 'claude' && this.options.statusLine;
    if (statusLine && !this.options.tmux) await installStatusLine(this.options.env);
    managed.link.start({
      cwd: input.cwd, command: this.shellCommand(input, managed), prepare: statusLine ? STATUS_LINE_INSTALL : undefined,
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

  private invocation(input: StartSessionInput, claudeSessionId: string, cb: RunnerCallbacks): NativeAgentInvocation {
    const invocation = buildNativeAgentInvocation(input, claudeSessionId, {
      claudeBinary: this.options.claudeBinary,
      codexBinary: this.options.codexBinary,
      agyBinary: this.options.agyBinary,
      customBinary: this.options.customBinary,
    });
    const settings = invocation.agentCli === 'claude' ? claudeSettingsArg({ ...this.options, relayOut: input.relayOut, fastMode: input.fastMode, promptSuggestions: cb.promptSuggestions }) : null;
    if (settings) invocation.args.push('--settings', settings);
    return invocation;
  }

  private shellCommand(input: StartSessionInput, managed: ManagedNativeSession): string {
    const line = (next: StartSessionInput) => {
      const { command, args } = this.invocation(next, managed.claudeSessionId, managed.callbacks);
      return `cd ${shellQuote(input.cwd)} && ${input.relayOut ? `export RELAY_OUT=${shellQuote(input.relayOut)} && ` : ''}exec ${[command, ...args].map(shellQuote).join(' ')}`;
    };
    return managed.agentCli === 'claude' && input.claudeSessionId && !input.forkFromClaudeSessionId
      ? claudeResumeCommand(input.claudeSessionId, line(input), line({ ...input, claudeSessionId: undefined }), this.options.claudeProjectsRoot)
      : line(input);
  }

  /** `again`: back to a CLI from before, whose record may already say a lot. */
  private manage(input: StartSessionInput, cb: RunnerCallbacks, again = false): ManagedNativeSession {
    const agentCli: AgentCli = input.agentCli ?? 'claude';
    const claudeSessionId =
      agentCli === 'claude'
        ? (input.claudeSessionId ?? randomUUID())
        : (input.claudeSessionId ?? '');

    const hookState = createHookBridgeState();
    const observer =
      agentCli === 'claude'
        ? new JsonlSessionObserver(
            {
              sessionId: input.sessionId,
              cwd: input.cwd,
              claudeSessionId,
              claudeProjectsRoot: this.options.claudeProjectsRoot,
              pollIntervalMs: this.options.jsonlPollIntervalMs,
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
    const codex = agentCli === 'codex' || agentCli === 'agy'
      ? new CodexSessionObserver({
        ...(agentCli === 'agy' ? { kind: agyRecords(this.options.agyHome) } : {}),
        sessionId: input.sessionId,
        cwd: input.cwd,
        hostKey: 'local',
        io: { locate: async (script) => (await this.exec(script)).stdout, read: localCodexRead() },
        root: () => {
          if (this.options.tmux) return { script: cliRootScript(this.options.tmux, input.sessionId) };
          const pid = managed.link.ptyPid;
          return pid ? { pid } : null;
        },
        knownId,
        sent: () => managed.sent,
        catchUp: again || Boolean(knownId),
        newCli: !again && agentCli === 'codex',
        pollIntervalMs: this.options.jsonlPollIntervalMs,
        codexHome: this.options.codexHome,
      }, codexStatusCallbacks(cb, () => !managed.link.closed && this.sessions.get(input.sessionId) === managed, again, agentCli === 'agy' ? 'Antigravity' : 'Codex'))
      : null;

    const managed: ManagedNativeSession = {
      relayOut: input.relayOut,
      sessionId: input.sessionId,
      agentCli,
      claudeSessionId,
      cwd: input.cwd,
      observer,
      codex,
      sent: [...(input.earlierMessages ?? []), ...(input.prompt ? [input.prompt] : [])],
      callbacks: cb,
      hookState,
      link: new CliLink({
        sessionId: input.sessionId,
        agentCli,
        tmux: this.options.tmux,
        exec: this.exec,
        open: (script, size) => {
          const direct = this.invocation(input, claudeSessionId, cb);
          return new PtyProcess({
            command: script === null ? direct.command : '/bin/sh',
            args: script === null ? direct.args : ['-c', posixCommand(script)],
            cwd: script === null ? input.cwd : os.homedir(),
            ...size,
            pythonBinary: this.options.pythonBinary,
            env: { ...this.options.env, ...(input.relayOut ? { RELAY_OUT: input.relayOut } : {}), ...(script === null ? {} : { TERM: 'xterm-256color' }) },
          });
        },
        callbacks: cb,
        cols: input.cols,
        rows: input.rows,
        readyAfterMs: this.options.initialPromptDelayMs,
        // A signal would end Codex itself, not only its turn.
        interruptDirect: (pty) => (agentCli === 'codex' ? stopCodexTurn(pty, managed.codex?.turnActive ?? null) : pty.sendInterrupt()),
        onConnected: () => { if (agentCli === 'claude') void this.options.hooks?.prepare(null); },
        onEnd: (end) => this.onEnd(managed, end),
      }),
    };
    this.sessions.set(input.sessionId, managed);
    return managed;
  }

  private onEnd(managed: ManagedNativeSession, end: LinkEnd): void {
    const { observer, codex } = managed;
    // Perform one final JSONL drain before stopping the observer (Claude only)
    if (observer) void observer.pollNow().finally(() => observer.stop());
    if (codex) void codex.pollNow().finally(() => codex.stop());
    if (this.sessions.get(managed.sessionId) === managed) this.sessions.delete(managed.sessionId);
    const resumable = Boolean(managed.codex?.transcriptPath || managed.claudeSessionId);
    if (managed.agentCli === 'codex' && (end.kind === 'terminal' || end.exitCode !== null)) {
      return reportCodexEnd(managed.callbacks, end, resumable);
    }
    if (end.kind === 'session') return reportEnd(managed.callbacks, managed.agentCli, end.exitCode);
    const detail =
      end.signal !== null
        ? `pty exited by signal ${end.signal}`
        : `pty exited with code ${end.exitCode ?? 'unknown'}`;
    managed.callbacks.onStatus(end.exitCode === 0 ? 'done' : 'error', detail);
  }

  async sendMessage(sessionId: string, text: string): Promise<void> {
    const managed = this.requireSession(sessionId);
    managed.link.send(managed.relayOut && (managed.agentCli === 'claude' || managed.agentCli === 'codex') ? withOutputNote(text) : text);
    managed.sent.push(text);
    managed.callbacks.onStatus('running');
  }

  async abort(sessionId: string): Promise<void> {
    const managed = this.sessions.get(sessionId);
    if (!managed) return;
    const codexTurn = managed.agentCli === 'codex' && managed.link.isDirect ? managed.codex?.turnActive ?? null : undefined;
    await managed.link.interrupt();
    if (codexTurn !== undefined) {
      managed.callbacks.onEvent({
        kind: 'system', createdAt: Date.now(),
        payload: codexTurn === false
          ? { level: 'info', code: 'native_abort', message: 'Codex 现在没有在回答，没有发送中断。' }
          : { level: 'info', code: 'native_abort', message: '已请 Codex 停下当前这一轮。' },
      });
      return;
    }
    const agentLabel = managed.agentCli === 'claude' ? 'Claude' : managed.agentCli;
    const sysPayload: SystemEventPayload = {
      level: 'info',
      message: `已向原生 ${agentLabel} 进程发送中断信号 (SIGINT)`,
      code: 'native_abort',
    };
    managed.callbacks.onEvent({
      kind: 'system',
      payload: sysPayload as unknown as Record<string, unknown>,
      createdAt: Date.now(),
    });
  }

  async dispose(sessionId: string): Promise<void> {
    const managed = this.release(sessionId);
    if (managed) await managed.link.end();
  }

  async detach(sessionId: string): Promise<void> {
    await this.release(sessionId)?.link.detach();
  }

  async end(sessionId: string): Promise<void> {
    if (this.sessions.has(sessionId)) return this.dispose(sessionId);
    if (this.options.tmux) await this.exec(endScript(this.options.tmux, sessionId));
  }

  private release(sessionId: string): ManagedNativeSession | undefined {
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

    // If Claude reports a concrete transcript_path (for example after --fork-session
    // generates a brand-new UUID), point the observer at it before draining.
    if (typeof payload.transcript_path === 'string' && payload.transcript_path) {
      managed.observer?.retargetTranscriptPath(payload.transcript_path);
    } else if (
      typeof payload.session_id === 'string' &&
      payload.session_id &&
      payload.session_id !== managed.claudeSessionId
    ) {
      managed.claudeSessionId = payload.session_id;
      managed.observer?.retargetTranscriptPath(
        resolveClaudeTranscriptPath(
          managed.cwd,
          payload.session_id,
          this.options.claudeProjectsRoot,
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

  /** Relay is closing: CLIs in tmux go on, the others end. */
  async disposeAll(): Promise<void> {
    const ids = [...this.sessions.keys()];
    await Promise.all(ids.map((id) => (this.persistent ? this.detach(id) : this.dispose(id))));
  }

  hasSession(sessionId: string): boolean {
    return this.sessions.has(sessionId);
  }

  private requireSession(sessionId: string): ManagedNativeSession {
    const managed = this.sessions.get(sessionId);
    if (!managed) {
      throw new Error(`NativeCliObserverRunner: session "${sessionId}" is not active`);
    }
    return managed;
  }

  private findSessionForHook(
    sessionId: string,
    payload: ClaudeHookPayload,
  ): ManagedNativeSession | undefined {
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

export function createNativeCliObserverRunner(
  options?: NativeCliObserverRunnerOptions,
): NativeCliObserverRunner {
  return new NativeCliObserverRunner(options);
}

export {
  PtyProcess,
  resolvePtyHelperInvocation,
  type PtyExitInfo,
  type PtyHelperInvocation,
  type PtySignal,
  type PtySpawnOptions,
} from './pty-process.js';

export {
  JsonlSessionObserver,
  resolveClaudeTranscriptPath,
  type JsonlObserverCallbacks,
  type JsonlObserverOptions,
} from './jsonl-observer.js';

export {
  RELAY_CLAUDE_HOOK_EVENTS,
  createHookBridgeState,
  handleClaudeHookEvent,
  isRelayHookCommand,
  withoutRelayHooks,
  removeProjectClaudeHooks,
  type HookBridgeState,
  type RelayClaudeHookEventName,
  type RemoveHooksResult,
} from './hooks-bridge.js';
