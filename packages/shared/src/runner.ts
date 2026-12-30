// ============================================================================
// Relay Frozen RunnerAdapter Contract (Wave 0 Baseline — v2.0)
// ============================================================================

import type { ClaudeHookPayload, NormalizedEvent } from './events.js';
import type {
  AgentCli,
  ArtifactKind,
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
  remoteHost?: RemoteHost | null;
  agentCli?: AgentCli;
  model?: string | null;
  effort?: EffortLevel;
  fastMode?: boolean;
  permissionMode?: PermissionMode;
  claudeSessionId?: string;
  /** User retried a remote session that failed before recording activity. */
  retryFailedStart?: boolean;
  forkFromClaudeSessionId?: string;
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

export interface RunnerCallbacks {
  /** Resume reading at the last complete transcript line, scoped to this CLI session. */
  transcriptCursor?: { offset: number; through: number };
  onTranscriptOffset?: (offset: number) => void;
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
  /** Engine A optional hook receiver bridge. */
  handleHookEvent?(sessionId: string, payload: ClaudeHookPayload): void;
}
