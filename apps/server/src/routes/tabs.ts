import fs from 'node:fs';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { parseLocalAddress, type ChatTab, type Session, type TabsResponse, type TabTerminal } from '@relay/shared';
import { TabStore, type TabRow } from '../db/tabs.js';
import { isSafeRelativePath } from '../git/index.js';
import { Previews } from '../preview.js';
import { ShellTabs } from '../runners/shells.js';
import type { TmuxOptions } from '../runners/tmux.js';
import type { RouteContext } from './context.js';

const MAX_TABS = 12;
/** They cost nothing while nobody looks at them. */
const MAX_FILES = 30;
const MAX_NAME = 60;

/** The tabs of all chats. They end with their chat, however that ends. */
export class ChatTabs {
  private readonly store: TabStore;
  readonly shells: ShellTabs;
  readonly previews: Previews;

  constructor(private readonly ctx: RouteContext, tmux: TmuxOptions | undefined) {
    this.store = new TabStore(ctx.db.db);
    this.shells = new ShellTabs(ctx, tmux);
    this.previews = new Previews(ctx);
    ctx.sse.listen((e) => {
      if (e.type === 'session_deleted') this.closeAll(e.data.id);
      else if (e.type === 'session' && e.data.archived) this.closeAll(e.data.id);
    });
  }

  /** What an earlier Relay did not get to finish. */
  resume(): void {
    for (const row of this.store.list()) if (row.closing || !this.ctx.db.getSession(row.session_id)) void this.close(row);
  }

  list(sessionId: string): ChatTab[] {
    return this.store.list(sessionId).filter((row) => !row.closing).map((row) => this.view(row));
  }

  get(id: string): TabRow | null {
    const row = this.store.get(id);
    return row?.closing ? null : row;
  }

  view({ id, session_id, kind, title, name, url, path: file, created_at }: TabRow): ChatTab {
    return { id, session_id, kind, title: name ?? title, url, path: file, created_at, ...(kind === 'terminal' ? this.shells.state(id) : { state: 'open', note: null }) };
  }

  /** The tab of this file, a new one when there is none yet. */
  addFile(session: Session, file: string): ChatTab {
    return this.create(session, 'file', path.posix.basename(file), file);
  }

  rename(row: TabRow, name: string | null): ChatTab {
    this.store.setName(row.id, name);
    this.changed(row.id);
    return this.view({ ...row, name });
  }

  add(session: Session, kind: 'terminal' | 'browser'): ChatTab {
    if (kind === 'browser') return this.create(session, kind, '浏览器');
    const names = this.store.list(session.id).filter((row) => row.kind === 'terminal').map((row) => Number(/\d+$/.exec(row.title)?.[0] ?? 0));
    return this.create(session, kind, `终端 ${Math.max(0, ...names) + 1}`);
  }

  private create(session: Session, kind: ChatTab['kind'], title: string, file?: string): ChatTab {
    const row = this.store.create({ session_id: session.id, kind, title, path: file, remote_host_id: session.remote_host_id ?? null, cwd: session.cwd });
    this.changed(row.id);
    return this.view(row);
  }

  /** Another port is another service: what is still open to the old one ends. */
  async setUrl(row: TabRow, url: string): Promise<ChatTab> {
    this.store.setUrl(row.id, url, new URL(url).host);
    if (row.url && new URL(row.url).origin !== new URL(url).origin) await this.previews.close(row.id);
    this.changed(row.id);
    return this.view(this.store.get(row.id) ?? row);
  }

  async close(row: TabRow): Promise<void> {
    this.store.setClosing(row.id);
    this.ctx.sse.broadcast({ type: 'tab_closed', data: { id: row.id, sessionId: row.session_id } });
    if (row.kind === 'terminal') return this.shells.end(row);
    await this.previews.close(row.id);
    this.ended(row.id);
  }

  changed(id: string): void {
    const row = this.get(id);
    if (row && !this.ctx.isClosed) this.ctx.sse.broadcast({ type: 'tab', data: this.view(row) });
  }

  /** Nothing is left of it on the executor. */
  ended(id: string): void { this.store.remove(id); }

  async shutdown(): Promise<void> { await Promise.all([this.shells.detachAll(), this.previews.closeAll()]); }

  private closeAll(sessionId: string): void {
    if (this.ctx.isClosed) return;
    for (const row of this.store.list(sessionId)) if (!row.closing) void this.close(row).catch(() => {});
  }
}

const size = (body: { cols?: unknown; rows?: unknown } | undefined) => {
  const ok = (value: unknown, max: number): value is number => Number.isInteger(value) && (value as number) > 0 && (value as number) <= max;
  return ok(body?.cols, 500) && ok(body?.rows, 250) ? { cols: body.cols as number, rows: body.rows as number } : null;
};

/** The file from the root of the workspace, or null when it is outside. Reading it is guarded again, by the file route. */
function workspaceFile({ cwd, remote_host_id }: Session, given: unknown): string | null {
  if (typeof given !== 'string' || given.length > 4096 || given.includes('\\')) return null;
  const roots = [cwd];
  if (!remote_host_id) try { roots.push(fs.realpathSync(cwd)); } catch { /* the folder is gone */ }
  let file = path.posix.normalize(given.trim());
  const root = roots.find((dir) => file.startsWith(`${dir.replace(/\/+$/, '')}/`));
  if (root) file = file.slice(root.replace(/\/+$/, '').length + 1);
  return file !== '.' && !file.endsWith('/') && isSafeRelativePath(file) ? file : null;
}

