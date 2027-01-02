import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { encodeClaudeProjectDir } from '@relay/shared';
import { ClaudeTranscriptParser, type TranscriptCallbacks } from '../transcript-parser.js';

export interface JsonlObserverCallbacks extends TranscriptCallbacks {
  onTranscriptOffset?: (offset: number) => void;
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
  private readonly pollIntervalMs: number;
  private readonly callbacks: JsonlObserverCallbacks;

  private filePath: string;
  private started = false;
  private stopped = false;
  private byteOffset = 0;
  private remainderBuf: Buffer = Buffer.alloc(0);

  private pollTimer: NodeJS.Timeout | null = null;
  private watcher: fs.FSWatcher | null = null;
  private reading: Promise<void> | null = null;
  private following: Promise<void> | null = null;

  private readonly parser: ClaudeTranscriptParser;

  constructor(options: JsonlObserverOptions, callbacks: JsonlObserverCallbacks) {
    this.pollIntervalMs = Math.max(20, options.pollIntervalMs ?? 400);
    this.callbacks = callbacks;
    this.parser = new ClaudeTranscriptParser({ sessionId: options.sessionId }, callbacks);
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
    return this.parser.activeSubagents;
  }

  get detectedCacheTtlSec(): number {
    return this.parser.detectedCacheTtlSec;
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

  /**
   * Reads what is new. Asked during a read, it reads once more after it, and
   * returns then: whoever stops the observer next has lost nothing. One more
   * only, so that reads slower than the polling do not keep it waiting for ever.
   */
  pollNow(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    if (!this.reading) {
      this.reading = this.readNewBytes().finally(() => { this.reading = null; });
      return this.reading;
    }
    this.following ??= this.reading.catch(() => {}).then(() => {
      this.following = null;
      return this.pollNow();
    });
    return this.following;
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
        this.parser.parseLine(lineStr);
      }
    }

    // Preserve trailing incomplete line at raw UTF-8 Buffer level
    this.remainderBuf =
      lineStart < combined.length ? Buffer.from(combined.subarray(lineStart)) : Buffer.alloc(0);
    if (lineStart > 0) this.callbacks.onTranscriptOffset?.(this.byteOffset - this.remainderBuf.length);
  }
}
