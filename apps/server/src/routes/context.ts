import { TerminalScreen } from './terminal-screen.js';
import { messageKey, stripFlowNote } from '@relay/shared';
import { ConversationFlow } from '../scheduler/flow.js';
import type {
  GateReport,
  NeedsYouResolution,
  NewArtifactNotice,
  NewNeedsYouRequest,
  NormalizedEvent,
  RemoteHost,
  RunnerAdapter,
  RunnerCallbacks,
  Session,
  SessionStatus,
  UsageDelta,
  UsageEventPayload,
} from '@relay/shared';
import type { RelayDatabase } from '../db/database.js';
import type { VerificationGateInput } from '../gate/index.js';
import type { CommandRunner, GhExecFn } from '../git/index.js';
import { RunnerComplianceError, type RunnerRegistry } from '../runners/registry.js';
import type { ExecRemoteCommandOptions } from '../runners/remote/index.js';
import type { CronScheduler } from '../scheduler/cron.js';
import type { TaskOrchestrator } from '../scheduler/queue.js';
import type { SseHub } from '../sse.js';

interface PendingNeedsYouEntry {
  sessionId: string;
  resolve: (resolution: NeedsYouResolution) => void;
}

export class RouteContext {
  public readonly db: RelayDatabase;
  public readonly sse: SseHub;
  public readonly registry: RunnerRegistry;
  public readonly hookToken: string;
  public readonly startedAt: number;
  public readonly port: number;
  public readonly remoteRunner?: RunnerAdapter;
  public readonly remoteSshOpts?: ExecRemoteCommandOptions;
  public readonly runGateFn?: (input: VerificationGateInput) => Promise<GateReport>;
  public readonly ghExec?: GhExecFn;
  public readonly gitRunner?: CommandRunner;

  public orchestrator!: TaskOrchestrator;
  public cronScheduler!: CronScheduler;

  private static readonly TERMINAL_BUFFER_MAX_BYTES = 64 * 1024;
  /** SSH startup or a queued message can delay the transcript's echo by minutes. */
  private static readonly USER_EVENT_DEDUP_WINDOW_MS = 10 * 60_000;

  public readonly flow: ConversationFlow = new ConversationFlow(this);
  public isClosed = false;
  /** User events whose transcript echo has been seen (or that came from it). */
  private readonly echoed = new Set<number>();
  private readonly startingSessions = new Map<string, Promise<void>>();

  private readonly activeSessions = new Set<string>();
  private readonly pendingNeedsYou = new Map<string, PendingNeedsYouEntry>();
  private readonly screens = new Map<string, TerminalScreen>();

  public terminalScreen(id: string) {
    let screen = this.screens.get(id);
    if (!screen) {
      screen = new TerminalScreen();
      this.screens.set(id, screen);
    }
    return screen;
  }

  private readonly terminalBuffer = new Map<string, string>();

  constructor(params: {
    db: RelayDatabase;
    sse: SseHub;
    registry: RunnerRegistry;
    hookToken: string;
    port: number;
    startedAt?: number;
    remoteRunner?: RunnerAdapter;
    remoteSshOpts?: ExecRemoteCommandOptions;
    runGateFn?: (input: VerificationGateInput) => Promise<GateReport>;
    ghExec?: GhExecFn;
    gitRunner?: CommandRunner;
  }) {
    this.db = params.db;
    this.sse = params.sse;
    this.registry = params.registry;
    this.hookToken = params.hookToken;
    this.port = params.port;
    this.startedAt = params.startedAt ?? Date.now();
    this.remoteRunner = params.remoteRunner;
    this.remoteSshOpts = params.remoteSshOpts;
    this.runGateFn = params.runGateFn;
    this.ghExec = params.ghExec;
    this.gitRunner = params.gitRunner;
  }

  public attachScheduler(orchestrator: TaskOrchestrator, cronScheduler: CronScheduler): void {
    this.orchestrator = orchestrator;
    this.cronScheduler = cronScheduler;
  }

