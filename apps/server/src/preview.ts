// Web pages served on a chat's machine, shown in a tab of that chat.
//
// The page is not trusted. Each tab has an origin of its own, "p<id>.localhost" on
// Relay's own port, so nothing new listens anywhere and a tunnel to Relay carries
// previews as well. Requests to such a name end here and never reach Relay's
// routes; requests from it to Relay are refused there, see app.ts. What it leads to
// is one port of that machine's localhost, set by the user and not by the page.

import http, { type IncomingMessage, type OutgoingHttpHeaders, type ServerResponse } from 'node:http';
import net from 'node:net';
import path from 'node:path';
import type { Duplex } from 'node:stream';
import tls from 'node:tls';
import type { RemoteHost } from '@relay/shared';
import type { TabRow } from './db/tabs.js';
import type { RouteContext } from './routes/context.js';
import { closeLocalSocket, ensureControlDir, openLocalSocket } from './runners/remote/index.js';

/** Marks what comes out of a preview, so that no way leads from one back into a Relay. */
export const PREVIEW_HEADER = 'x-relay-preview';

const HOST = /^p([0-9a-f]{16})\.localhost(?::\d+)?$/i;
const LOOPBACK = /^(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\])$/i;
const HOP = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade']);
const DIAL_MS = 10_000;
const portOf = (url: URL) => Number(url.port) || (url.protocol === 'https:' ? 443 : 80);

class PreviewError extends Error {
  constructor(message: string, readonly detail = '', readonly status = 502) { super(message); }
}

interface Forward { port: number; file: string; host: RemoteHost; ready: Promise<string | null> }

const escape = (text: string) => text.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);

