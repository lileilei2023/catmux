import { randomUUID } from 'node:crypto';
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
  type GenerateClaudeHooksOptions,
  type HookBridgeState,
  createHookBridgeState,
  handleClaudeHookEvent,
  installProjectClaudeHooks,
} from './hooks-bridge.js';
import {
  JsonlSessionObserver,
  resolveClaudeTranscriptPath,
} from './jsonl-observer.js';
import { PromptQueue } from '../prompt-queue.js';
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
  /** Optional auto-install of official Relay Claude hooks into project `.claude/settings.local.json`. */
  autoInstallHooks?: GenerateClaudeHooksOptions;
  /** Extra environment variables passed to spawned CLI (never alters OAuth or systemPrompt). */
  env?: NodeJS.ProcessEnv;
}

interface ManagedNativeSession {
  sessionId: string;
  agentCli: AgentCli;
  claudeSessionId: string;
  cwd: string;
  pty: PtyProcess;
  observer: JsonlSessionObserver | null;
  callbacks: RunnerCallbacks;
  hookState: HookBridgeState;
  disposing: boolean;
  prompts: PromptQueue;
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
      const codexEffort = effort === 'max' ? 'xhigh' : effort;
      args.push('-c', `model_reasoning_effort=${codexEffort}`);
    }
    if (input.fastMode === true) {
      args.push('-c', 'service_tier="fast"');
    }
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
 * - For `codex` / `agy` / `custom`, provides full interactive PTY terminal streaming and lifecycle management.
 * - Explicitly forbids unattended / Cron execution (`supportsUnattended = false`).
 */
export class NativeCliObserverRunner implements RunnerAdapter {
  readonly mode = 'native' as const;
  readonly supportsUnattended = false as const;

  private readonly options: NativeCliObserverRunnerOptions;
  private readonly sessions = new Map<string, ManagedNativeSession>();

  constructor(options: NativeCliObserverRunnerOptions = {}) {
    this.options = options;
  }

  async start(
    input: StartSessionInput,
    cb: RunnerCallbacks,
  ): Promise<{ claudeSessionId: string }> {
    if (this.sessions.has(input.sessionId)) {
      await this.dispose(input.sessionId);
    }

    const agentCli: AgentCli = input.agentCli ?? 'claude';
    const claudeSessionId =
      agentCli === 'claude'
        ? (input.claudeSessionId ?? randomUUID())
        : (input.claudeSessionId ?? '');

    if (agentCli === 'claude' && this.options.autoInstallHooks) {
      installProjectClaudeHooks(input.cwd, this.options.autoInstallHooks);
    }

    const invocation = buildNativeAgentInvocation(input, claudeSessionId, {
      claudeBinary: this.options.claudeBinary,
      codexBinary: this.options.codexBinary,
      agyBinary: this.options.agyBinary,
      customBinary: this.options.customBinary,
    });

    const pty = new PtyProcess({
      command: invocation.command,
      args: invocation.args,
      cwd: input.cwd,
      cols: input.cols ?? 120,
      rows: input.rows ?? 36,
      pythonBinary: this.options.pythonBinary,
      env: this.options.env,
    });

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

    const managed: ManagedNativeSession = {
      sessionId: input.sessionId,
      agentCli,
      claudeSessionId,
      cwd: input.cwd,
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
      // Perform one final JSONL drain before stopping the observer (Claude only)
      if (observer) {
        void observer.pollNow().finally(() => {
          observer.stop();
        });
      }

      const current = this.sessions.get(input.sessionId);
      if (current === managed) {
        this.sessions.delete(input.sessionId);
      }

      if (!managed.disposing) {
        const cleanExit = info.exitCode === 0;
        const detail =
          info.signal !== null
            ? `pty exited by signal ${info.signal}`
            : `pty exited with code ${info.exitCode ?? 'unknown'}`;
        cb.onStatus(cleanExit ? 'done' : 'error', detail);
      }
    });

    observer?.start();
    cb.onStatus(input.prompt ? 'running' : 'idle');

    return { claudeSessionId };
  }

  async sendMessage(sessionId: string, text: string): Promise<void> {
    const managed = this.requireSession(sessionId);
    managed.prompts.send(text);
    managed.callbacks.onStatus('running');
  }

  async abort(sessionId: string): Promise<void> {
    const managed = this.sessions.get(sessionId);
    if (!managed) return;
    managed.prompts.clear();
    managed.pty.sendInterrupt();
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

  /** Helper for shutdown cleanup (e.g. daemon exit). */
  async disposeAll(): Promise<void> {
    const ids = [...this.sessions.keys()];
    await Promise.all(ids.map((id) => this.dispose(id)));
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
  buildRelayHookCommand,
  createHookBridgeState,
  generateClaudeHooksConfig,
  handleClaudeHookEvent,
  installProjectClaudeHooks,
  isRelayHookCommand,
  uninstallProjectClaudeHooks,
  type ClaudeHookCommandEntry,
  type ClaudeHookMatcherGroup,
  type ClaudeHooksConfig,
  type GenerateClaudeHooksOptions,
  type HookBridgeState,
  type InstallHooksResult,
  type RelayClaudeHookEventName,
  type UninstallHooksResult,
} from './hooks-bridge.js';