  public resolveRunnerForSession(
    session: Pick<Session, 'runner_mode' | 'remote_host_id'>,
  ): { runner: RunnerAdapter; remoteHost: RemoteHost | null } {
    if (session.remote_host_id) {
      const remoteHost = this.db.getRemoteHost(session.remote_host_id);
      if (!remoteHost) {
        throw new RunnerComplianceError(
          `Remote host not found: ${session.remote_host_id}`,
          'REMOTE_HOST_NOT_FOUND',
          404,
        );
      }
      if (session.runner_mode !== 'native') {
        throw new RunnerComplianceError(
          '远程 SSH 执行器仅支持 native 交互模式，禁止绑定 api_sdk。',
          'REMOTE_REQUIRES_NATIVE',
          403,
        );
      }
      if (!this.remoteRunner) {
        throw new RunnerComplianceError(
          '远程 SSH 执行器当前未注册或不可用。',
          'RUNNER_UNAVAILABLE',
          503,
        );
      }
      return { runner: this.remoteRunner, remoteHost };
    }

    return {
      runner: this.registry.requireRunner(session.runner_mode),
      remoteHost: null,
    };
  }

  public getRunnerForSession(
    session: Pick<Session, 'runner_mode' | 'remote_host_id'>,
  ): RunnerAdapter | undefined {
    if (session.remote_host_id) {
      return this.remoteRunner;
    }
    return this.registry.get(session.runner_mode);
  }

  /** Where the chat's changes live: its task worktree while one exists. */
  public withWorkRoot(session: Session): Session {
    const worktree = session.task_id ? this.db.getTask(session.task_id)?.worktree_path : null;
    return worktree ? { ...session, cwd: worktree } : session;
  }

  /** Start or resume the CLI behind a session; concurrent callers share one start. */
  public async ensureStarted(
    session: Session,
    resolved = this.resolveRunnerForSession(session),
  ): Promise<void> {
    if (this.isSessionActive(session.id)) return;
    const pending = this.startingSessions.get(session.id);
    if (pending) return pending;
    const { runner, remoteHost } = resolved;
    const start = async () => {
      this.clearTerminalBuffer(session.id);
      const { claudeSessionId } = await runner.start(
        {
          sessionId: session.id,
          cwd: session.cwd,
          remoteHost,
          agentCli: session.agent_cli ?? remoteHost?.default_agent ?? 'claude',
          model: session.model ?? null,
          effort: session.effort ?? 'default',
          fastMode: session.fast_mode ?? false,
          permissionMode: session.permission_mode ?? undefined,
          claudeSessionId: session.claude_session_id ?? undefined,
          retryFailedStart: Boolean(remoteHost && session.last_active_at === null),
        },
        this.createRunnerCallbacks(session),
      );
      this.markSessionActive(session.id);
      if (claudeSessionId && claudeSessionId !== session.claude_session_id) {
        const updated = this.db.updateSession(session.id, { claude_session_id: claudeSessionId });
        if (updated) this.sse.broadcast({ type: 'session', data: updated });
      }
    };
    const work = start().finally(() => this.startingSessions.delete(session.id));
    this.startingSessions.set(session.id, work);
    return work;
  }

  /** Send a message Relay wrote into an existing chat, visibly marked as such. */
  public async deliver(session: Session, text: string, extra: Record<string, unknown> = {}): Promise<void> {
    const resolved = this.resolveRunnerForSession(session);
    await this.ensureStarted(session, resolved);
    const event = this.db.appendEvent({
      session_id: session.id, kind: 'user', payload: { text, relay: true, ...extra },
    });
    this.sse.broadcast({ type: 'event', data: event });
    await resolved.runner.sendMessage(session.id, text);
  }

  public isSessionActive(sessionId: string): boolean {
    return this.activeSessions.has(sessionId);
  }

