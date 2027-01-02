import { encodeClaudeProjectDir, type RemoteHost } from '@relay/shared';
import {
  type ExecFileFn,
  execRemoteCommand,
  shellQuoteRemotePath,
} from './ssh-control.js';
import { ClaudeTranscriptParser, type TranscriptCallbacks } from '../transcript-parser.js';

export interface RemoteJsonlObserverCallbacks extends TranscriptCallbacks {
  onTranscriptOffset?: (offset: number) => void;
  onPollError?: (error: Error, consecutiveErrors: number) => void;
}

export interface RemoteTailCommandContext {
  remotePath: string;
  byteOffset: number;
}

export type RemoteTailExecutor = (
  host: RemoteHost,
  remoteCommand: string,
  context: RemoteTailCommandContext,
) => Promise<{ stdout: Buffer | string; stderr?: string; exitCode: number }>;

export interface RemoteJsonlObserverOptions {
  sessionId: string;
  host: RemoteHost;
  cwd: string;
  claudeSessionId: string;
  /** Override remote `~/.claude/projects` root (default: '~/.claude/projects'). */
  remoteClaudeProjectsRoot?: string;
  /** Override exact remote JSONL transcript path directly. */
  remoteTranscriptPath?: string;
  /** Polling interval in ms (default: 1000). */
  pollIntervalMs?: number;
  /** Timeout per remote `tail -c` poll in ms (default: 8000). */
  commandTimeoutMs?: number;
  /** Optional local ssh binary override. */
  sshBinary?: string;
  /** Optional SSH ControlPath override. */
  controlPath?: string;
  /** Optional SSH ControlPath directory override. */
  controlDir?: string;
  /** Injectable remote command executor (primarily for tests). */
  execRemoteFn?: RemoteTailExecutor;
  /** Optional underlying execFileFn passed through to execRemoteCommand. */
  execFileFn?: ExecFileFn;
}

export function resolveRemoteClaudeTranscriptPath(
  cwd: string,
  claudeSessionId: string,
  remoteClaudeProjectsRoot = '~/.claude/projects',
): string {
  const root = remoteClaudeProjectsRoot.replace(/\/+$/, '') || '~/.claude/projects';
  return `${root}/${encodeClaudeProjectDir(cwd)}/${claudeSessionId}.jsonl`;
}

export function buildRemoteTailCommand(remotePath: string, byteOffset: number): string {
  const startByte = Math.max(0, Math.floor(byteOffset)) + 1;
  const quotedPath = shellQuoteRemotePath(remotePath);
  return `if [ -f ${quotedPath} ]; then tail -c +${startByte} ${quotedPath}; fi`;
}

/**
 * Pure 0-Token, read-only remote incremental observer for native Claude Code JSONL transcripts
 * over SSH ControlMaster (`tail -c +<offset+1>`).
 *
 * Preserves trailing partial lines at the raw UTF-8 Buffer level so multi-byte characters
 * (such as Chinese text) split across remote tail chunks are never corrupted, and emits the
 * exact same NormalizedEvents, 0-Token artifacts, subagent counts, cache TTL (1h/5m), and
 * message.id-deduplicated usage stats as local Engine A (`JsonlSessionObserver`).
 */
export class RemoteJsonlObserver {
  private readonly host: RemoteHost;
  private readonly pollIntervalMs: number;
  private readonly commandTimeoutMs: number;
  private readonly sshBinary?: string;
  private readonly controlPath?: string;
  private readonly controlDir?: string;
  private readonly execRemoteFn?: RemoteTailExecutor;
  private readonly execFileFn?: ExecFileFn;
  private readonly callbacks: RemoteJsonlObserverCallbacks;

  private remotePath: string;
  private started = false;
  private stopped = false;
  private byteOffset = 0;
  private remainderBuf: Buffer = Buffer.alloc(0);

