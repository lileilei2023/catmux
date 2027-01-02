import { TerminalScreen } from './terminal-screen.js';
import { fileReferences, mediaKind, messageKey, splitAttachments, stripFlowNote } from '@relay/shared';
import { ConversationFlow } from '../scheduler/flow.js';
import { typeRefused } from '../scheduler/type-retry.js';
import type {
  AgentCli,
  EffortLevel,
  GateReport,
  NeedsYouItem,
  NeedsYouResolution,
  NewArtifactNotice,
  NewNeedsYouRequest,
  TranscriptImage,
  NormalizedEvent,
  RemoteHost,
  RunnerAdapter,
  RunnerCallbacks,
  Session,
  SessionEvent,
  SessionStatus,
  StartSessionInput,
  UsageDelta,
} from '@relay/shared';
import type { RelayDatabase } from '../db/database.js';
import { SettingsStore } from '../db/settings.js';
import { ChatTabs } from './tabs.js';
import { MockRunner } from '../runners/mock.js';
import { describeRequest, isAsked, MenuWatcher } from '../runners/menu-watcher.js';
import { SuggestionWatcher } from '../runners/suggestions.js';
import { CommandLister } from '../runners/commands.js';
import { CommandWatcher } from '../runners/command-watch.js';
import { ToolChecker } from '../runners/tools.js';
import { relayStateDir, shellExec, type TmuxOptions } from '../runners/tmux.js';
import { plainExec } from '../runners/transcript-files.js';
import { cutTranscript, isInterruptNote, promptKey, type CutResult } from '../runners/transcript-cut.js';
import type { VerificationGateInput } from '../gate/index.js';
import type { CommandRunner, GhExecFn } from '../git/index.js';
import { GitStates } from '../git/state.js';
import { RunnerComplianceError, type RunnerRegistry } from '../runners/registry.js';
import type { ExecRemoteCommandOptions } from '../runners/remote/index.js';
import { LimitsTracker } from '../runners/limits.js';
import { SubagentTracker } from '../runners/subagents.js';
import type { CronScheduler } from '../scheduler/cron.js';
import type { Automation } from '../scheduler/automation.js';
import type { FlowEngine } from '../scheduler/engine.js';
import type { Intake } from '../scheduler/intake.js';
import type { TaskOrchestrator } from '../scheduler/queue.js';
import type { SseHub } from '../sse.js';
import { changedDeliverables, snapshot, type Snapshot } from './turn-artifacts.js';
import { registerReplyFiles } from './artifact-files.js';
import { OutputFiles } from './output-files.js';
import { keepTranscriptImages } from './transcript-images.js';

/** Hooks and the transcript arrive on separate ways; a request this new is not settled by a turn's end. */
const FRESH_REQUEST_MS = 3000;