  public markSessionActive(sessionId: string): void {
    this.activeSessions.add(sessionId);
  }

  public markSessionInactive(sessionId: string): void {
    this.activeSessions.delete(sessionId);
  }

  public getActiveSessionIds(): string[] {
    return Array.from(this.activeSessions);
  }

  public appendTerminalBuffer(sessionId: string, chunk: string): void {
    if (!chunk) return;
    const prev = this.terminalBuffer.get(sessionId) ?? '';
    const combined = prev + chunk;
    const maxBytes = RouteContext.TERMINAL_BUFFER_MAX_BYTES;
    if (Buffer.byteLength(combined, 'utf8') <= maxBytes) {
      this.terminalBuffer.set(sessionId, combined);
    } else {
      const buf = Buffer.from(combined, 'utf8');
      this.terminalBuffer.set(sessionId, buf.subarray(buf.length - maxBytes).toString('utf8'));
    }
  }

  public getTerminalBuffer(sessionId: string): string {
    return this.terminalBuffer.get(sessionId) ?? '';
  }

  public disposeTerminals(): void {
    for (const id of this.screens.keys()) this.clearTerminalBuffer(id);
  }

  public clearTerminalBuffer(sessionId: string): void {
    this.terminalBuffer.delete(sessionId);
    this.screens.get(sessionId)?.dispose();
    this.screens.delete(sessionId);
  }

  public hasPendingNeedsYouPromise(needsYouId: string): boolean {
    return this.pendingNeedsYou.has(needsYouId);
  }

  public resolvePendingNeedsYou(needsYouId: string, resolution: NeedsYouResolution): boolean {
    const entry = this.pendingNeedsYou.get(needsYouId);
    if (!entry) return false;
    this.pendingNeedsYou.delete(needsYouId);
    entry.resolve(resolution);
    return true;
  }

  public cancelPendingNeedsYouForSession(
    sessionId: string,
    note = 'Session aborted',
  ): void {
    for (const [id, entry] of Array.from(this.pendingNeedsYou.entries())) {
      if (entry.sessionId === sessionId) {
        this.pendingNeedsYou.delete(id);
        entry.resolve({ decision: 'deny', note });
      }
    }
  }

  public cancelAllPendingNeedsYou(): void {
    for (const [id, entry] of Array.from(this.pendingNeedsYou.entries())) {
      this.pendingNeedsYou.delete(id);
      entry.resolve({ decision: 'dismiss', note: 'Server closing' });
    }
  }

