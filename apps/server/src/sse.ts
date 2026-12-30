import type { ServerResponse } from 'node:http';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { SseEnvelope } from '@relay/shared';

export const DEFAULT_SSE_HEARTBEAT_MS = 15_000;
export const DEFAULT_SSE_MAX_BUFFER_BYTES = 512 * 1024;
const MAX_CONSECUTIVE_DROPS = 10;

interface SseClient {
  id: number;
  res: ServerResponse;
  droppedCount: number;
}

export interface SseHubOptions {
  heartbeatMs?: number;
  maxBufferBytes?: number;
  isAllowedOrigin?: (origin: string) => boolean;
}

export class SseHub {
  private readonly clients = new Set<SseClient>();
  private readonly heartbeatMs: number;
  private readonly maxBufferBytes: number;
  private readonly isAllowedOrigin?: (origin: string) => boolean;
  private nextClientId = 1;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private totalDroppedFrames = 0;
  private readonly listeners = new Set<(envelope: SseEnvelope) => void>();

  constructor(options?: SseHubOptions) {
    this.heartbeatMs = options?.heartbeatMs ?? DEFAULT_SSE_HEARTBEAT_MS;
    this.maxBufferBytes = options?.maxBufferBytes ?? DEFAULT_SSE_MAX_BUFFER_BYTES;
    this.isAllowedOrigin = options?.isAllowedOrigin;
    this.startHeartbeat();
  }

  public get clientCount(): number {
    return this.clients.size;
  }

  public get droppedFrames(): number {
    return this.totalDroppedFrames;
  }

  public handleStream(req: FastifyRequest, reply: FastifyReply): void {
    const res = reply.raw;
    reply.hijack();

    const headers: Record<string, string> = {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    };

    const origin = req.headers.origin;
    if (typeof origin === 'string' && (!this.isAllowedOrigin || this.isAllowedOrigin(origin))) {
      headers['Access-Control-Allow-Origin'] = origin;
      headers['Vary'] = 'Origin';
    }

    res.writeHead(200, headers);
    res.flushHeaders?.();

    const client: SseClient = {
      id: this.nextClientId++,
      res,
      droppedCount: 0,
    };
    this.clients.add(client);

    const cleanup = () => {
      this.clients.delete(client);
    };
    req.raw.on('close', cleanup);
    res.on('close', cleanup);
    res.on('error', cleanup);

    // Send an immediate heartbeat envelope so subscribers verify connectivity right away.
    this.writeToClient(client, this.formatFrame({ type: 'heartbeat', data: { ts: Date.now() } }));
  }

  /**
   * Attach a raw ServerResponse directly (useful for testing slow-client backpressure).
   */
  public attachRawClient(res: ServerResponse): () => void {
    const client: SseClient = {
      id: this.nextClientId++,
      res,
      droppedCount: 0,
    };
    this.clients.add(client);
    const cleanup = () => {
      this.clients.delete(client);
    };
    res.on('close', cleanup);
    res.on('error', cleanup);
    return cleanup;
  }

  /** Lets the server's own parts follow what happens, whether or not a browser is open. */
  public listen(listener: (envelope: SseEnvelope) => void): void {
    this.listeners.add(listener);
  }

  public broadcast(envelope: SseEnvelope): void {
    for (const listener of this.listeners) listener(envelope);
    if (this.clients.size === 0) return;
    const frame = this.formatFrame(envelope);
    for (const client of Array.from(this.clients)) {
      this.writeToClient(client, frame);
    }
  }

  public closeAll(): void {
    this.listeners.clear();
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    for (const client of Array.from(this.clients)) {
      try {
        if (!client.res.writableEnded && !client.res.destroyed) {
          client.res.end();
        }
      } catch {
        // Ignore teardown errors on already-closed sockets.
      }
      this.clients.delete(client);
    }
  }

  private formatFrame(envelope: SseEnvelope): string {
    return `data: ${JSON.stringify(envelope)}\n\n`;
  }

  private writeToClient(client: SseClient, frame: string): void {
    const { res } = client;
    if (res.writableEnded || res.destroyed) {
      this.clients.delete(client);
      return;
    }
    // Slow-client backpressure guard: drop frame if output buffer exceeds 512 KiB.
    if (res.writableLength > this.maxBufferBytes) {
      client.droppedCount += 1;
      this.totalDroppedFrames += 1;
      if (client.droppedCount >= MAX_CONSECUTIVE_DROPS) {
        this.clients.delete(client);
        try {
          res.destroy();
        } catch {
          // ignore
        }
      }
      return;
    }

    client.droppedCount = 0;
    try {
      res.write(frame);
    } catch {
      this.clients.delete(client);
    }
  }

  private startHeartbeat(): void {
    if (this.heartbeatMs <= 0) return;
    this.heartbeatTimer = setInterval(() => {
      if (this.clients.size === 0) return;
      this.broadcast({ type: 'heartbeat', data: { ts: Date.now() } });
    }, this.heartbeatMs);
    this.heartbeatTimer.unref?.();
  }
}
