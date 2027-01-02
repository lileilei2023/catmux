// ============================================================================
// Relay Frozen Event & SSE Envelope Contracts (Wave 0 Baseline — v2.0)
// ============================================================================

import type { DiscussBrief, FlowMode } from './flow.js';
import type { ChatTab } from './tabs.js';
import type { Item, PullRequest, Run } from './flow-types.js';
import type {
  AgentLimits,
  Artifact,
  EventKind,
  GateReport,
  GitState,
  InsightsToday,
  NeedsYouItem,
  Session,
  SessionEvent,
  Task,
  Train,
  UsageDelta,
} from './types.js';

export interface UserEventPayload {
  text: string;
  /** The fixed Relay note that went out with this message. */
  flow?: FlowMode;
  /** With it went how the plan is to be talked over first. */
  discuss?: DiscussBrief;
  /** Written by Relay itself (lane brief, gate repair), not typed by the user. */
  relay?: boolean;
  /** A message the user wrote to one subagent, which the chat passes on. */
  subtask?: { run_id: string; title: string; text: string };
}

export interface AssistantEventPayload {
  text: string;
  messageId?: string;
  stopReason?: string | null;
  model?: string;
}

export interface ThinkingEventPayload {
  thinking: string;
  summary?: string;
}

export interface ToolUseEventPayload {
  toolUseId: string;
  name: string;
  input: Record<string, unknown>;
  /** The request that asked for it. */
  messageId?: string;
}

export interface TranscriptImage {
  format: string;
  /** Only between a transcript parser and the server; never sent in an API event. */
  data?: string;
  url?: string;
  reason?: string;
}

export interface ToolResultEventPayload {
  images?: TranscriptImage[];
  toolUseId: string;
  name?: string;
  content: string;
  isError?: boolean;
}

export interface SubagentEventPayload {
  agentId?: string;
  parentToolUseId?: string;
  agentType?: string;
  description?: string;
  state: 'started' | 'progress' | 'completed' | 'failed';
  summary?: string;
}

export interface UsageEventPayload {
  usage: UsageDelta;
  cacheTtlSec: number;
  cacheHitRate: number;
}

export interface GateEventPayload {
  taskId?: string;
  report: GateReport;
}

export interface SystemEventPayload {
  level: 'info' | 'warn' | 'error';
  message: string;
  code?: string;
  meta?: Record<string, unknown>;
}

export interface NormalizedEvent<TPayload = Record<string, unknown>> {
  kind: EventKind;
  parentToolUseId?: string | null;
  payload: TPayload;
  createdAt?: number;
}

export interface TerminalOutputPayload {
  /** A chat, or a terminal tab. */
  sessionId: string;
  data: string;
  sequence?: number;
  stream?: 'pty';
}

export type SseEventType =
  | 'event'
  | 'events_replaced'
  | 'session'
  | 'session_deleted'
  | 'task'
  | 'task_deleted'
  | 'train'
  | 'item'
  | 'run'
  | 'pull_request'
  | 'pipelines'
  | 'batch'
  | 'needs_you'
  | 'artifact'
  | 'artifact_deleted'
  | 'usage'
  | 'limits'
  | 'git'
  | 'terminal'
  | 'suggestion'
  | 'tab'
  | 'tab_closed'
  | 'heartbeat';

export type SseEnvelope =
  | { type: 'event'; data: SessionEvent }
  | { type: 'events_replaced'; data: { sessionId: string; events: SessionEvent[] } }
  | { type: 'session'; data: Session }
  | { type: 'session_deleted'; data: { id: string } }
  | { type: 'task'; data: Task }
  | { type: 'task_deleted'; data: { id: string } }
  | { type: 'train'; data: Train }
  | { type: 'item'; data: Item }
  | { type: 'run'; data: Run }
  | { type: 'pull_request'; data: PullRequest }
  | { type: 'pipelines'; data: { projectId: string | null } }
  /** Something about the steps before requirements are split; read it again. */
  | { type: 'batch'; data: { id: string } }
  | { type: 'needs_you'; data: NeedsYouItem }
  | { type: 'artifact'; data: Artifact }
  | { type: 'artifact_deleted'; data: { id: number; sessionId: string } }
  | { type: 'usage'; data: { sessionId: string; delta: UsageDelta; today?: InsightsToday } }
  | { type: 'limits'; data: AgentLimits }
  /** sessionId is null for the project's own checkout. Chats that share a checkout are told apart by state.path. */
  | { type: 'git'; data: { sessionId: string | null; projectId: string; state: GitState } }
  | { type: 'terminal'; data: TerminalOutputPayload }
  /** What Claude suggests to say next; null when that is over. */
  | { type: 'suggestion'; data: { sessionId: string; text: string | null } }
  | { type: 'tab'; data: ChatTab }
  | { type: 'tab_closed'; data: { id: string; sessionId: string } }
  /** A chat's connection to its machine broke or came back. Only the state of now; nothing of it is kept. */
  | { type: 'host_link'; data: { hostId: string; online: boolean } }
  | { type: 'heartbeat'; data: { ts: number } };

/**
 * Payload posted by official Claude Code Hooks to POST /api/hooks/claude.
 */
export interface ClaudeHookPayload {
  hook_event_name:
    | 'Notification'
    | 'PermissionRequest'
    | 'SubagentStart'
    | 'SubagentStop'
    | 'Stop'
    | 'PreToolUse'
    | 'PostToolUse'
    | string;
  session_id?: string;
  transcript_path?: string;
  cwd?: string;
  tool_name?: string;
  tool_input?: Record<string, unknown>;
  message?: string;
  title?: string;
  notification_type?: string;
  agent_id?: string;
  agent_type?: string;
  stop_hook_active?: boolean;
  [key: string]: unknown;
}
