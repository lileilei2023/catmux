// Runs Saidone here, or hands on to the one on another machine, and moves it
// between the two. At any moment at most one works on the chats: the other one has
// ended for certain before it starts, and place.json says which one it is.

import fs from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { ORIGIN_HOST_ID, type PlaceCheckResult, type PlaceInfo, type PlaceMode, type PlaceMove, type RemoteHost } from '@relay/shared';
import type { RelayAppHandle } from '../app.js';
import type { RelayDatabase } from '../db/database.js';
import type { ExecRemoteCommandOptions } from '../runners/remote/ssh-control.js';
import { backup, copySwapped, originHost } from './data.js';
import { startGateway, Tunnel } from './gateway.js';
import { dbFile, readPlace, sha256, writePlace, type PlaceState } from './state.js';
import { PlaceError, Target } from './target.js';

const QUIET_MS = 10 * 60_000;
const KEEP_BACKUPS = 3;

/** What must not be cut off half way: checks, pull requests, merges, releases. Writing code goes on by itself. */
export function unfinishedSteps(db: RelayDatabase): number {
  return Number((db.db.prepare("SELECT count(*) AS n FROM runs WHERE status = 'running' AND block IS NOT NULL AND block NOT IN ('develop', 'confirm')").get() as { n: number }).n);
}

export interface PlaceOptions {
  dbPath?: string;
  port: number;
  env: NodeJS.ProcessEnv;
  ssh?: ExecRemoteCommandOptions;
  /** Starts Saidone on this computer. */
  serve: (place: Place) => Promise<RelayAppHandle>;
  page: (req: IncomingMessage, res: ServerResponse) => void;
  refused: (req: IncomingMessage) => string | null;
  /** Saidone should run here and does not. */
  stuck?: (why: string) => void;
  /** For tests: another installation to send, settings for the one there, and how long to wait. */
  root?: string;
  targetEnv?: NodeJS.ProcessEnv;
  quietMs?: number;
}

export class PlaceRefusal extends Error {
  constructor(readonly statusCode: number, message: string) { super(message); }
}

const hostname = () => os.hostname().replace(/\.(local|lan|localdomain)$/i, '');
const userName = () => { try { return os.userInfo().username; } catch { return 'user'; } };
const textOf = (err: unknown) => (err instanceof Error ? err.message : String(err));
const pause = (ms: number) => new Promise<void>((r) => { setTimeout(r, ms); });

export class Place {
  readonly db: string;
  private state: PlaceState;
  private local: RelayAppHandle | null = null;
  private gateway: { close: () => Promise<void> } | null = null;
  private tunnel: Tunnel | null = null;
  private move: PlaceMove | null = null;
  private moving: Promise<void> | null = null;
  private readonly startedAt = Date.now();
  private closed = false;

  constructor(private readonly o: PlaceOptions) {
    this.db = dbFile(o.dbPath, o.env);
    this.state = readPlace(this.db);
  }

  /** The Saidone that runs here, if it does. */
  get here(): RelayAppHandle | null { return this.local; }

  async start(): Promise<void> {
    if (this.state.mode === 'light' && !this.state.starting) return this.openLocal();
    await this.openGateway();
    if (this.state.mode === 'resident') return this.connect();
    // This computer stopped in the middle of a switch. The one there may have started.
    this.begin('light', this.state.target!.name, ['确认那边已经停下', '在这边启动']);
    this.moving = this.work(async (next) => {
      for (;;) {
        if (this.closed) return;
        try { await this.target().stop(); break; } catch (err) { this.move!.error = textOf(err); await pause(5000); }
      }
      this.move!.error = null;
      writePlace(this.db, this.state = { mode: 'light' });
      next();
      await this.openLocal();
    });
  }

  async close(): Promise<void> {
    this.closed = true;
    this.tunnel?.close();
    await this.gateway?.close();
    await this.local?.close();
  }