export function registerTabRoutes(app: FastifyInstance, ctx: RouteContext): void {
  type Tab = { Params: { id: string } };
  const { tabs } = ctx;
  const gone = { error: '这个标签已经关闭' };

  app.get<Tab>('/api/sessions/:id/tabs', async (req, reply): Promise<TabsResponse | undefined> => {
    if (!ctx.db.getSession(req.params.id)) return reply.code(404).send({ error: 'Session not found' });
    return { tabs: tabs.list(req.params.id) };
  });

  app.post<Tab & { Body: { kind?: string; path?: string } }>('/api/sessions/:id/tabs', async (req, reply) => {
    const session = ctx.db.getSession(req.params.id);
    if (!session) return reply.code(404).send({ error: 'Session not found' });
    if (session.archived) return reply.code(409).send({ error: '请先取消归档' });
    const kind = req.body?.kind;
    const open = tabs.list(session.id);
    if (kind === 'file') {
      const file = workspaceFile(ctx.withWorkRoot(session), req.body.path);
      if (!file) return reply.code(403).send({ error: '只能打开这个对话工作目录里的文件' });
      const same = open.find((tab) => tab.path === file);
      if (same) return same;
      if (open.filter((tab) => tab.kind === 'file').length >= MAX_FILES) return reply.code(409).send({ error: `一个对话最多开 ${MAX_FILES} 个文件标签` });
      return reply.code(201).send(tabs.addFile(session, file));
    }
    if (kind !== 'terminal' && kind !== 'browser') return reply.code(400).send({ error: 'kind must be terminal, browser or file' });
    if (open.filter((tab) => tab.kind !== 'file').length >= MAX_TABS) return reply.code(409).send({ error: `一个对话最多开 ${MAX_TABS} 个终端和浏览器标签` });
    return reply.code(201).send(tabs.add(session, kind));
  });

  app.patch<Tab & { Body: { url?: string; title?: string } }>('/api/tabs/:id', async (req, reply) => {
    const row = tabs.get(req.params.id);
    if (!row) return reply.code(404).send(gone);
    if (typeof req.body?.title === 'string') {
      if (row.kind === 'file') return reply.code(400).send({ error: '文件标签用文件名，不能改名' });
      // Left empty, it is called what it would be called anyway.
      return tabs.rename(row, req.body.title.replace(/\s+/g, ' ').trim().slice(0, MAX_NAME) || null);
    }
    const url = row.kind === 'browser' && typeof req.body?.url === 'string' ? parseLocalAddress(req.body.url) : null;
    if (!url) return reply.code(400).send({ error: '只能打开这台机器自己的网页：输入端口（3000）或 localhost 地址' });
    if (!row.remote_host_id && Number(new URL(url).port || 80) === ctx.port) return reply.code(400).send({ error: '这是 Saidone 自己的端口，不能在预览里打开' });
    return tabs.setUrl(row, url);
  });

  app.delete<Tab>('/api/tabs/:id', async (req, reply) => {
    const row = tabs.get(req.params.id);
    if (!row) return reply.code(404).send(gone);
    // An executor out of reach must not hold up the click; it is told later.
    await Promise.race([tabs.close(row), new Promise((resolve) => { setTimeout(resolve, 3000).unref(); })]);
    return { ok: true };
  });

  app.post<Tab & { Body: { cols?: number; rows?: number; anew?: boolean } }>('/api/tabs/:id/connect', async (req, reply): Promise<TabTerminal | undefined> => {
    const row = tabs.get(req.params.id);
    if (row?.kind !== 'terminal') return reply.code(404).send(gone);
    try {
      await tabs.shells.open(row, size(req.body) ?? { cols: 120, rows: 36 }, req.body?.anew === true);
    } catch (err) {
      return reply.code(502).send({ error: err instanceof Error ? err.message : '终端没有打开' });
    }
    if (!tabs.get(row.id)) return reply.code(404).send(gone);
    return { tab: tabs.view(row), ...await tabs.shells.snapshot(row) };
  });

  app.post<Tab & { Body: { data?: string } }>('/api/tabs/:id/input', async (req, reply) => {
    if (!tabs.get(req.params.id)) return reply.code(404).send(gone);
    if (typeof req.body?.data !== 'string') return reply.code(400).send({ error: 'data must be a string' });
    tabs.shells.write(req.params.id, req.body.data);
    return { ok: true };
  });

  app.post<Tab & { Body: { cols?: number; rows?: number } }>('/api/tabs/:id/resize', async (req, reply) => {
    const next = size(req.body);
    if (!tabs.get(req.params.id)) return reply.code(404).send(gone);
    if (!next) return reply.code(400).send({ error: 'Valid positive cols and rows are required' });
    tabs.shells.resize(req.params.id, next.cols, next.rows);
    return { ok: true };
  });
}
