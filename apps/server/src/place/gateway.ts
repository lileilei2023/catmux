// What answers on this computer while Saidone runs on another one: the page itself,
// and everything else handed on through SSH. No port is opened to the network.

import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import net from 'node:net';
import path from 'node:path';
import type { RemoteHost } from '@relay/shared';
import { Previews } from '../preview.js';
import { ensureControlDir, buildSshBaseArgs, formatSshDestination, type ExecRemoteCommandOptions } from '../runners/remote/ssh-control.js';

const RETRY_MS = [500, 1000, 2000, 4000, 8000];
const LOOK_MS = 5000;

/** One connection of its own, so that its end is noticed and nothing else hangs on it. */
export class Tunnel {
  readonly socket: string;
  up = false;
  note: string | null = '正在连接';
  private child: ChildProcess | null = null;
  private timer: NodeJS.Timeout | null = null;
  private tries = 0;
  private closed = false;
  private misses = 0;

  constructor(
    private readonly host: RemoteHost,
    private readonly port: number,
    private readonly ssh: ExecRemoteCommandOptions,
    /** Each time the connection stands: makes sure Saidone runs there. */
    private readonly arrived: () => Promise<void>,
  ) {
    this.socket = path.join(ensureControlDir(ssh.controlDir), `place-${process.pid}`);
  }

  open(): void {
    if (this.closed) return;
    fs.rmSync(this.socket, { force: true });
    const args = buildSshBaseArgs(this.host, { ...this.ssh, controlPath: 'none', interactivePty: false, batchMode: true })
      .map((a) => (a === 'ControlMaster=auto' ? 'ControlMaster=no' : a.startsWith('ControlPersist=') ? 'ControlPersist=no' : a === 'ServerAliveInterval=15' ? 'ServerAliveInterval=5' : a));
    const child = spawn(this.ssh.sshBinary ?? 'ssh', [...args, '-o', 'ExitOnForwardFailure=yes', '-N', '-L', `${this.socket}:127.0.0.1:${this.port}`, formatSshDestination(this.host)], { stdio: ['ignore', 'ignore', 'pipe'] });
    this.child = child;
    let said = '';
    child.stderr!.on('data', (d: Buffer) => { said = (said + d.toString()).slice(-2000); });
    child.on('error', (err) => { said = err.message; this.lost(child, said); });
    child.on('close', () => this.lost(child, said));
    void this.watch(child);
  }

  private lost(child: ChildProcess, said: string): void {
    if (this.child !== child) return;
    this.child = null;
    this.up = false;
    this.note = said.trim().split('\n').at(-1)?.slice(0, 300) || '连接断开了';
    if (this.closed) return;
    this.timer = setTimeout(() => this.open(), RETRY_MS[Math.min(this.tries, RETRY_MS.length - 1)]);
    this.tries += 1;
  }

  private async watch(child: ChildProcess): Promise<void> {
    const alive = () => this.child === child && !this.closed;
    while (alive() && !fs.existsSync(this.socket)) await pause(100);
    while (alive()) {
      if (await this.ask()) {
        this.misses = 0;
        this.tries = 0;
        if (!this.up) {
          // Also when it ran all along: this computer may have been updated meanwhile.
          try { await this.arrived(); if (alive()) { this.up = true; this.note = null; } } catch (err) { this.note = (err as Error).message; }
        }
      } else if (++this.misses >= 2 || !this.up) {
        this.up = false;
        this.note = '已经连上，正在等那边的 Saidone';
        try { await this.arrived(); continue; } catch (err) { if (alive()) this.note = (err as Error).message; }
      }
      if (alive()) await pause(this.up ? LOOK_MS : 1500);
    }
  }

  private ask(): Promise<boolean> {
    return new Promise((resolve) => {
      const req = http.get({ socketPath: this.socket, path: '/api/health', headers: { host: '127.0.0.1' }, timeout: 8000, agent: false }, (res) => { res.resume(); resolve(res.statusCode === 200); });
      req.on('timeout', () => req.destroy());
      req.on('error', () => resolve(false));
    });
  }

  close(): void {
    this.closed = true;
    this.up = false;
    if (this.timer) clearTimeout(this.timer);
    this.child?.kill();
    this.child = null;
    fs.rmSync(this.socket, { force: true });
  }
}

const pause = (ms: number) => new Promise<void>((r) => { setTimeout(r, ms).unref(); });

const say = (res: ServerResponse, code: number, body: object): void => {
  if (res.headersSent) return void res.destroy();
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(body));
};

export interface GatewayOptions {
  port: number;
  /** null while a switch is under way. */
  tunnel: () => Tunnel | null;
  why: () => string;
  health: () => object;
  /** Saidone's own rules about who may ask. Answers for itself when it says no. */
  refused: (req: IncomingMessage) => string | null;
  /** /api/place, which is about this computer. */
  place: (req: IncomingMessage, res: ServerResponse) => void;
  page: (req: IncomingMessage, res: ServerResponse) => void;
}

export async function startGateway(o: GatewayOptions): Promise<{ close: () => Promise<void> }> {
  const sockets = new Set<net.Socket>();
  const server = http.createServer((req, res) => {
    const url = req.url ?? '/';
    const preview = Previews.tabOf(req.headers.host) !== null;
    if (!preview) {
      const no = o.refused(req);
      if (no) return say(res, 403, { error: no });
      if (/^\/api\/place(?:[/?]|$)/.test(url)) return o.place(req, res);
      if (!/^\/api(?:[/?]|$)/.test(url)) return o.page(req, res);
    }
    const tunnel = o.tunnel();
    if (!tunnel?.up) {
      if (url.split('?')[0] === '/api/health') return say(res, 200, o.health());
      return say(res, 503, { error: o.why(), code: 'place_away' });
    }
    const up = http.request({ socketPath: tunnel.socket, method: req.method, path: url, headers: { ...req.headers, 'x-forwarded-for': '127.0.0.1' }, agent: false }, (answer) => {
      res.writeHead(answer.statusCode ?? 502, answer.headers);
      answer.pipe(res);
      answer.on('error', () => res.destroy());
    });
    up.on('error', () => say(res, 503, { error: o.why(), code: 'place_away' }));
    res.on('close', () => up.destroy());
    req.pipe(up);
  });
  server.requestTimeout = 0;
  server.keepAliveTimeout = 72_000;
  server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
  server.on('upgrade', (req, socket, head) => {
    const tunnel = o.tunnel();
    if (!tunnel?.up || Previews.tabOf(req.headers.host) === null) return void socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    const up = net.connect(tunnel.socket, () => {
      const lines = [`${req.method} ${req.url} HTTP/1.1`];
      for (let i = 0; i < req.rawHeaders.length; i += 2) lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
      up.write(`${lines.join('\r\n')}\r\n\r\n`);
      if (head.length) up.write(head);
      up.pipe(socket).pipe(up);
    });
    up.on('error', () => socket.destroy());
    socket.on('error', () => up.destroy());
  });
  await listen(server, o.port);
  return { close: () => new Promise((resolve) => { server.close(() => resolve()); for (const s of sockets) s.destroy(); }) };
}

/** The one before may still be letting go of the port. */
async function listen(server: http.Server, port: number): Promise<void> {
  for (let i = 0; ; i += 1) {
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, '127.0.0.1', () => { server.off('error', reject); resolve(); });
      });
      return;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EADDRINUSE' || i >= 20) throw err;
      await pause(150);
    }
  }
}