const TURN_KINDS = new Set(['user', 'assistant', 'tool_use', 'tool_result']);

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
  public readonly tools: ToolChecker;
  public readonly commands: CommandLister;
  /** Where Claude keeps transcripts, when not ~/.claude/projects. */
  public readonly claudeProjectsRoot?: string;

  public orchestrator!: TaskOrchestrator;
  public cronScheduler!: CronScheduler;
  public engine!: FlowEngine;
  /** Set once Relay is up. */
  public automation?: Automation;
  public intake?: Intake;

  private static readonly TERMINAL_BUFFER_MAX_BYTES = 64 * 1024;
  /** SSH startup or a queued message can delay the transcript's echo by minutes. */
  private static readonly USER_EVENT_DEDUP_WINDOW_MS = 10 * 60_000;

  public readonly flow: ConversationFlow = new ConversationFlow(this);
  public readonly subagents: SubagentTracker = new SubagentTracker(this);
  public readonly limits: LimitsTracker;
  public readonly git: GitStates;
  public isClosed = false;
  /** User events whose transcript echo has been seen (or that came from it). */
  private readonly echoed = new Set<number>();
  private readonly startingSessions = new Map<string, Promise<void>>();
  private readonly turnFiles = new Map<string, { cwd: string; before: Promise<Snapshot | null> }>();
  private readonly finishingFiles = new Map<string, Promise<void>>();

  public readonly menus: MenuWatcher = new MenuWatcher(this);
  public readonly suggestions: SuggestionWatcher = new SuggestionWatcher(this);
  public readonly commandWatch: CommandWatcher = new CommandWatcher(this);
  public readonly settings: SettingsStore;
  public readonly tabs: ChatTabs;
  public readonly outputFiles: OutputFiles;
  /** What a chat was doing when a question came up; it goes back to that. */
  private readonly beforeAsk = new Map<string, SessionStatus>();
  /** Chats whose settings changed while their CLI ran with the old ones. */
  private readonly outdated = new Set<string>();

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
    claudeProjectsRoot?: string;
    tmux?: TmuxOptions;
    stateDir?: string;
  }) {
    this.db = params.db;
    this.settings = new SettingsStore(params.db.db);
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
    this.claudeProjectsRoot = params.claudeProjectsRoot;
    this.tools = new ToolChecker(params.remoteSshOpts);
    this.commands = new CommandLister(params.remoteSshOpts);
    for (const runner of [params.registry.get('native'), params.remoteRunner]) {
      if (runner?.needsCli) runner.fit = (input) => this.fitInput(input);
    }
    this.limits = new LimitsTracker(this);
    this.git = new GitStates(this);
    this.tabs = new ChatTabs(this, params.tmux);
    this.outputFiles = new OutputFiles(this, params.stateDir ?? relayStateDir());
  }

  public attachScheduler(orchestrator: TaskOrchestrator, cronScheduler: CronScheduler, engine: FlowEngine): void {
    this.engine = engine;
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

  private captureFiles(session: Session, cwd: string, before?: Snapshot) {
    const host = session.remote_host_id ? this.db.getRemoteHost(session.remote_host_id) : null;
    if (session.remote_host_id && !host) return Promise.resolve(null);
    return snapshot(plainExec(host, { ...this.remoteSshOpts, connectTimeoutSec: this.remoteSshOpts?.connectTimeoutSec ?? 2 }), cwd, before).catch(() => null);
  }

  public async beginTurnFiles(session: Session): Promise<void> {
    const finishing = this.finishingFiles.get(session.id);
    if (finishing) await finishing;
    if (this.isClosed || !this.db.getSession(session.id)) return;
    const current = this.turnFiles.get(session.id);
    if (current) { await current.before; return; }
    const cwd = this.withWorkRoot(this.db.getSession(session.id) ?? session).cwd;
    const before = this.captureFiles(session, cwd);
    this.turnFiles.set(session.id, { cwd, before });
    await before;
  }

  private finishTurnFiles(session: Session): void {
    const turn = this.turnFiles.get(session.id);
    if (!turn) return;
    this.turnFiles.delete(session.id);
    const work = (async () => {
      const before = await turn.before;
      if (!before || this.isClosed) return;
      await this.recordTurnFiles(session, turn.cwd, before);
    })().catch(() => {}).finally(() => this.finishingFiles.delete(session.id));
    this.finishingFiles.set(session.id, work);
  }

  public async recordTurnFiles(session: Session, cwd: string, before: Snapshot): Promise<void> {
    const after = await this.captureFiles(session, cwd, before);
    const current = this.isClosed ? null : this.db.getSession(session.id);
    if (!after || !current) return;
    for (const file of changedDeliverables(before, after)) {
      const artifact = this.db.recordFileArtifact(current, file, before.files.has(file) || after.committed.includes(file) ? 'file_edit' : 'file_create');
      this.sse.broadcast({ type: 'artifact', data: artifact });
    }
  }

  public waitForTurnFiles(id: string): Promise<void> | undefined {
    return this.finishingFiles.get(id);
  }

  public observeMediaPaths(session: Session, payload: Record<string, unknown>): void {
    const refs = Array.isArray(payload.files) ? payload.files.filter((x): x is string => typeof x === 'string') :
      typeof payload.text === 'string' ? [...fileReferences(payload.text), ...splitAttachments(payload.text).files.map(f => f.path)] : [];
    const absoluteMedia = refs.filter(file => (file.startsWith('/') || file.startsWith('~/')) && mediaKind(file));
    if (absoluteMedia.length) void registerReplyFiles(this, session, [...new Set(absoluteMedia)]).catch(() => {});
  }

  private startInput(session: Session, remoteHost: RemoteHost | null): StartSessionInput {
    return {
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
      // A Codex or Antigravity chat whose id is not known yet: what it said finds its record.
      ...((session.agent_cli === 'codex' || session.agent_cli === 'agy') && !session.claude_session_id ? {
        earlierMessages: this.db.listEvents(session.id, { limit: 200 })
          .filter((e) => e.kind === 'user' && typeof e.payload.text === 'string').map((e) => String(e.payload.text)).slice(-20),
      } : {}),
    };
  }

  /** Start or resume the CLI behind a session; concurrent callers share one start. */
  public async ensureStarted(
    session: Session,
    resolved = this.resolveRunnerForSession(session),
  ): Promise<void> {
    const pending = this.startingSessions.get(session.id);
    if (pending) return pending;
    if (this.outdated.has(session.id) && !this.isBusy(session.id)) await this.endCli(session);
    if (this.isSessionActive(session.id)) return;
    const { runner, remoteHost } = resolved;
    const start = async () => {
      this.clearTerminalBuffer(session.id);
      const relayOut = await this.outputFiles.root(session, true);
      await this.engine.prepareTypes(session);
      const { claudeSessionId } = await runner.start({ ...this.startInput(session, remoteHost), relayOut }, this.createRunnerCallbacks(session));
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

  private isBusy(sessionId: string): boolean {
    const now = this.db.getSession(sessionId);
    return Boolean(now && (now.status === 'running' || now.status === 'needs_you' || now.active_subagents > 0));
  }

  /** Ends the CLI for good, attached or not. */
  public async endCli(session: Session): Promise<void> {
    this.outdated.delete(session.id);
    const runner = this.getRunnerForSession(session);
    const host = session.remote_host_id ? this.db.getRemoteHost(session.remote_host_id) : null;
    try {
      if (runner && this.isSessionActive(session.id)) await runner.dispose(session.id);
      else if (session.claude_session_id || session.last_active_at !== null) await runner?.end?.(session.id, host);
    } catch {
      // The CLI may already be gone.
    }
    this.markSessionInactive(session.id);
  }

  /** Like endCli, without waiting long for an executor that is out of reach; it goes on trying. */
  public async endCliSoon(session: Session): Promise<void> {
    await Promise.race([this.endCli(session), new Promise((resolve) => { setTimeout(resolve, 3000).unref(); })]);
    this.markSessionInactive(session.id);
  }

  /** New model or permissions only reach a CLI when it starts; never cut off a turn for that. */
  public async applySettings(session: Session): Promise<void> {
    if (this.isSessionActive(session.id) && !this.isBusy(session.id)) await this.endCli(session);
    else this.outdated.add(session.id);
  }

  /** A setting that Claude reads only when it starts changed: each chat starts it anew with its next message. */
  public restartClaudeLater(): void {
    for (const id of this.activeSessions) {
      const session = this.db.getSession(id);
      if (session?.runner_mode === 'native' && (session.agent_cli ?? 'claude') === 'claude') this.outdated.add(id);
    }
  }

  /** Back to a CLI that went on without Relay. Never starts one. */
  public async reattach(session: Session): Promise<void> {
    if (this.isSessionActive(session.id) || this.startingSessions.has(session.id)) return;
    const { runner, remoteHost } = this.resolveRunnerForSession(session);
    if (!runner.persistent || !runner.reattach) return;
    this.markSessionActive(session.id);
    this.clearTerminalBuffer(session.id);
    const callbacks = this.createRunnerCallbacks(session);
    const { onStatus } = callbacks;
    let lost = false;
    callbacks.onStatus = (status, detail) => {
      if (status === 'interrupted' && !lost) {
        lost = true;
        const { tasks, needsYou } = this.db.interruptLost(session.id);
        for (const data of tasks) this.sse.broadcast({ type: 'task', data });
        for (const data of needsYou) this.sse.broadcast({ type: 'needs_you', data });
        // Nothing was going on: the next message simply resumes the conversation.
        if (this.db.getSession(session.id)?.status === 'idle') {
          this.markSessionInactive(session.id);
          return;
        }
      }
      onStatus(status, detail);
    };
    try {
      const relayOut = await this.outputFiles.root(session);
      if (await runner.reattach({ ...this.startInput(session, remoteHost), relayOut }, callbacks) === 'gone') this.markSessionInactive(session.id);
    } catch {
      this.markSessionInactive(session.id);
      // Unknown is not gone: retry attachment without changing the task.
      this.engine.later(5_000, () => this.reattach(session).catch(() => {}));
    }
  }

  /** After a restart: one at a time per executor, so that sshd is not flooded. */
  public async reattachUnfinished(): Promise<void> {
    const byHost = new Map<string, Session[]>();
    for (const session of this.db.listUnfinishedSessions()) {
      const key = session.remote_host_id ?? '';
      byHost.set(key, [...(byHost.get(key) ?? []), session]);
    }
    const work = [...byHost].map(async ([, sessions]) => {
      for (const session of sessions) {
        if (this.isClosed) return;
        const now = this.db.getSession(session.id);
        if (now) await this.reattach(now).catch(() => {});
      }
    });
    // Local ones answer at once; the others must not hold up the start.
    const local = [...byHost.keys()].indexOf('');
    if (local >= 0) await work[local];
  }

  /**
   * A copy of the chat's Claude conversation that ends at `at` (see cutPoint),
   * under a new id. Nothing changes when it throws.
   */
  public async cutConversation(
    session: Session, events: SessionEvent[], at: SessionEvent | null, newCwd?: string,
  ): Promise<CutResult | 'unchanged'> {
    const runner = this.getRunnerForSession(session);
    if (!session.claude_session_id || runner instanceof MockRunner) return { claudeSessionId: null, offset: 0 };
    if (session.agent_cli && session.agent_cli !== 'claude') {
      throw Object.assign(new Error(`${session.agent_cli} 的对话记录不支持截断，没有改动`), { statusCode: 409 });
    }
    // Still waiting to be sent: Claude never saw it.
    if (at?.kind === 'user' && at === events.filter((e) => e.kind === 'user').at(-1)) {
      const waiting = this.db.outbox(session.id).list();
      if (waiting.some((x) => messageKey(x.text) === messageKey(String(at.payload.text)))) return 'unchanged';
    }
    const host = session.remote_host_id ? this.db.getRemoteHost(session.remote_host_id) : null;
    return cutTranscript(shellExec(host, this.remoteSshOpts), {
      cwd: session.cwd, claudeSessionId: session.claude_session_id, projectsRoot: this.claudeProjectsRoot, newCwd,
    }, { events, at });
  }

  /** A clear reason when the executor lacks the command this chat needs, else null. */
  public async missingCli(session: Pick<Session, 'runner_mode' | 'remote_host_id'>, agentCli: string): Promise<string | null> {
    if (!this.getRunnerForSession(session)?.needsCli) return null;
    const host = session.remote_host_id ? this.db.getRemoteHost(session.remote_host_id) : null;
    const bin = (agentCli === 'codex' ? host?.codex_bin : agentCli === 'agy' ? host?.agy_bin : host?.claude_bin)
      || (agentCli === 'custom' ? 'claude' : agentCli);
    if (!(await this.tools.isMissing(host, bin))) return null;
    return `${host ? `执行机「${host.name}」` : '这台机器'}上找不到 ${bin} 命令，开不了对话。请先装好它${host ? '，或在执行机设置里填写完整路径' : ''}。`;
  }

  /** Model and effort as the device knows them; `error` when it has no such model. */
  public async fitModel(
    session: Pick<Session, 'runner_mode' | 'remote_host_id'>, agentCli: AgentCli, model: string | null, effort: EffortLevel,
  ): Promise<{ model: string | null; effort: EffortLevel; error?: string }> {
    if (agentCli !== 'codex' || (!model && effort === 'default') || !this.getRunnerForSession(session)?.needsCli) return { model, effort };
    const host = session.remote_host_id ? this.db.getRemoteHost(session.remote_host_id) : null;
    const fitted = await this.tools.fitCodex(host, model, effort);
    if (!fitted) return { model, effort };
    if (fitted.missing) return { model, effort, error: `${host ? `「${host.name}」` : '本机'}上的 Codex 没有模型 ${model}，请换一个` };
    return { model: fitted.model, effort: fitted.effort };
  }

  /** The last check before a CLI starts: a chat may name a model that its device no longer has. */
  private async fitInput(input: StartSessionInput): Promise<StartSessionInput> {
    const model = input.model?.trim() || null;
    const effort = input.effort ?? 'default';
    if ((input.agentCli ?? input.remoteHost?.default_agent) !== 'codex' || (!model && effort === 'default')) return input;
    const fitted = await this.tools.fitCodex(input.remoteHost ?? null, model, effort);
    if (!fitted) return input;
    if (fitted.missing && input.requireSelectedModel) {
      throw new Error(`这台设备上的 Codex 没有模型 ${model}，请换一个`);
    }
    const chat = this.db.getSession(input.sessionId);
    if (chat && ((chat.model ?? null) !== fitted.model || (chat.effort ?? 'default') !== fitted.effort)) {
      const data = this.db.updateSession(chat.id, { model: fitted.model, effort: fitted.effort });
      if (data) this.sse.broadcast({ type: 'session', data });
    }
    if (chat && fitted.missing) {
      const data = this.db.appendEvent({ session_id: chat.id, kind: 'system', payload: {
        level: 'warn', code: 'MODEL_NOT_ON_DEVICE', message: `这台设备上的 Codex 没有模型 ${model}，改用它自己设置的模型`,
      } });
      this.sse.broadcast({ type: 'event', data });
    }
    return { ...input, model: fitted.model, effort: fitted.effort, effortChecked: fitted.effortKnown };
  }

  /** What Claude did next tells whether a question was answered in the terminal. */
  private followClaude(session: Session, event: SessionEvent): void {
    if (event.parent_tool_use_id) return;
    if (event.kind === 'user' && isInterruptNote(String(event.payload.text ?? ''))) {
      // An interrupted turn has no end of its own. Unless the user has gone on already, the chat is idle.
      const newer = this.db.listEvents(session.id, { limit: 50 }).some((e) => e.kind === 'user' && e.id !== event.id && e.created_at > event.created_at);
      const now = this.db.getSession(session.id);
      if (newer || (now?.status !== 'running' && now?.status !== 'needs_you')) return;
      this.beforeAsk.set(session.id, 'idle');
      this.closeRequests(session.id, this.askedByChat(session.id));
      if (now.status === 'running') this.setStatus(session.id, 'idle');
      this.engine.chatStopped(session.id, '当前回合已中断，可继续或重试', undefined, true);
    } else if (event.kind === 'tool_result') {
      const open = this.askedByChat(session.id).filter((x) => x.payload.toolName);
      if (!open.length) return;
      const use = this.db.listEvents(session.id, { limit: 500 }).find((e) => e.kind === 'tool_use' && e.payload.toolUseId === event.payload.toolUseId);
      const asked = open.find((x) => x.payload.toolName === use?.payload.name && JSON.stringify(x.payload.toolInput) === JSON.stringify(use?.payload.input));
      if (asked) this.closeRequests(session.id, [asked]);
    }
  }

  /** Open questions of the chat's own turn; a subagent's stay open when that turn ends. */
  private askedByChat(sessionId: string): NeedsYouItem[] {
    return this.db.listNeedsYou({ sessionId, status: 'pending' }).filter((x) => x.payload.hookEvent && !x.payload.agentId);
  }

  /** What a slash command printed, while the chat still counts as busy with that command. */
  private commandEnded(sessionId: string, event: SessionEvent): boolean {
    if (event.kind !== 'system' || event.parent_tool_use_id || event.payload.code !== 'claude_command_output') return false;
    if (this.db.getSession(sessionId)?.status !== 'running') return false;
    const last = this.db.listEvents(sessionId, { limit: 50 }).filter((e) => !e.parent_tool_use_id && TURN_KINDS.has(e.kind)).at(-1);
    return last?.kind === 'user' && String(last.payload.text ?? '').trimStart().startsWith('/');
  }

  /** Nothing came after this message of the user. */
  public lastSaid(sessionId: string, text: string): boolean {
    const last = this.db.listEvents(sessionId, { limit: 50 }).filter((e) => !e.parent_tool_use_id && TURN_KINDS.has(e.kind)).at(-1);
    return last?.kind === 'user' && String(last.payload.text ?? '').trim() === text;
  }

  /** A slash command that started no turn is done; `unknown` is one the CLI does not have. */
  public commandOver(sessionId: string, unknown: string | null): void {
    if (unknown) {
      const data = this.db.appendEvent({ session_id: sessionId, kind: 'system', payload: { level: 'warn', code: 'unknown_command', message: `没有 ${unknown} 这个命令。在输入框打 / 可以看到能用的命令。` } });
      this.sse.broadcast({ type: 'event', data });
    }
    this.setStatus(sessionId, 'idle');
  }

  /** The newest thing said in the chat is a finished reply. */
  public turnIsOver(sessionId: string): boolean {
    const last = this.db.listEvents(sessionId, { limit: 50 }).filter((e) => !e.parent_tool_use_id && TURN_KINDS.has(e.kind)).at(-1);
    const stop = last?.kind === 'assistant' ? last.payload.stopReason : null;
    return typeof stop === 'string' && stop !== 'tool_use' && stop !== 'pause_turn';
  }

  private setStatus(sessionId: string, status: SessionStatus): void {
    const data = this.db.updateSession(sessionId, { status });
    if (data) this.sse.broadcast({ type: 'session', data });
  }

  /**
   * The turn went on or ended while a question is open. That can be news of an
   * earlier turn, or the question is a background subagent's: it stays open then.
   */
  private stillAsking(sessionId: string, status: SessionStatus): boolean {
    const open = this.db.listNeedsYou({ sessionId, status: 'pending' }).filter(isAsked);
    const over = status !== 'idle' && status !== 'running';
    const settled = open.filter((x) => over || (status === 'idle' && !(this.menus.showing(sessionId) || x.payload.agentId || Date.now() - x.created_at < FRESH_REQUEST_MS)));
    this.closeRequests(sessionId, settled, true);
    if (settled.length < open.length) this.menus.touch(sessionId);
    return settled.length < open.length;
  }

  /** The chat waits for a decision; remember what to go back to. */
  public holdForAnswer(sessionId: string): void {
    const now = this.db.getSession(sessionId);
    if (!now || now.status === 'needs_you') return;
    this.beforeAsk.set(sessionId, now.status);
    this.setStatus(sessionId, 'needs_you');
  }

  /** Nothing is left to answer. */
  public releaseAnswer(sessionId: string): void {
    const now = this.db.getSession(sessionId);
    if (now?.status !== 'needs_you' || this.db.listNeedsYou({ sessionId, status: 'pending' }).some(isAsked)) return;
    // Unknown after a restart: a finished reply at the end means idle.
    const before = this.beforeAsk.get(sessionId) ?? (this.turnIsOver(sessionId) ? 'idle' : 'running');
    this.beforeAsk.delete(sessionId);
    this.setStatus(sessionId, before);
  }

  /** Questions settled without Relay, in the terminal or because the turn ended. */
  public closeRequests(sessionId: string, items: NeedsYouItem[], another = false): void {
    for (const item of items) {
      const resolution: NeedsYouResolution = { decision: 'dismiss', note: '已在终端处理' };
      const data = this.db.resolveNeedsYou(item.id, resolution, 'dismissed');
      if (data) this.sse.broadcast({ type: 'needs_you', data });
      this.resolvePendingNeedsYou(item.id, resolution);
    }
    if (!another) this.releaseAnswer(sessionId);
  }

  /** Send a message Relay wrote into an existing chat, visibly marked as such. */
  public async deliver(session: Session, text: string, extra: Record<string, unknown> = {}): Promise<void> {
    const resolved = this.resolveRunnerForSession(session);
    await this.ensureStarted(session, resolved);
    const lanes = Array.isArray(extra.lanes) ? extra.lanes.filter((id): id is string => typeof id === 'string') : [];
    await this.beginTurnFiles(session);
    if (!this.db.getSession(session.id) || (lanes.length && !this.engine.ownsExecution(lanes))) throw new Error('任务已停止，消息未发送');
    const event = this.db.appendEvent({
      session_id: session.id, kind: 'user', payload: { text, relay: true, ...extra },
    });
    this.sse.broadcast({ type: 'event', data: event });
    if (lanes.length) await this.db.sendingForTasks(lanes, () => resolved.runner.sendMessage(session.id, text));
    else await resolved.runner.sendMessage(session.id, text);
    this.commandWatch.sent(session.id, text);
  }

  public isSessionActive(sessionId: string): boolean {
    return this.activeSessions.has(sessionId);
  }

  public markSessionActive(sessionId: string): void {
    this.activeSessions.add(sessionId);
    this.subagents.scan(sessionId);
    this.limits.look(sessionId);
  }

  public markSessionInactive(sessionId: string): void {
    this.suggestions.drop(sessionId);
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
    this.menus.forget(sessionId);
    this.suggestions.forget(sessionId);
    this.commandWatch.forget(sessionId);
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

    const callbacks: RunnerCallbacks = {
      transcriptCursor: session.claude_session_id ? this.db.transcriptCursor(sessionId) : undefined,
      // While Relay closes nothing is taken in: what the next start has not read, it will act on.
      onTranscriptOffset: offset => { if (!this.isClosed) this.db.saveTranscriptOffset(sessionId, offset); },
      // Codex names its conversation itself; kept so that a later start goes on with it.
      onCliSessionId: (id) => {
        if (this.isClosed || this.db.getSession(sessionId)?.claude_session_id === id) return;
        const data = this.db.updateSession(sessionId, { claude_session_id: id });
        if (data) this.sse.broadcast({ type: 'session', data });
      },
      outbox: this.db.outbox(sessionId),
      promptSuggestions: this.settings.get().prompt_suggestions,
      onEvent: (event: NormalizedEvent) => {
        if (this.isClosed || !this.db.getSession(sessionId)) return;
        // Native observers report usage both as a delta and as a display event.
        // onUsage below persists and broadcasts the canonical record.
        if (session.runner_mode === 'native' && event.kind === 'usage') return;
        // A state of now, shown at the device's name; in the chat it would only pile up.
        if (event.payload?.code === 'cli_connection_lost' || event.payload?.code === 'cli_connection_restored') {
          if (session.remote_host_id) {
            this.sse.broadcast({ type: 'host_link', data: { hostId: session.remote_host_id, online: event.payload.code === 'cli_connection_restored' } });
          }
          return;
        }
        // The question itself is on screen as a card with its options.
        if (event.payload?.code === 'cli_waiting_for_confirmation' &&
            this.db.listNeedsYou({ status: 'pending', sessionId }).length) return;
        if (event.payload?.code === 'cli_not_persistent' && this.db.hasEventCode(sessionId, 'cli_not_persistent')) return;
        if (event.kind === 'user') {
          const key = typeof event.payload?.text === 'string' ? promptKey(event.payload.text) : '';
          if (key.length > 0) {
            const eventTs = event.createdAt ?? Date.now();
            const sent = this.db.listEvents(sessionId, { limit: 200 }).find((e) =>
              e.kind === 'user' && !this.echoed.has(e.id) &&
              typeof e.payload?.text === 'string' && promptKey(e.payload.text) === key &&
              // Without a restart in between, `echoed` is complete and the wait can be as long as it likes.
              (e.created_at >= this.startedAt || Math.abs(eventTs - e.created_at) <= RouteContext.USER_EVENT_DEDUP_WINDOW_MS));
            if (sent) {
              this.echoed.add(sent.id);
              return;
            }
            event = { ...event, payload: { ...event.payload, text: stripFlowNote(String(event.payload.text)) } };
          }
        }
        const images = Array.isArray(event.payload.images) ? event.payload.images as TranscriptImage[] : [];
        // Store binary payloads outside JSON events/SSE. Publish a small second
        // update after materialization so a disk write never blocks turn handling.
        const saved = this.db.appendEvent({
          session_id: sessionId,
          kind: event.kind,
          parent_tool_use_id: event.parentToolUseId ?? null,
          payload: images.length ? { ...event.payload, images: images.map(({ format, reason }) => ({ format, reason })) } : event.payload,
          created_at: event.createdAt,
        });
        if (event.kind === 'user') this.echoed.add(saved.id);
        this.sse.broadcast({ type: 'event', data: saved });
        if (images.length) void keepTranscriptImages(this.db.dbPath, sessionId, images).then(media => {
          if (this.isClosed || !this.db.getEvent(saved.id)) return;
          const updated = { ...saved, payload: { ...saved.payload, images: media } };
          this.db.db.prepare('UPDATE events SET payload_json = ? WHERE id = ?').run(JSON.stringify(updated.payload), saved.id);
          this.sse.broadcast({ type: 'event', data: updated });
        }).catch(() => {});
        if (session.runner_mode === 'native') this.followClaude(session, saved);
        if (session.runner_mode === 'native' && event.kind === 'system' &&
            ['codex_turn_aborted', 'agy_turn_aborted', 'codex_turn_error', 'agy_turn_error'].includes(String(event.payload?.code))) {
          const failed = String(event.payload.code).endsWith('_error');
          this.engine.chatStopped(sessionId, failed ? '当前回合异常结束，可重试' : '当前回合已中断，可继续或重试',
            typeof event.payload.message === 'string' ? event.payload.message : undefined, true);
        }
        // A slash command such as /compact ends with its output and without a Stop hook.
        if (session.runner_mode === 'native' && this.commandEnded(sessionId, saved)) callbacks.onStatus('idle', 'command_done');
        this.subagents.observe(sessionId, saved);
        typeRefused(this.engine, sessionId, saved);
        if (event.kind === 'assistant' && typeof event.payload.text === 'string') {
          void registerReplyFiles(this, session, event.payload.text).catch(() => {});
        }
        if (event.kind === 'user') this.observeMediaPaths(session, event.payload);
        if (event.kind === 'tool_result' && typeof event.payload.content === 'string') {
          this.observeMediaPaths(session, { text: event.payload.content });
        }
        if (event.kind === 'tool_use') {
          const input = event.payload.input as Record<string, unknown> | undefined;
          this.observeMediaPaths(session, { files: [input?.file_path ?? input?.path] });
        }
        if (event.kind === 'assistant' && !event.parentToolUseId && typeof event.payload.text === 'string') {
          this.flow.observe(sessionId, event.payload.text);
        }
      },

      onUsage: (usage: UsageDelta) => {
        if (this.isClosed) return;
        // A fork's transcript starts with a copy of the parent's, already paid for there.
        if (session.parent_session_id && usage.at && usage.at < session.created_at) return;
        const result = this.db.recordSessionUsage(sessionId, usage);
        if (!result) return;
        this.sse.broadcast({ type: 'event', data: result.event });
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
        if (this.isClosed || !this.db.getSession(sessionId)) return Promise.resolve({ decision: 'dismiss', note: 'Session closed' });
        if (session.runner_mode === 'native') this.menus.touch(sessionId);
        if (req.payload.hookEvent === 'PermissionRequest') {
          const { agentId, agentType } = req.payload;
          const run = agentId ? this.db.flow.listRuns({ sessionId }).find((r) => r.external_id === agentId) : undefined;
          const agent = agentId ? `子代理${run?.title ? `「${run.title}」` : agentType ? ` ${String(agentType)}` : ''}` : null;
          const about = describeRequest(req.payload.toolName as string | undefined, (req.payload.toolInput ?? {}) as Record<string, unknown>, agent);
          const summary = [agent && `来自${agent}`, about.prompt].filter(Boolean).join('\n');
          req = {
            ...req, title: about.title, kind: about.kind,
            payload: { ...req.payload, summary, ...(about.options?.length ? { reason: 'terminal_menu', prompt: summary, options: about.options } : {}) },
          };
        }
        // Claude announces one permission twice: the request, then a notification.
        if (req.payload.hookEvent === 'Notification' && req.kind === 'permission' &&
            this.db.listNeedsYou({ sessionId, status: 'pending', kind: 'permission' }).length) {
          return new Promise(() => {});
        }
        const item = this.db.createNeedsYou({
          session_id: req.sessionId || sessionId,
          task_id: req.taskId ?? this.db.getSession(sessionId)?.task_id ?? null,
          kind: req.kind,
          title: req.title,
          payload: req.payload,
        });
        this.holdForAnswer(sessionId);
        this.sse.broadcast({ type: 'needs_you', data: item });

        return new Promise<NeedsYouResolution>((resolve) => {
          this.pendingNeedsYou.set(item.id, { sessionId, resolve });
        });
      },

      onStatus: (status: SessionStatus, detail?: string) => {
        if (this.isClosed || !this.db.getSession(sessionId)) return;
        // The hook can arrive when the next message is already on its way. The
        // transcript says for certain which turn ended.
        if (detail === 'claude_stop' && !this.turnIsOver(sessionId)) return;
        if (status === 'running') void this.beginTurnFiles(session);
        else if (status !== 'needs_you') {
          this.finishTurnFiles(session);
          if (this.outputFiles.known(session.id)) void this.outputFiles.scan(session);
        }
        if (status === 'done' || status === 'error' || status === 'interrupted') {
          this.markSessionInactive(sessionId);
        }
        const waiting = status !== 'needs_you' && session.runner_mode === 'native' && this.db.getSession(sessionId)?.status === 'needs_you' && this.stillAsking(sessionId, status);
        if (waiting) this.beforeAsk.set(sessionId, status);
        else if (status === 'needs_you') this.holdForAnswer(sessionId);
        else this.setStatus(sessionId, status);
        if (status === 'idle') this.suggestions.touch(sessionId);
        else this.suggestions.drop(sessionId);
        this.engine.sessionStatus(sessionId, status, detail);
        if (detail && status === 'error') {
          const ev = this.db.appendEvent({
            session_id: sessionId,
            kind: 'system',
            payload: { level: 'error', message: detail },
          });
          this.sse.broadcast({ type: 'event', data: ev });
        }
        if (status === 'idle' || (status === 'done' && session.runner_mode === 'api_sdk')) {
          this.flow.settle(sessionId);
        }
      },

      onTerminalData: (chunk: string) => {
        if (this.isClosed || !this.db.getSession(sessionId)) return;
        this.appendTerminalBuffer(sessionId, chunk);
        const sequence = this.terminalScreen(sessionId).write(chunk);
        this.sse.broadcast({
          type: 'terminal',
          data: { sessionId, data: chunk, sequence, stream: 'pty' },
        });
        if (session.runner_mode === 'native') {
          this.menus.touch(sessionId);
          this.suggestions.touch(sessionId);
        }
      },

      onArtifact: (notice: NewArtifactNotice) => {
        if (this.isClosed || !this.db.getSession(sessionId)) return;
        // File writes belong to the turn diff until a snapshot finds an actual deliverable.
        if (notice.kind === 'file_create' || notice.kind === 'file_edit') return;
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

      onTaskNotice: (notice) => this.subagents.notice(sessionId, notice),

      onSubagentCount: (activeSubagents: number) => {
        if (this.subagents.follows(session)) return;
        const updated = this.db.updateSession(sessionId, {
          active_subagents: Math.max(0, activeSubagents),
        });
        if (updated) {
          this.sse.broadcast({ type: 'session', data: updated });
        }
      },
    };
    return callbacks;
  }
}