  info(): PlaceInfo {
    const { mode, target } = this.state;
    return {
      mode, here: hostname(), move: this.move, can_move: true,
      device: mode === 'resident' && target ? { id: target.id, name: target.name } : null,
      link: mode === 'resident' ? { up: this.tunnel?.up ?? false, note: this.tunnel?.note ?? null } : null,
    };
  }

  // ---- Asked by the page ----

  async answer(method: string, url: string, body: unknown): Promise<{ code: number; body: object }> {
    try {
      const at = url.split('?')[0].replace(/\/$/, '');
      if (method === 'GET' && at === '/api/place') return { code: 200, body: this.info() };
      if (method === 'POST' && at === '/api/place/check') return { code: 200, body: await this.check(this.device(body)) };
      if (method === 'POST' && at === '/api/place/move') return { code: 202, body: this.startMove(body) };
      return { code: 404, body: { error: 'Not found' } };
    } catch (err) {
      return { code: err instanceof PlaceRefusal ? err.statusCode : 502, body: { error: textOf(err) } };
    }
  }

  private device(body: unknown): RemoteHost {
    if (this.state.mode === 'resident') throw new PlaceRefusal(409, 'Saidone 已经在常驻模式');
    const id = (body as { host_id?: unknown } | null)?.host_id;
    const host = typeof id === 'string' ? this.local?.db.getRemoteHost(id) : null;
    if (!host) throw new PlaceRefusal(404, '设备不存在');
    return host;
  }

  private target(host = this.state.target!): Target {
    return new Target(host, this.o.ssh, this.o.root, this.o.targetEnv);
  }

  private async check(host: RemoteHost): Promise<PlaceCheckResult> {
    const { db } = this.local!;
    const checks = await this.target(host).check(db.listRemoteHosts().filter((h) => h.id !== host.id));
    const own = db.listProjects().filter((p) => !p.remote_host_id);
    const busy = db.listSessions({}).filter((s) => !s.remote_host_id && !s.archived && (s.status === 'running' || s.status === 'needs_you'));
    if (busy.length) checks.push({ label: '这台电脑上的对话', state: 'stop', detail: `${busy.slice(0, 3).map((s) => `「${s.title}」`).join('、')}还在这台电脑上运行，等它结束或先停掉` });
    else if (own.length) checks.push({ label: '这台电脑上的项目', state: 'warn', detail: `${own.map((p) => `「${p.name}」`).join('、')}在这台电脑上，常驻模式下用不了，切回来就恢复` });
    return { checks, ok: checks.every((c) => c.state !== 'stop') };
  }

  private startMove(body: unknown): PlaceInfo {
    if (this.moving) throw new PlaceRefusal(409, '正在切换，请等它完成');
    const to = (body as { to?: unknown } | null)?.to;
    if (to === 'light') {
      if (this.state.mode === 'light') throw new PlaceRefusal(409, 'Saidone 已经在这台电脑上运行');
      if (!this.tunnel?.up) throw new PlaceRefusal(409, `现在连不上「${this.state.target!.name}」，数据在那边，连上以后才能切回来`);
      this.begin('light', this.state.target!.name, ['等手头的检查和合并做完', '停下那边的 Saidone', '取回数据', '在这边启动']);
      this.moving = this.work((next) => this.bringBack(next));
    } else if (to === 'resident') {
      const host = this.device(body);
      this.begin('resident', host.name, ['检查那台设备', '安装 Saidone', '等手头的检查和合并做完', '停下这边的 Saidone', '搬数据', '在那边启动']);
      this.moving = this.work((next) => this.sendAway(host, next));
    } else throw new PlaceRefusal(400, '要切到哪种模式？');
    return this.info();
  }

  // ---- Switching ----

  private begin(to: PlaceMode, device: string, labels: string[]): void {
    this.move = { to, device, steps: labels.map((label, i) => ({ label, state: i ? 'todo' : 'doing' })), error: null, done: false };
  }

