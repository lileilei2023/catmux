// Turns the lines of a Claude Code transcript into Relay events. The local and
// the SSH observer differ only in how they read bytes; both feed this parser.

import path from 'node:path';
import {
  CACHE_TTL_1H_SEC,
  CACHE_TTL_5M_SEC,
  type RunnerCallbacks,
  type SubagentEventPayload,
  type ThinkingEventPayload,
  type ToolResultEventPayload,
  type ToolUseEventPayload,
  type UsageEventPayload,
} from '@relay/shared';
import { readUsage, UsageMeter } from '../usage/meter.js';
import { internalNotice, readInternalText } from './internal-text.js';
import { readTaskNotice, taskNotice } from './task-notification.js';
import { transcriptImageBlocks } from '../routes/transcript-images.js';

export const SUBAGENT_TOOL_NAMES = new Set(['Agent', 'Task', 'dispatch_agent']);
export const EDIT_TOOL_NAMES = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);

export type TranscriptCallbacks = Pick<RunnerCallbacks,
  'transcriptCursor' | 'onEvent' | 'onArtifact' | 'onSubagentCount' | 'onTaskNotice'> &
  Partial<Pick<RunnerCallbacks, 'onUsage'>> & { onTurnEnd?: () => void };

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function asNonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function extractTimestampMs(obj: Record<string, unknown>): number {
  const ts = obj.timestamp;
  if (typeof ts === 'number' && Number.isFinite(ts)) {
    return ts;
  }
  if (typeof ts === 'string' && ts.length > 0) {
    const parsed = Date.parse(ts);
    if (!Number.isNaN(parsed)) return parsed;
  }
  return Date.now();
}

function stringifyToolResultContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const item of content) {
      if (isRecord(item) && item.type === 'image') continue;
      if (typeof item === 'string') {
        parts.push(item);
      } else if (isRecord(item) && typeof item.text === 'string') {
        parts.push(item.text);
      } else {
        try {
          parts.push(JSON.stringify(item));
        } catch {
          // ignore unserializable fragments
        }
      }
    }
    return parts.join('\n');
  }
  if (content === null || content === undefined) return '';
  try {
    return JSON.stringify(content);
  } catch {
    return String(content);
  }
}

/** A background launch answers at once; that is not the end of the subagent. */
function launchedAgentId(result: unknown, text: string): string | null {
  if (isRecord(result) && result.status === 'async_launched') return asNonEmptyString(result.agentId) ?? '';
  return /^Async agent launched/.test(text) ? text.match(/agentId: *([\w-]+)/)?.[1] ?? '' : null;
}

export class ClaudeTranscriptParser {
  private readonly seenToolUseIds = new Set<string>();
  private readonly seenToolResultIds = new Set<string>();
  private readonly seenArtifactToolUseIds = new Set<string>();
  private readonly toolNameById = new Map<string, string>();
  private readonly activeSubagentToolIds = new Set<string>();
  private readonly subagentMetaById = new Map<string, { agentType?: string; description?: string }>();
  private readonly meter: UsageMeter;
  private cacheTtlSec: number = CACHE_TTL_5M_SEC;

  constructor(
    private readonly ids: { sessionId: string; remoteHostId?: string },
    private readonly callbacks: TranscriptCallbacks,
  ) {
    this.meter = new UsageMeter(callbacks.transcriptCursor?.lastUsage);
  }

  get activeSubagents(): number {
    return this.activeSubagentToolIds.size;
  }

  get detectedCacheTtlSec(): number {
    return this.cacheTtlSec;
  }

  parseLine(line: string): void {
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      return;
    }
    if (!isRecord(raw)) return;

    // Notifications that arrive in the middle of a turn are only written here.
    if (raw.type === 'queue-operation') {
      if (raw.operation === 'enqueue' && typeof raw.content === 'string') this.handleTaskNotice(raw.content, raw);
      return;
    }

    // Claude also writes API request snapshots with a nested message. Those
    // contain system instructions, memory and copies of the user's prompt.
    if (raw.isMeta === true || (raw.type !== 'assistant' && raw.type !== 'user')) return;
    const createdAt = extractTimestampMs(raw);
    if (createdAt <= (this.callbacks.transcriptCursor?.through ?? 0)) return;
    const parentToolUseId =
      asNonEmptyString(raw.parentToolUseID) ?? asNonEmptyString(raw.parent_tool_use_id);
    const isSidechain =
      raw.isSidechain === true || raw.is_sidechain === true || parentToolUseId !== null;

