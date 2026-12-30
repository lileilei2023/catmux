import { taskNotice } from '../task-notification.js';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  CACHE_TTL_1H_SEC,
  CACHE_TTL_5M_SEC,
  type NewArtifactNotice,
  type NormalizedEvent,
  type SubagentEventPayload,
  type ThinkingEventPayload,
  type ToolResultEventPayload,
  type ToolUseEventPayload,
  type UsageDelta,
  type UsageEventPayload,
  encodeClaudeProjectDir,
} from '@relay/shared';

export interface JsonlObserverCallbacks {
  transcriptCursor?: { offset: number; through: number };
  onTranscriptOffset?: (offset: number) => void;
  onTurnEnd?: () => void;
  onEvent: (event: NormalizedEvent) => void;
  onUsage?: (usage: UsageDelta) => void;
  onArtifact?: (artifact: NewArtifactNotice) => void;
  onSubagentCount?: (activeSubagents: number) => void;
}

export interface JsonlObserverOptions {
  sessionId: string;
  cwd: string;
  claudeSessionId: string;
  /** Override `~/.claude/projects` root (primarily for tests). */
  claudeProjectsRoot?: string;
  /** Override exact JSONL transcript path directly. */
  transcriptPath?: string;
  /** Polling fallback interval in ms (also waits for file creation). Default 400ms. */
  pollIntervalMs?: number;
}

interface UsageSnapshot {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreateTokens: number;
  ephemeral1hTokens: number;
  ephemeral5mTokens: number;
}