  public createRunnerCallbacks(session: Session): RunnerCallbacks {
    const sessionId = session.id;
    const projectId = session.project_id;

    return {
      transcriptCursor: session.claude_session_id ? this.db.transcriptCursor(sessionId) : undefined,
      onTranscriptOffset: offset => this.db.saveTranscriptOffset(sessionId, offset),
      onEvent: (event: NormalizedEvent) => {
        if (!this.db.getSession(sessionId)) return;
        // Native observers report usage both as a delta and as a display event.
        // onUsage below persists and broadcasts the canonical record.
        if (session.runner_mode === 'native' && event.kind === 'usage') return;
        if (event.kind === 'user') {
          const key = typeof event.payload?.text === 'string' ? messageKey(event.payload.text) : '';
          if (key.length > 0) {
            const eventTs = event.createdAt ?? Date.now();
            const sent = this.db.listEvents(sessionId, { limit: 200 }).find((e) =>
              e.kind === 'user' && !this.echoed.has(e.id) &&
              typeof e.payload?.text === 'string' && messageKey(e.payload.text) === key &&
              Math.abs(eventTs - e.created_at) <= RouteContext.USER_EVENT_DEDUP_WINDOW_MS);
            if (sent) {
              this.echoed.add(sent.id);
              return;
            }
            event = { ...event, payload: { ...event.payload, text: stripFlowNote(String(event.payload.text)) } };
          }
        }
        const saved = this.db.appendEvent({
          session_id: sessionId,
          kind: event.kind,
          parent_tool_use_id: event.parentToolUseId ?? null,
          payload: event.payload,
          created_at: event.createdAt,
        });
        if (event.kind === 'user') this.echoed.add(saved.id);
        this.sse.broadcast({ type: 'event', data: saved });
        if (event.kind === 'assistant' && !event.parentToolUseId && typeof event.payload.text === 'string') {
          this.flow.observe(sessionId, event.payload.text);
        }
      },

      onUsage: (usage: UsageDelta) => {
        const result = this.db.applySessionUsage(sessionId, usage);
        if (!result) return;
        const usagePayload: UsageEventPayload = {
          usage,
          cacheTtlSec: result.cacheTtlSec,
          cacheHitRate: result.cacheHitRate,
        };
        const savedEvent = this.db.appendEvent({
          session_id: sessionId,
          kind: 'usage',
          payload: usagePayload as unknown as Record<string, unknown>,
        });
        this.sse.broadcast({ type: 'event', data: savedEvent });
        this.sse.broadcast({ type: 'session', data: result.session });
        this.sse.broadcast({
          type: 'usage',
          data: {
            sessionId,
            delta: usage,
            today: this.db.getInsightsToday(projectId),
          },
        });
      },

      onNeedsYou: (req: NewNeedsYouRequest): Promise<NeedsYouResolution> => {
        const item = this.db.createNeedsYou({
          session_id: req.sessionId || sessionId,
          task_id: req.taskId ?? this.db.getSession(sessionId)?.task_id ?? null,
          kind: req.kind,
          title: req.title,
          payload: req.payload,
        });
        const updatedSession = this.db.updateSession(sessionId, { status: 'needs_you' });
        if (updatedSession) {
          this.sse.broadcast({ type: 'session', data: updatedSession });
        }
        this.sse.broadcast({ type: 'needs_you', data: item });

        return new Promise<NeedsYouResolution>((resolve) => {
          this.pendingNeedsYou.set(item.id, { sessionId, resolve });
        });
      },

      onStatus: (status: SessionStatus, detail?: string) => {
        if (status === 'done' || status === 'error' || status === 'interrupted') {
          this.markSessionInactive(sessionId);
        }
        const updated = this.db.updateSession(sessionId, {
          status,
        });
        if (updated) {
          this.sse.broadcast({ type: 'session', data: updated });
        }
        if (detail && status === 'error') {
          const ev = this.db.appendEvent({
            session_id: sessionId,
            kind: 'system',
            payload: { level: 'error', message: detail },
          });
          this.sse.broadcast({ type: 'event', data: ev });
        }
        if (status === 'idle' || (status === 'done' && session.runner_mode === 'api_sdk')) {
          void this.flow.settle(sessionId);
        }
      },

      onTerminalData: (chunk: string) => {
        this.appendTerminalBuffer(sessionId, chunk);
        const sequence = this.terminalScreen(sessionId).write(chunk);
        this.sse.broadcast({
          type: 'terminal',
          data: { sessionId, data: chunk, sequence, stream: 'pty' },
        });
      },

      onArtifact: (notice: NewArtifactNotice) => {
        const artifact = this.db.createArtifact({
          session_id: notice.sessionId || sessionId,
          task_id: notice.taskId ?? this.db.getSession(sessionId)?.task_id ?? null,
          kind: notice.kind,
          path_or_ref: notice.pathOrRef,
          summary: notice.summary ?? null,
          meta: notice.meta ?? {},
        });
        this.sse.broadcast({ type: 'artifact', data: artifact });
      },

      onSubagentCount: (activeSubagents: number) => {
        const updated = this.db.updateSession(sessionId, {
          active_subagents: Math.max(0, activeSubagents),
        });
        if (updated) {
          this.sse.broadcast({ type: 'session', data: updated });
        }
      },
    };
  }
}