    const message = isRecord(raw.message) ? raw.message : null;
    const rawType = asNonEmptyString(raw.type);
    const role = asNonEmptyString(message?.role) ?? rawType;

    if (role !== rawType) return;
    if (role === 'user' && (raw.turnOrigin === 'task_notification' ||
        (isRecord(raw.origin) && raw.origin.kind === 'task-notification'))) {
      const content = message?.content ?? raw.content;
      const text = typeof content === 'string' ? content : Array.isArray(content)
        ? content.filter(isRecord).map(block => block.text).join('') : '';
      this.handleTaskNotice(text, raw);
      this.callbacks.onEvent({ kind: 'system', payload: taskNotice(text), createdAt });
      return;
    }
    if (message) {
      const messageId = asNonEmptyString(message.id) ?? undefined;
      const stopReason =
        message.stop_reason === null || typeof message.stop_reason === 'string'
          ? (message.stop_reason as string | null)
          : undefined;
      const model = asNonEmptyString(message.model) ?? undefined;

      this.processMessageContent(message.content, {
        role,
        parentToolUseId,
        createdAt,
        messageId,
        stopReason,
        model,
        result: raw.toolUseResult,
        isSummary: raw.isCompactSummary === true,
        isHuman: isRecord(raw.origin) && raw.origin.kind === 'human',
      });

      if (isRecord(message.usage)) {
        this.processUsage(message.usage, {
          messageId,
          model,
          parentToolUseId,
          isSidechain,
          createdAt,
        });
      }
      if (!isSidechain && role === 'assistant' && stopReason && stopReason !== 'tool_use' && stopReason !== 'pause_turn') {
        this.callbacks.onTurnEnd?.();
      }
    } else if (rawType === 'user' && typeof raw.content === 'string' && raw.content.length > 0) {
      this.emitUserText(raw.content, { parentToolUseId, createdAt });
    }
  }

  /** What the user said, or what Claude Code only stored as if the user had said it. */
  private emitUserText(
    text: string,
    ctx: { parentToolUseId: string | null; createdAt: number; isSummary?: boolean; isHuman?: boolean },
  ): void {
    const { parentToolUseId, createdAt } = ctx;
    const internal = ctx.isSummary ? { kind: 'summary' as const, text } : readInternalText(text);
    if (internal?.kind === 'command') {
      this.callbacks.onEvent({ kind: 'user', parentToolUseId, payload: { text: internal.text }, createdAt });
    } else if (internal && (ctx.isSummary || !ctx.isHuman)) {
      const payload = internalNotice(internal);
      if (payload) this.callbacks.onEvent({ kind: 'system', parentToolUseId, payload, createdAt });
    } else {
      this.callbacks.onEvent({ kind: 'user', parentToolUseId, payload: { text }, createdAt });
    }
  }

  private processMessageContent(
    content: unknown,
    ctx: {
      role: string | null;
      parentToolUseId: string | null;
      createdAt: number;
      messageId?: string;
      stopReason?: string | null;
      model?: string;
      /** What the tool returned, before it was turned into text for Claude. */
      result?: unknown;
      isSummary?: boolean;
      /** Claude Code itself marked the row as typed by a person. */
      isHuman?: boolean;
    },
  ): void {
    if (typeof content === 'string') {
      if (content.length === 0) return;
      if (ctx.role === 'user') {
        this.emitUserText(content, ctx);
      } else if (ctx.role === 'assistant') {
        this.callbacks.onEvent({
          kind: 'assistant',
          parentToolUseId: ctx.parentToolUseId,
          payload: {
            text: content,
            messageId: ctx.messageId,
            stopReason: ctx.stopReason,
            model: ctx.model,
          },
          createdAt: ctx.createdAt,
        });
      }
      return;
    }

    if (!Array.isArray(content)) return;

    for (const item of content) {
      if (!isRecord(item)) continue;
      const blockType = asNonEmptyString(item.type);

      if (blockType === 'text') {
        const text = typeof item.text === 'string' ? item.text : '';
        if (!text) continue;
        if (ctx.role === 'user') {
          this.emitUserText(text, ctx);
        } else {
          this.callbacks.onEvent({
            kind: 'assistant',
            parentToolUseId: ctx.parentToolUseId,
            payload: {
              text,
              messageId: ctx.messageId,
              stopReason: ctx.stopReason,
              model: ctx.model,
            },
            createdAt: ctx.createdAt,
          });
        }
      } else if (blockType === 'thinking') {
        const thinking =
          typeof item.thinking === 'string'
            ? item.thinking
            : typeof item.text === 'string'
              ? item.text
              : '';
        if (!thinking) continue;
        const payload: ThinkingEventPayload = {
          thinking,
          summary: asNonEmptyString(item.summary) ?? undefined,
        };
        this.callbacks.onEvent({
          kind: 'thinking',
          parentToolUseId: ctx.parentToolUseId,
          payload: payload as unknown as Record<string, unknown>,
          createdAt: ctx.createdAt,
        });
      } else if (blockType === 'tool_use') {
        this.handleToolUseBlock(item, ctx.parentToolUseId, ctx.createdAt, ctx.messageId);
      } else if (blockType === 'tool_result') {
        this.handleToolResultBlock(item, ctx.parentToolUseId, ctx.createdAt, ctx.result);
      }
    }
  }

  private handleToolUseBlock(
    block: Record<string, unknown>,
    parentToolUseId: string | null,
    createdAt: number,
    messageId?: string,
  ): void {
    const toolUseId = asNonEmptyString(block.id) ?? '';
    const name = asNonEmptyString(block.name) ?? 'unknown';
    const input = isRecord(block.input) ? block.input : {};

    if (toolUseId) {
      if (this.seenToolUseIds.has(toolUseId)) return;
      this.seenToolUseIds.add(toolUseId);
      this.toolNameById.set(toolUseId, name);
    }

    const payload: ToolUseEventPayload = { toolUseId, name, input, messageId };
    this.callbacks.onEvent({
      kind: 'tool_use',
      parentToolUseId,
      payload: payload as unknown as Record<string, unknown>,
      createdAt,
    });

    // Subagent lifecycle start detection (0-Token)
    if (SUBAGENT_TOOL_NAMES.has(name) && toolUseId) {
      const agentType =
        asNonEmptyString(input.subagent_type) ??
        asNonEmptyString(input.agent_type) ??
        name;
      const description =
        asNonEmptyString(input.description) ?? asNonEmptyString(input.prompt)?.slice(0, 120) ?? undefined;
      this.activeSubagentToolIds.add(toolUseId);
      this.subagentMetaById.set(toolUseId, { agentType, description });

      const subPayload: SubagentEventPayload = {
        parentToolUseId: toolUseId,
        agentType,
        description,
        state: 'started',
      };
      this.callbacks.onEvent({
        kind: 'subagent',
        parentToolUseId: toolUseId,
        payload: subPayload as unknown as Record<string, unknown>,
        createdAt,
      });
      this.callbacks.onSubagentCount?.(this.activeSubagentToolIds.size);
    }

    // 0-Token artifact extraction for Write / Edit / MultiEdit / NotebookEdit
    this.maybeEmitArtifact(toolUseId, name, input);
  }

  private handleToolResultBlock(
    block: Record<string, unknown>,
    parentToolUseId: string | null,
    createdAt: number,
    result: unknown,
  ): void {
    const toolUseId =
      asNonEmptyString(block.tool_use_id) ?? asNonEmptyString(block.toolUseId) ?? '';
    if (toolUseId) {
      if (this.seenToolResultIds.has(toolUseId)) return;
      this.seenToolResultIds.add(toolUseId);
    }

    const content = stringifyToolResultContent(block.content);
    const isError = block.is_error === true || block.isError === true;
    const name = toolUseId ? this.toolNameById.get(toolUseId) : undefined;

    const images = transcriptImageBlocks(block.content);
    const payload: ToolResultEventPayload = {
      toolUseId,
      name,
      content,
      ...(images.length ? { images } : {}),
      isError: isError || undefined,
    };
    this.callbacks.onEvent({
      kind: 'tool_result',
      parentToolUseId,
      payload: payload as unknown as Record<string, unknown>,
      createdAt,
    });

    if (!toolUseId || !this.activeSubagentToolIds.has(toolUseId)) return;
    const agentId = isError ? null : launchedAgentId(result, content);
    if (agentId === null) {
      const name = isRecord(result) ? asNonEmptyString(result.agentId) : null;
      this.endSubagent(toolUseId, isError ? 'failed' : 'completed', content, createdAt, name);
      return;
    }
    const subPayload: SubagentEventPayload = {
      ...this.subagentMetaById.get(toolUseId),
      parentToolUseId: toolUseId, agentId: agentId || undefined, state: 'progress',
    };
    this.callbacks.onEvent({
      kind: 'subagent', parentToolUseId: toolUseId,
      payload: subPayload as unknown as Record<string, unknown>, createdAt,
    });
  }

  private endSubagent(
    toolUseId: string, state: 'completed' | 'failed', summary: string, createdAt: number, agentId?: string | null,
  ): void {
    if (!this.activeSubagentToolIds.delete(toolUseId)) return;
    const subPayload: SubagentEventPayload = {
      ...this.subagentMetaById.get(toolUseId),
      parentToolUseId: toolUseId, agentId: agentId ?? undefined, state, summary: summary.slice(0, 240) || undefined,
    };
    this.callbacks.onEvent({
      kind: 'subagent', parentToolUseId: toolUseId,
      payload: subPayload as unknown as Record<string, unknown>, createdAt,
    });
    this.callbacks.onSubagentCount?.(this.activeSubagentToolIds.size);
  }

  /** The same notice can be written twice; whoever listens treats it as a fact, not as news. */
  private handleTaskNotice(text: string, raw: Record<string, unknown>): void {
    const at = extractTimestampMs(raw);
    if (at <= (this.callbacks.transcriptCursor?.through ?? 0)) return;
    const notice = readTaskNotice(text, at);
    if (!notice) return;
    if (notice.toolUseId) {
      this.endSubagent(notice.toolUseId, notice.status === 'completed' ? 'completed' : 'failed', notice.result ?? '', at, notice.taskId);
    }
    this.callbacks.onTaskNotice?.(notice);
  }

  private maybeEmitArtifact(
    toolUseId: string,
    toolName: string,
    input: Record<string, unknown>,
  ): void {
    if (!this.callbacks.onArtifact) return;
    if (!EDIT_TOOL_NAMES.has(toolName)) return;
    const isCreate = toolName === 'Write';

    if (toolUseId && this.seenArtifactToolUseIds.has(toolUseId)) return;

    const filePath =
      asNonEmptyString(input.file_path) ??
      asNonEmptyString(input.notebook_path) ??
      asNonEmptyString(input.path);
    if (!filePath) return;

    if (toolUseId) this.seenArtifactToolUseIds.add(toolUseId);
    const basename = path.posix.basename(filePath);
    this.callbacks.onArtifact({
      sessionId: this.ids.sessionId,
      kind: isCreate ? 'file_create' : 'file_edit',
      pathOrRef: filePath,
      summary: isCreate ? `Create ${basename}` : `Edit ${basename}`,
      meta: {
        toolUseId: toolUseId || undefined,
        toolName,
        remoteHostId: this.ids.remoteHostId,
      },
    });
  }

  private processUsage(
    usage: Record<string, unknown>,
    ctx: {
      messageId?: string;
      model?: string;
      parentToolUseId: string | null;
      isSidechain: boolean;
      createdAt: number;
    },
  ): void {
    const t = readUsage(usage);
    // A pure cache read says nothing about the lifetime, so the last known one stays.
    if (t.cacheWrite1h > 0) this.cacheTtlSec = CACHE_TTL_1H_SEC;
    else if (t.cacheWrite5m > 0 || isRecord(usage.cache_creation)) this.cacheTtlSec = CACHE_TTL_5M_SEC;

    const delta = this.meter.add(ctx.messageId, ctx.model, t);
    if (!delta) return;
    delta.isSubagent = ctx.isSidechain;
    delta.at = ctx.createdAt;
    this.callbacks.onUsage?.(delta);

    const prompt = delta.contextTokens ?? 0;
    const payload: UsageEventPayload = {
      usage: delta,
      cacheTtlSec: this.cacheTtlSec,
      cacheHitRate: prompt > 0 ? Number((t.cacheRead / prompt).toFixed(4)) : 0,
    };
    this.callbacks.onEvent({
      kind: 'usage',
      parentToolUseId: ctx.parentToolUseId,
      payload: payload as unknown as Record<string, unknown>,
      createdAt: ctx.createdAt,
    });
  }
}