const SUBAGENT_TOOL_NAMES = new Set(['Agent', 'Task', 'dispatch_agent']);
const CREATE_ARTIFACT_TOOLS = new Set(['Write']);
const EDIT_ARTIFACT_TOOLS = new Set(['Edit', 'MultiEdit', 'NotebookEdit']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function asNonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function asNonNegNumber(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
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

export function resolveClaudeTranscriptPath(
  cwd: string,
  claudeSessionId: string,
  claudeProjectsRoot = path.join(os.homedir(), '.claude', 'projects'),
): string {
  return path.join(
    claudeProjectsRoot,
    encodeClaudeProjectDir(cwd),
    `${claudeSessionId}.jsonl`,
  );
}

/**
 * Pure 0-Token, read-only incremental observer for native Claude Code JSONL transcripts.
 * Tracks byte offset with UTF-8 Buffer-level line framing so multi-byte characters split
 * across writes are never corrupted.
 */
export class JsonlSessionObserver {
  private readonly sessionId: string;
  private readonly pollIntervalMs: number;
  private readonly callbacks: JsonlObserverCallbacks;

  private filePath: string;
  private started = false;
  private stopped = false;
  private byteOffset = 0;
  private remainderBuf: Buffer = Buffer.alloc(0);

  private pollTimer: NodeJS.Timeout | null = null;
  private watcher: fs.FSWatcher | null = null;
  private reading = false;
  private pendingRead = false;

  // Deterministic 0-Token tracking state
  private readonly seenToolUseIds = new Set<string>();
  private readonly seenToolResultIds = new Set<string>();
  private readonly seenArtifactToolUseIds = new Set<string>();
  private readonly toolNameById = new Map<string, string>();
  private readonly activeSubagentToolIds = new Set<string>();
  private readonly subagentMetaById = new Map<
    string,
    { agentType?: string; description?: string }
  >();
  private readonly usageByMessageId = new Map<string, UsageSnapshot>();
  private lastDetectedCacheTtlSec: number = CACHE_TTL_5M_SEC;

  constructor(options: JsonlObserverOptions, callbacks: JsonlObserverCallbacks) {
    this.sessionId = options.sessionId;
    this.pollIntervalMs = Math.max(20, options.pollIntervalMs ?? 400);
    this.callbacks = callbacks;
    this.byteOffset = callbacks.transcriptCursor?.offset ?? 0;
    this.filePath =
      options.transcriptPath ??
      resolveClaudeTranscriptPath(
        options.cwd,
        options.claudeSessionId,
        options.claudeProjectsRoot,
      );
  }

  get transcriptPath(): string {
    return this.filePath;
  }

  get currentByteOffset(): number {
    return this.byteOffset;
  }

  get activeSubagentsCount(): number {
    return this.activeSubagentToolIds.size;
  }

  get detectedCacheTtlSec(): number {
    return this.lastDetectedCacheTtlSec;
  }

  /**
   * Allow updating the transcript path (e.g. when a forked Claude session reports its
   * newly generated session_id / transcript_path via an official Hook).
   * Only switches if the target differs and we have not already consumed another file.
   */
  retargetTranscriptPath(nextPath: string): void {
    if (!nextPath || nextPath === this.filePath) return;
    if (this.byteOffset > 0) return;
    this.detachWatcher();
    this.filePath = nextPath;
    if (this.started && !this.stopped) {
      void this.pollNow();
    }
  }

  start(): void {
    if (this.started || this.stopped) return;
    this.started = true;

    void this.pollNow();
    this.pollTimer = setInterval(() => {
      void this.pollNow();
    }, this.pollIntervalMs);
    this.pollTimer.unref?.();
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    this.detachWatcher();
  }

  async pollNow(): Promise<void> {
    if (this.stopped) return;
    if (this.reading) {
      this.pendingRead = true;
      return;
    }
    this.reading = true;
    try {
      do {
        this.pendingRead = false;
        await this.readNewBytes();
      } while (this.pendingRead && !this.stopped);
    } finally {
      this.reading = false;
    }
  }

  private detachWatcher(): void {
    if (this.watcher) {
      try {
        this.watcher.close();
      } catch {
        // ignore
      }
      this.watcher = null;
    }
  }

  private ensureWatcher(): void {
    if (this.watcher || this.stopped) return;
    try {
      this.watcher = fs.watch(this.filePath, () => {
        void this.pollNow();
      });
      this.watcher.on('error', () => {
        this.detachWatcher();
      });
    } catch {
      // Directory/file may not exist yet or fs.watch unsupported; polling fallback covers it.
      this.watcher = null;
    }
  }

  private async readNewBytes(): Promise<void> {
    let stat: fs.Stats;
    try {
      stat = await fsp.stat(this.filePath);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        this.detachWatcher();
        return;
      }
      return;
    }

    if (!stat.isFile()) return;
    this.ensureWatcher();

    // Handle rare file truncation/replacement cleanly
    if (stat.size < this.byteOffset) {
      this.byteOffset = 0;
      this.remainderBuf = Buffer.alloc(0);
    }

    const toRead = stat.size - this.byteOffset;
    if (toRead <= 0) return;

    const handle = await fsp.open(this.filePath, 'r');
    try {
      const chunk = Buffer.allocUnsafe(toRead);
      let offsetInChunk = 0;
      while (offsetInChunk < toRead) {
        const { bytesRead } = await handle.read(
          chunk,
          offsetInChunk,
          toRead - offsetInChunk,
          this.byteOffset + offsetInChunk,
        );
        if (bytesRead <= 0) break;
        offsetInChunk += bytesRead;
      }
      if (this.stopped || offsetInChunk === 0) return;

      this.byteOffset += offsetInChunk;
      const freshSlice =
        offsetInChunk === toRead ? chunk : chunk.subarray(0, offsetInChunk);
      this.ingestChunk(freshSlice);
    } finally {
      await handle.close();
    }
  }

  private ingestChunk(chunk: Buffer): void {
    const combined =
      this.remainderBuf.length > 0 ? Buffer.concat([this.remainderBuf, chunk]) : chunk;

    let lineStart = 0;
    while (lineStart < combined.length) {
      const newlineIdx = combined.indexOf(0x0a, lineStart); // '\n'
      if (newlineIdx === -1) break;

      const lineBuf = combined.subarray(lineStart, newlineIdx);
      lineStart = newlineIdx + 1;

      const lineStr = lineBuf.toString('utf8').replace(/\r$/, '').trim();
      if (lineStr.length > 0) {
        this.parseLine(lineStr);
      }
    }

    // Preserve trailing incomplete line at raw UTF-8 Buffer level
    this.remainderBuf =
      lineStart < combined.length ? Buffer.from(combined.subarray(lineStart)) : Buffer.alloc(0);
    if (lineStart > 0) this.callbacks.onTranscriptOffset?.(this.byteOffset - this.remainderBuf.length);
  }

  private parseLine(line: string): void {
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      return;
    }
    if (!isRecord(raw)) return;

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
      this.callbacks.onEvent({
        kind: 'user',
        parentToolUseId,
        payload: { text: raw.content },
        createdAt,
      });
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
    },
  ): void {
    if (typeof content === 'string') {
      if (content.length === 0) return;
      if (ctx.role === 'user') {
        this.callbacks.onEvent({
          kind: 'user',
          parentToolUseId: ctx.parentToolUseId,
          payload: { text: content },
          createdAt: ctx.createdAt,
        });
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
          this.callbacks.onEvent({
            kind: 'user',
            parentToolUseId: ctx.parentToolUseId,
            payload: { text },
            createdAt: ctx.createdAt,
          });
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
        this.handleToolUseBlock(item, ctx.parentToolUseId, ctx.createdAt);
      } else if (blockType === 'tool_result') {
        this.handleToolResultBlock(item, ctx.parentToolUseId, ctx.createdAt);
      }
    }
  }

  private handleToolUseBlock(
    block: Record<string, unknown>,
    parentToolUseId: string | null,
    createdAt: number,
  ): void {
    const toolUseId = asNonEmptyString(block.id) ?? '';
    const name = asNonEmptyString(block.name) ?? 'unknown';
    const input = isRecord(block.input) ? block.input : {};

    if (toolUseId) {
      if (this.seenToolUseIds.has(toolUseId)) return;
      this.seenToolUseIds.add(toolUseId);
      this.toolNameById.set(toolUseId, name);
    }

    const payload: ToolUseEventPayload = { toolUseId, name, input };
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

    const payload: ToolResultEventPayload = {
      toolUseId,
      name,
      content,
      isError: isError || undefined,
    };
    this.callbacks.onEvent({
      kind: 'tool_result',
      parentToolUseId,
      payload: payload as unknown as Record<string, unknown>,
      createdAt,
    });

    // Subagent lifecycle completion detection (0-Token)
    if (toolUseId && this.activeSubagentToolIds.has(toolUseId)) {
      this.activeSubagentToolIds.delete(toolUseId);
      const meta = this.subagentMetaById.get(toolUseId);
      const subPayload: SubagentEventPayload = {
        parentToolUseId: toolUseId,
        agentType: meta?.agentType,
        description: meta?.description,
        state: isError ? 'failed' : 'completed',
        summary: content ? content.slice(0, 240) : undefined,
      };
      this.callbacks.onEvent({
        kind: 'subagent',
        parentToolUseId: toolUseId,
        payload: subPayload as unknown as Record<string, unknown>,
        createdAt,
      });
      this.callbacks.onSubagentCount?.(this.activeSubagentToolIds.size);
    }
  }

  private maybeEmitArtifact(
    toolUseId: string,
    toolName: string,
    input: Record<string, unknown>,
  ): void {
    if (!this.callbacks.onArtifact) return;
    const isCreate = CREATE_ARTIFACT_TOOLS.has(toolName);
    const isEdit = EDIT_ARTIFACT_TOOLS.has(toolName);
    if (!isCreate && !isEdit) return;

    if (toolUseId && this.seenArtifactToolUseIds.has(toolUseId)) return;

    const filePath =
      asNonEmptyString(input.file_path) ??
      asNonEmptyString(input.notebook_path) ??
      asNonEmptyString(input.path);
    if (!filePath) return;

    if (toolUseId) this.seenArtifactToolUseIds.add(toolUseId);
    const basename = path.basename(filePath);
    this.callbacks.onArtifact({
      sessionId: this.sessionId,
      kind: isCreate ? 'file_create' : 'file_edit',
      pathOrRef: filePath,
      summary: isCreate ? `Create ${basename}` : `Edit ${basename}`,
      meta: {
        toolUseId: toolUseId || undefined,
        toolName,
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
    const cacheCreation = isRecord(usage.cache_creation) ? usage.cache_creation : null;
    const current: UsageSnapshot = {
      inputTokens: asNonNegNumber(usage.input_tokens),
      outputTokens: asNonNegNumber(usage.output_tokens),
      cacheReadTokens: asNonNegNumber(usage.cache_read_input_tokens),
      cacheCreateTokens: asNonNegNumber(usage.cache_creation_input_tokens),
      ephemeral1hTokens: cacheCreation
        ? asNonNegNumber(cacheCreation.ephemeral_1h_input_tokens)
        : 0,
      ephemeral5mTokens: cacheCreation
        ? asNonNegNumber(cacheCreation.ephemeral_5m_input_tokens)
        : 0,
    };

    // Deduplicate repeated usage snapshots for the same message.id while still capturing
    // positive streaming increments (e.g. final output_tokens larger than intermediate snapshot).
    let deltaSnapshot: UsageSnapshot = current;
    if (ctx.messageId) {
      const prev = this.usageByMessageId.get(ctx.messageId);
      if (prev) {
        deltaSnapshot = {
          inputTokens: Math.max(0, current.inputTokens - prev.inputTokens),
          outputTokens: Math.max(0, current.outputTokens - prev.outputTokens),
          cacheReadTokens: Math.max(0, current.cacheReadTokens - prev.cacheReadTokens),
          cacheCreateTokens: Math.max(0, current.cacheCreateTokens - prev.cacheCreateTokens),
          ephemeral1hTokens: Math.max(0, current.ephemeral1hTokens - prev.ephemeral1hTokens),
          ephemeral5mTokens: Math.max(0, current.ephemeral5mTokens - prev.ephemeral5mTokens),
        };
        const totalDelta =
          deltaSnapshot.inputTokens +
          deltaSnapshot.outputTokens +
          deltaSnapshot.cacheReadTokens +
          deltaSnapshot.cacheCreateTokens +
          deltaSnapshot.ephemeral1hTokens +
          deltaSnapshot.ephemeral5mTokens;
        if (totalDelta === 0) {
          return;
        }
        this.usageByMessageId.set(ctx.messageId, {
          inputTokens: Math.max(prev.inputTokens, current.inputTokens),
          outputTokens: Math.max(prev.outputTokens, current.outputTokens),
          cacheReadTokens: Math.max(prev.cacheReadTokens, current.cacheReadTokens),
          cacheCreateTokens: Math.max(prev.cacheCreateTokens, current.cacheCreateTokens),
          ephemeral1hTokens: Math.max(prev.ephemeral1hTokens, current.ephemeral1hTokens),
          ephemeral5mTokens: Math.max(prev.ephemeral5mTokens, current.ephemeral5mTokens),
        });
      } else {
        this.usageByMessageId.set(ctx.messageId, current);
      }
    }

    // Determine Cache TTL: ephemeral_1h_input_tokens > 0 => 3600s, else 300s (or keep detected TTL
    // when a pure cache-read turn carries no cache_creation breakdown).
    let cacheTtlSec: number;
    if (current.ephemeral1hTokens > 0) {
      cacheTtlSec = CACHE_TTL_1H_SEC;
      this.lastDetectedCacheTtlSec = CACHE_TTL_1H_SEC;
    } else if (current.ephemeral5mTokens > 0 || cacheCreation !== null) {
      cacheTtlSec = CACHE_TTL_5M_SEC;
      this.lastDetectedCacheTtlSec = CACHE_TTL_5M_SEC;
    } else {
      cacheTtlSec = this.lastDetectedCacheTtlSec;
    }

    const denom = current.inputTokens + current.cacheReadTokens + current.cacheCreateTokens;
    const cacheHitRate = denom > 0 ? Number((current.cacheReadTokens / denom).toFixed(4)) : 0;

    const delta: UsageDelta = {
      inputTokens: deltaSnapshot.inputTokens,
      cacheReadTokens: deltaSnapshot.cacheReadTokens,
      cacheCreateTokens: deltaSnapshot.cacheCreateTokens,
      outputTokens: deltaSnapshot.outputTokens,
      ephemeral1hTokens: deltaSnapshot.ephemeral1hTokens,
      ephemeral5mTokens: deltaSnapshot.ephemeral5mTokens,
      model: ctx.model,
      isSubagent: ctx.isSidechain,
    };

    this.callbacks.onUsage?.(delta);

    const usagePayload: UsageEventPayload = {
      usage: delta,
      cacheTtlSec,
      cacheHitRate,
    };
    this.callbacks.onEvent({
      kind: 'usage',
      parentToolUseId: ctx.parentToolUseId,
      payload: usagePayload as unknown as Record<string, unknown>,
      createdAt: ctx.createdAt,
    });
  }
}