  private async work(job: (next: () => void) => Promise<void>): Promise<void> {
    const move = this.move!;
    const next = () => {
      const i = move.steps.findIndex((s) => s.state === 'doing');
      if (i >= 0) move.steps[i].state = 'done';
      if (move.steps[i + 1]) move.steps[i + 1].state = 'doing';
    };
    // The answer that it has begun goes out first.
    await pause(50);
    try {
      await job(next);
      for (const s of move.steps) s.state = 'done';
    } catch (err) {
      for (const s of move.steps) if (s.state === 'doing') s.state = 'failed';
      move.error = textOf(err);
    } finally {
      move.done = true;
      this.moving = null;
    }
    // Neither here nor there: a fresh start is the way back.
    if (this.state.mode === 'light' && !this.local && !this.closed) this.o.stuck?.(move.error ?? '');
  }

  private async quiet(count: () => Promise<number>): Promise<void> {
    const until = Date.now() + (this.o.quietMs ?? QUIET_MS);
    while (await count() > 0) {
      if (Date.now() > until) throw new PlaceError('流水线一直在检查、合并或发布，没有切换。等它做完再试');
      await pause(500);
    }
  }

  private async sendAway(host: RemoteHost, next: () => void): Promise<void> {
    const target = this.target(host);
    const { checks, ok } = await this.check(host);
    if (!ok) throw new PlaceError(checks.filter((c) => c.state === 'stop').map((c) => c.detail).join('；'));
    next();
    await target.install();
    const port = await target.freePort(this.o.port);
    next();
    await this.quiet(async () => unfinishedSteps(this.local!.db));
    next();
    const copy = `${this.db}.move`;
    let sent = false;
    await this.closeLocal();
    try {
      await this.openGateway();
      next();
      copySwapped(this.db, copy, { becomesLocal: host.id, localBecomes: originHost(hostname(), userName()) });
      await target.sendData(copy, path.dirname(this.db), sha256(fs.readFileSync(copy)));
      next();
      // From here on it may be running there, also if this computer stops right now.
      writePlace(this.db, this.state = { mode: 'light', target: host, port, starting: true });
      sent = true;
      await target.start(port);
      writePlace(this.db, this.state = { mode: 'resident', target: host, port });
      this.connect();
    } catch (err) {
      if (sent) {
        for (let i = 0; ; i += 1) {
          try { await target.stop(); break; } catch (again) {
            // Without knowing that it ended there, starting here could do everything twice.
            this.move!.error = `${textOf(err)}。还在确认那边已经停下：${textOf(again)}`;
            if (this.closed) throw err;
            await pause(Math.min(10_000, 2000 * (i + 1)));
          }
        }
        writePlace(this.db, this.state = { mode: 'light' });
      }
      await this.openLocal();
      throw new PlaceError(`${textOf(err)}。没有切换，Saidone 还在这台电脑上运行`);
    } finally { for (const end of ['', '-wal', '-shm', '-journal']) fs.rmSync(copy + end, { force: true }); }
  }

  private async bringBack(next: () => void): Promise<void> {
    const host = this.state.target!;
    const target = this.target();
    const dir = path.dirname(this.db);
    await this.quiet(() => this.busyThere());
    next();
    const into = fs.mkdtempSync(path.join(dir, 'fetch-'));
    try {
      this.tunnel?.close();
      this.tunnel = null;
      await target.stop();
      next();
      await target.fetchData(into);
      const fresh = path.join(into, 'here.sqlite');
      copySwapped(path.join(into, 'relay.sqlite'), fresh, { becomesLocal: ORIGIN_HOST_ID, localBecomes: this.sameAsThere(host) });
      this.keepOld();
      for (const name of ['attachments', 'transcript-media']) {
        if (fs.existsSync(path.join(into, name))) fs.cpSync(path.join(into, name), path.join(dir, name), { recursive: true });
      }
      for (const end of ['-wal', '-shm']) fs.rmSync(this.db + end, { force: true });
      fs.renameSync(fresh, this.db);
      next();
      // Tried while place.json still says "there": if this fails, that one goes on.
      await this.openLocal();
      writePlace(this.db, this.state = { mode: 'light' });
    } catch (err) {
      await this.closeLocal();
      if (!this.gateway) await this.openGateway();
      this.connect();
      throw new PlaceError(`${textOf(err)}。没有切换，Saidone 还在「${host.name}」上运行`);
    } finally { fs.rmSync(into, { recursive: true, force: true }); }
  }