function errorPage(title: string, detail: string): string {
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>${escape(title)}</title>
<style>body{margin:0;display:grid;place-items:center;min-height:100vh;font:14px/1.7 -apple-system,"PingFang SC","Microsoft YaHei",sans-serif;color:#1f1e1d;background:#faf9f5}
main{max-width:460px;padding:24px;text-align:center}h1{font-size:17px;margin:0 0 6px}p{margin:0 0 16px;color:#73726c;overflow-wrap:anywhere}
button{font:inherit;padding:6px 18px;border:0;border-radius:9px;background:#d97757;color:#fff;cursor:pointer}</style>
<main><h1>${escape(title)}</h1><p>${escape(detail)}</p><button onclick="location.reload()">重试</button></main></html>`;
}

export class Previews {
  private readonly forwards = new Map<string, Forward>();
  private readonly sockets = new Map<string, Set<Duplex>>();

  constructor(private readonly ctx: RouteContext) {}

  /** The tab a request is for, by the name it was sent to. */
  static tabOf(host: string | undefined): string | null {
    const id = HOST.exec(host?.trim() ?? '')?.[1];
    return id ? `tab_${id.toLowerCase()}` : null;
  }

  async handle(tabId: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const { row, url } = this.target(tabId);
      const socket = await this.connect(row);
      if (res.destroyed) return void socket.destroy();
      let answered = false;
      const upstream = http.request({
        method: req.method, path: this.path(req), headers: this.requestHeaders(req, url), createConnection: () => socket,
      });
      upstream.on('response', (from) => {
        answered = true;
        try {
          res.writeHead(from.statusCode ?? 502, from.statusMessage, this.responseHeaders(from.headers, url));
          from.pipe(res);
          from.on('error', () => res.destroy());
        } catch (err) { this.fail(req, res, err); }
      });
      upstream.on('error', (err) => {
        if (answered) return void res.destroy();
        // Through ssh a closed port looks like a connection that ends at once.
        this.fail(req, res, row.remote_host_id ? this.notStarted(row) : err);
      });
      res.on('close', () => upstream.destroy());
      req.pipe(upstream);
    } catch (err) { this.fail(req, res, err); }
  }

  /** WebSockets, such as those that reload a page while it is being worked on. */
  async upgrade(tabId: string, req: IncomingMessage, client: Duplex, head: Buffer): Promise<void> {
    client.on('error', () => client.destroy());
    try {
      const { row, url } = this.target(tabId);
      const socket = await this.connect(row);
      if (client.destroyed) return void socket.destroy();
      const own = new Set(['host', 'origin', PREVIEW_HEADER]);
      const lines = [`${req.method} ${this.path(req)} HTTP/1.1`, `Host: ${url.host}`, `${PREVIEW_HEADER}: 1`];
      if (req.headers.origin) lines.push(`Origin: ${this.origin(req.headers.origin, url)}`);
      for (let i = 0; i < req.rawHeaders.length; i += 2) if (!own.has(req.rawHeaders[i]!.toLowerCase())) lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
      socket.write(`${lines.join('\r\n')}\r\n\r\n`);
      if (head.length) socket.write(head);
      socket.pipe(client).pipe(socket);
      client.on('close', () => socket.destroy());
      socket.on('close', () => client.destroy());
    } catch {
      client.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    }
  }

  /** Nothing of the tab stays open, neither pages that are loading nor the way through ssh. */
  async close(tabId: string): Promise<void> {
    for (const socket of this.sockets.get(tabId) ?? []) socket.destroy();
    this.sockets.delete(tabId);
    await this.closeForward(tabId);
  }

  async closeAll(): Promise<void> {
    await Promise.all([...new Set([...this.sockets.keys(), ...this.forwards.keys()])].map((id) => this.close(id).catch(() => {})));
  }

  // ---- The way to the service ----

  private target(tabId: string): { row: TabRow; url: URL; port: number } {
    const row = this.ctx.tabs.get(tabId);
    if (!row || row.kind !== 'browser') throw new PreviewError('这个预览已经关闭', '对应的标签关掉了。', 404);
    if (!row.url) throw new PreviewError('还没有地址', '在标签里输入端口或 localhost 地址。', 404);
    const url = new URL(row.url);
    return { row, url, port: portOf(url) };
  }

  private async connect(row: TabRow): Promise<Duplex> {
    const { port, url } = this.target(row.id);
    const host = row.remote_host_id ? this.ctx.db.getRemoteHost(row.remote_host_id) : null;
    if (row.remote_host_id && !host) throw new PreviewError('找不到这台机器', '它的设置已经删除。');
    let plain: net.Socket;
    if (!host) plain = await dial({ host: 'localhost', port }).catch(() => { throw this.notStarted(row); });
    else {
      const file = await this.forward(row.id, host, port);
      // The connection that carried the socket may be gone; the next one brings a new socket.
      plain = await dial({ path: file }).catch(async () => {
        await this.closeForward(row.id);
        return dial({ path: await this.forward(row.id, host, port) });
      }).catch((err) => { throw err instanceof PreviewError ? err : this.unreachable(host, String(err)); });
    }
    if (this.ctx.tabs.get(row.id)?.url !== row.url) { plain.destroy(); throw new PreviewError('这个预览已经关闭', '', 404); }
    const open = this.sockets.get(row.id) ?? new Set();
    this.sockets.set(row.id, open.add(plain));
    plain.on('close', () => open.delete(plain));
    if (url.protocol !== 'https:') return plain;
    // A certificate for localhost is self-made as a rule.
    const wrapped = tls.connect({ socket: plain, servername: 'localhost', rejectUnauthorized: false, ALPNProtocols: ['http/1.1'] });
    plain.on('close', () => wrapped.destroy());
    return wrapped;
  }

  private async forward(tabId: string, host: RemoteHost, port: number): Promise<string> {
    let now = this.forwards.get(tabId);
    if (now && (now.port !== port || now.host.id !== host.id)) {
      await this.closeForward(tabId);
      now = undefined;
    }
    if (!now) {
      const file = path.join(ensureControlDir(this.ctx.remoteSshOpts?.controlDir), `pv-${tabId.slice(4)}`);
      now = { port, file, host, ready: openLocalSocket(host, file, port, this.ctx.remoteSshOpts) };
      this.forwards.set(tabId, now);
    }
    const problem = await now.ready;
    if (problem === null) return now.file;
    if (this.forwards.get(tabId) === now) this.forwards.delete(tabId);
    throw this.unreachable(host, problem);
  }

  private async closeForward(tabId: string): Promise<void> {
    const now = this.forwards.get(tabId);
    this.forwards.delete(tabId);
    if (!now) return;
    await now.ready.catch(() => {});
    await closeLocalSocket(now.host, now.file, now.port, this.ctx.remoteSshOpts);
  }

  private notStarted(row: TabRow): PreviewError {
    const { port } = this.target(row.id);
    const host = row.remote_host_id ? this.ctx.db.getRemoteHost(row.remote_host_id) : null;
    return new PreviewError(`${host ? `「${host.name}」` : '本机'}的 localhost:${port} 没有回应`, '服务可能还没启动，或用了别的端口。启动后点重试。');
  }

  private unreachable(host: RemoteHost, said: string): PreviewError {
    return new PreviewError(`连不上「${host.name}」`, `SSH：${said.split('\n').at(-1)!.slice(0, 300)}`);
  }

  // ---- What goes through ----

  private path(req: IncomingMessage): string {
    const url = req.url ?? '/';
    return url.startsWith('/') ? url : `/${url.replace(/^[a-z]+:\/\/[^/]*\/?/i, '')}`;
  }

  /** The service sees itself on localhost, as it would in a browser on its own machine. */
  private origin(value: string, own: URL): string {
    try { return Previews.tabOf(new URL(value).host) ? own.origin : value; } catch { return value; }
  }

  private requestHeaders(req: IncomingMessage, url: URL): OutgoingHttpHeaders {
    const out: OutgoingHttpHeaders = {};
    for (const [name, value] of Object.entries(req.headers)) if (!HOP.has(name)) out[name] = value;
    out.host = url.host;
    out[PREVIEW_HEADER] = '1';
    if (req.headers.origin) out.origin = this.origin(req.headers.origin, url);
    if (req.headers.referer) {
      const at = /^[a-z]+:\/\/[^/]+/i.exec(req.headers.referer)?.[0] ?? '';
      out.referer = this.origin(at, url) + req.headers.referer.slice(at.length);
    }
    return out;
  }

  private responseHeaders(from: http.IncomingHttpHeaders, own: URL): OutgoingHttpHeaders {
    const out: OutgoingHttpHeaders = {};
    for (const [name, value] of Object.entries(from)) if (!HOP.has(name)) out[name] = value;
    // It is shown inside Relay, which the service cannot know about.
    delete out['x-frame-options'];
    const policy = from['content-security-policy'];
    if (policy) {
      const kept = String(policy).split(',').map((p) => p.split(';').filter((d) => !/^\s*frame-ancestors\b/i.test(d)).join(';')).filter((p) => p.trim());
      if (kept.length) out['content-security-policy'] = kept.join(',');
      else delete out['content-security-policy'];
    }
    if (from['set-cookie']) out['set-cookie'] = from['set-cookie'].map((c) => c.replace(/;\s*domain=[^;]*/i, ''));
    const to = from.location && /^(?:[a-z]+:)?\/\//i.test(from.location) ? URL.parse(from.location, own) : null;
    if (to && LOOPBACK.test(to.hostname)) {
      const next = portOf(to);
      if (next !== portOf(own)) throw new PreviewError(`这个页面转到了 localhost:${next}`, '一个标签只看一个端口。要看它，把上面的地址改成这个端口。');
      out.location = `${to.pathname}${to.search}${to.hash}`;
    }
    return out;
  }

  private fail(req: IncomingMessage, res: ServerResponse, err: unknown): void {
    if (res.headersSent || res.destroyed) return void res.destroy();
    const known = err instanceof PreviewError ? err : new PreviewError('页面没有打开', err instanceof Error ? err.message : String(err));
    const page = String(req.headers.accept ?? '').includes('text/html');
    res.writeHead(known.status, { 'content-type': page ? 'text/html; charset=utf-8' : 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
    res.end(page ? errorPage(known.message, known.detail) : `${known.message}\n${known.detail}\n`);
  }
}

function dial(to: net.NetConnectOpts): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(to);
    const timer = setTimeout(() => socket.destroy(new Error('timed out')), DIAL_MS);
    socket.once('error', reject);
    socket.once('close', () => { clearTimeout(timer); reject(new Error('closed')); });
    socket.once('connect', () => {
      clearTimeout(timer);
      socket.removeListener('error', reject);
      socket.on('error', () => {});
      resolve(socket);
    });
  });
}
