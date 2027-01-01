// ============================================================================
// Relay Frozen RunnerAdapter Contract (Wave 0 Baseline — v2.0)
// ============================================================================

import type { ClaudeHookPayload, NormalizedEvent } from './events.js';
import type {
  AgentCli,
  ArtifactKind,
  CodexUsageSnapshot,
  EffortLevel,
  NeedsYouKind,
  PermissionMode,
  RemoteHost,
  RunnerMode,
  SessionStatus,
  UsageDelta,
} from './types.js';

export interface StartSessionInput {
  sessionId: string;
  cwd: string;
  /** Absolute path on the execution host; allocated by Relay, not agent input. */
  relayOut?: string;
  remoteHost?: RemoteHost | null;
  agentCli?: AgentCli;
  model?: string | null;
  effort?: EffortLevel;
  /** The device's model takes this effort: pass it on as it is. */
  effortChecked?: boolean;
  /** This dispatch named a model; fail instead of switching to the device default. */
  requireSelectedModel?: boolean;
  fastMode?: boolean;
  permissionMode?: PermissionMode;
  claudeSessionId?: string;
  /** User retried a remote session that failed before recording activity. */
  retryFailedStart?: boolean;
  forkFromClaudeSessionId?: string;
  /** Messages the chat sent before; with Codex they tell its record apart while its id is unknown. */
  earlierMessages?: string[];
  prompt?: string;
  budgetUsd?: number;
  maxTurns?: number;
  allowedWriteRoot?: string;
  allowedBashPrefixes?: string[];
  /** Optional terminal size for Engine A PTY sessions. */
  cols?: number;
  rows?: number;
}

export interface NewNeedsYouRequest {
  sessionId: string;
  taskId?: string | null;
  kind: NeedsYouKind;
  title: string;
  payload: Record<string, unknown>;
}

export interface NeedsYouResolution {
  decision: 'approve' | 'deny' | 'answer' | 'accept' | 'retry' | 'dismiss';
  note?: string;
  answer?: string;
  updatedInput?: Record<string, unknown>;
}

export interface NewArtifactNotice {
  sessionId: string;
  taskId?: string | null;
  kind: ArtifactKind;
  pathOrRef: string;
  summary?: string | null;
  meta?: Record<string, unknown>;
}

/** Messages not yet handed to the CLI. Stored, so they outlive a dropped connection or a restart. */
export interface MessageOutbox {
  list(): Array<{ id: string; text: string }>;
  add(text: string): string;
  remove(id: string): void;
  clear(): void;
}

export interface TaskNotice {
  /** The agent id when the task is a subagent. */
  taskId: string | null;
  toolUseId: string | null;
  status: 'completed' | 'failed' | 'stopped';
  result: string | null;
  at: number;
}

export interface RunnerCallbacks {
  outbox?: MessageOutbox;
  /** Whether Claude Code suggests the next message; said either way when it starts. */
  promptSuggestions?: boolean;
  /** Resume reading at the last complete transcript line, scoped to this CLI session. */
  transcriptCursor?: { offset: number; through: number; lastUsage?: UsageDelta; codexSnapshot?: CodexUsageSnapshot };
  onTranscriptOffset?: (offset: number) => void;
  /** The CLI's own conversation id became known after the start (Codex picks it itself). */
  onCliSessionId?: (id: string) => void;
  onEvent: (event: NormalizedEvent) => void;
  onUsage: (usage: UsageDelta) => void;
  /** api_sdk awaits user decision; native notifies asynchronously and resolves immediately. */
  onNeedsYou: (item: NewNeedsYouRequest) => Promise<NeedsYouResolution>;
  onStatus: (status: SessionStatus, detail?: string) => void;
  /** Optional: raw PTY stream chunks for Engine A native terminal drawer. */
  onTerminalData?: (chunk: string) => void;
  /** Optional: 0-Token artifact extraction notice (Write/Edit tool observations). */
  onArtifact?: (artifact: NewArtifactNotice) => void;
  /** Optional: active subagent count delta/update. */
  onSubagentCount?: (activeSubagents: number) => void;
  /** Optional: Claude was told that a background task ended. */
  onTaskNotice?: (notice: TaskNotice) => void;
}

export interface RunnerAdapter {
  readonly mode: RunnerMode;
  readonly supportsUnattended: boolean; // native=false, api_sdk=true
  start(input: StartSessionInput, cb: RunnerCallbacks): Promise<{ claudeSessionId: string }>;
  sendMessage(sessionId: string, text: string): Promise<void>;
  abort(sessionId: string): Promise<void>;
  dispose(sessionId: string): Promise<void>;
  /** Engine A optional native terminal drawer input/resize hooks. */
  writeTerminal?(sessionId: string, data: string): Promise<void>;
  resizeTerminal?(sessionId: string, cols: number, rows: number): Promise<void>;
  /** The CLI needs its own command on the executor (`claude`, `codex`, ...). */
  readonly needsCli?: boolean;
  /** Set by Relay: puts the model and effort in terms the device knows, before every start. */
  fit?: (input: StartSessionInput) => Promise<StartSessionInput>;
  /** CLIs go on without Relay; at startup, `reattach` finds them again. */
  readonly persistent?: boolean;
  /** Joins a CLI that still runs and never starts one. `waiting`: the executor cannot be reached yet, tries go on. */
  reattach?(input: StartSessionInput, cb: RunnerCallbacks): Promise<'alive' | 'gone' | 'waiting'>;
  /** Lets go of a CLI without ending it. */
  detach?(sessionId: string): Promise<void>;
  /** Ends a CLI that may still run although it is not attached. */
  end?(sessionId: string, remoteHost: RemoteHost | null): Promise<void>;
  /** Answers a permission menu; false when it is no longer showing. */
  answerPermission?(sessionId: string, allow: boolean): Promise<boolean>;
  /** Engine A optional hook receiver bridge. */
  handleHookEvent?(sessionId: string, payload: ClaudeHookPayload): void;
}