  /** The device under its own id again. */
  private sameAsThere(host: RemoteHost): RemoteHost {
    return { ...host, status: 'online', last_error: null, last_seen_at: Date.now(), updated_at: Date.now() };
  }

  /** What was here before it is replaced. The newest few are enough. */
  private keepOld(): void {
    if (!fs.existsSync(this.db)) return;
    const dir = path.dirname(this.db);
    const at = path.join(dir, `before-return-${new Date().toISOString().replace(/\D/g, '').slice(0, 14)}.sqlite`);
    backup(this.db, at);
    for (const f of fs.readdirSync(dir).filter((x) => /^before-return-\d{14}\.sqlite$/.test(x)).sort().slice(0, -KEEP_BACKUPS)) fs.rmSync(path.join(dir, f), { force: true });
  }

  private async busyThere(): Promise<number> {
    const { socket } = this.tunnel ?? {};
    if (!socket) throw new PlaceError('连接断开了');
    const { get } = await import('node:http');
    return new Promise((resolve, reject) => {
      const req = get({ socketPath: socket, path: '/api/place', headers: { host: '127.0.0.1' }, timeout: 10_000, agent: false }, (res) => {
        let body = '';
        res.setEncoding('utf8').on('data', (d: string) => { body += d; }).on('end', () => {
          try { resolve(Number((JSON.parse(body) as { unfinished?: number }).unfinished ?? 0)); } catch { reject(new PlaceError('那边的 Saidone 没有正常回答')); }
        });
      });
      req.on('timeout', () => req.destroy(new Error('没有回应')));
      req.on('error', (err) => reject(new PlaceError(`连不上那边的 Saidone：${err.message}`)));
    });
  }

  // ---- What answers on this computer ----

  private async openLocal(): Promise<void> {
    await this.gateway?.close();
    this.gateway = null;
    try { this.local = await this.o.serve(this); } catch (err) {
      if (this.move && !this.closed) await this.openGateway();
      throw err;
    }
  }

  private async closeLocal(): Promise<void> {
    const { local } = this;
    this.local = null;
    await local?.close();
  }

  private async openGateway(): Promise<void> {
    if (this.gateway) return;
    this.gateway = await startGateway({
      port: this.o.port,
      tunnel: () => this.tunnel,
      why: () => (this.moving ? 'Saidone 正在切换运行位置，稍等一下' : `连不上「${this.state.target?.name}」：${this.tunnel?.note ?? '没有回应'}`),
      health: () => ({ ok: true, version: '0.1.0', pid: process.pid, startedAt: this.startedAt, hostname: this.state.target?.name ?? hostname(), runners: [], hookEndpoint: '' }),
      refused: this.o.refused,
      page: this.o.page,
      place: (req, res) => {
        let text = '';
        req.setEncoding('utf8').on('data', (d: string) => { text += d; if (text.length > 10_000) req.destroy(); }).on('end', () => {
          let body: unknown = null;
          try { body = text ? JSON.parse(text) : null; } catch { /* refused below */ }
          void this.answer(req.method ?? 'GET', req.url ?? '', body).then((a) => {
            res.writeHead(a.code, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(a.body));
          });
        });
      },
    });
  }

  private connect(): void {
    const target = this.target();
    const port = this.state.port!;
    this.tunnel?.close();
    this.tunnel = new Tunnel(this.state.target!, port, this.o.ssh ?? {}, async () => {
      // Both run the same version; this one is the one that gets updated.
      if (await target.installed() !== target.describe().version) {
        await target.install();
        await target.stop();
      }
      await target.start(port);
    });
    this.tunnel.open();
  }
}