  private pollTimer: NodeJS.Timeout | null = null;
  private reading: Promise<void> | null = null;
  private following: Promise<void> | null = null;
  private errorCount = 0;

  private readonly parser: ClaudeTranscriptParser;

  constructor(options: RemoteJsonlObserverOptions, callbacks: RemoteJsonlObserverCallbacks) {
    this.host = options.host;
    this.pollIntervalMs = Math.max(50, options.pollIntervalMs ?? 1000);
    this.commandTimeoutMs = Math.max(1000, options.commandTimeoutMs ?? 8000);
    this.sshBinary = options.sshBinary;
    this.controlPath = options.controlPath;
    this.controlDir = options.controlDir;
    this.execRemoteFn = options.execRemoteFn;
    this.execFileFn = options.execFileFn;
    this.callbacks = callbacks;
    this.parser = new ClaudeTranscriptParser({ sessionId: options.sessionId, remoteHostId: options.host.id }, callbacks);
    this.byteOffset = callbacks.transcriptCursor?.offset ?? 0;
    this.remotePath =
      options.remoteTranscriptPath ??
      resolveRemoteClaudeTranscriptPath(
        options.cwd,
        options.claudeSessionId,
        options.remoteClaudeProjectsRoot,
      );
  }

  get transcriptPath(): string {
    return this.remotePath;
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

  get consecutiveErrors(): number {
    return this.errorCount;
  }

  /**
   * Allow retargeting the remote transcript path (e.g. when a forked Claude session reports
   * its concrete session_id / transcript_path via an official Hook) before any bytes are consumed.
   */
  retargetTranscriptPath(nextPath: string): void {
    if (!nextPath || nextPath === this.remotePath) return;
    if (this.byteOffset > 0) return;
    this.remotePath = nextPath;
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
  }

  /**
   * Reads what is new. Asked during a read, it reads once more after it, and
   * returns then: whoever stops the observer next has lost nothing. One more
   * only, so that reads slower than the polling do not keep it waiting for ever.
   */
  pollNow(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    if (!this.reading) {
      this.reading = this.readRemoteBytes().finally(() => { this.reading = null; });
      return this.reading;
    }
    this.following ??= this.reading.catch(() => {}).then(() => {
      this.following = null;
      return this.pollNow();
    });
    return this.following;
  }

  private async readRemoteBytes(): Promise<void> {
    const command = buildRemoteTailCommand(this.remotePath, this.byteOffset);
    try {
      let chunkBuf: Buffer;
      let exitCode: number;
      let stderr = '';

      if (this.execRemoteFn) {
        const res = await this.execRemoteFn(this.host, command, {
          remotePath: this.remotePath,
          byteOffset: this.byteOffset,
        });
        chunkBuf = Buffer.isBuffer(res.stdout)
          ? res.stdout
          : Buffer.from(res.stdout ?? '', 'utf8');
        exitCode = res.exitCode;
        stderr = res.stderr ?? '';
      } else {
        const res = await execRemoteCommand(this.host, command, {
          timeoutMs: this.commandTimeoutMs,
          sshBinary: this.sshBinary,
          controlPath: this.controlPath,
          controlDir: this.controlDir,
          execFileFn: this.execFileFn,
        });
        chunkBuf = res.stdoutBuffer;
        exitCode = res.exitCode;
        stderr = res.stderr;
      }

      if (this.stopped) return;
      if (exitCode !== 0) {
        this.errorCount += 1;
        this.callbacks.onPollError?.(
          new Error(stderr.trim() || `Remote JSONL tail exited with code ${exitCode}`),
          this.errorCount,
        );
        return;
      }

      this.errorCount = 0;
      if (chunkBuf.length === 0) return;

      this.byteOffset += chunkBuf.length;
      this.ingestChunk(chunkBuf);
    } catch (err) {
      this.errorCount += 1;
      const error = err instanceof Error ? err : new Error(String(err));
      this.callbacks.onPollError?.(error, this.errorCount);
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
