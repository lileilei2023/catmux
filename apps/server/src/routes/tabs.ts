import type { FastifyInstance } from 'fastify';
import type { ChatTab, Session, TabsResponse, TabTerminal } from '@relay/shared';
import { TabStore, type TabRow } from '../db/tabs.js';
import { ShellTabs } from '../runners/shells.js';
import type { TmuxOptions } from '../runners/tmux.js';
import type { RouteContext } from './context.js';

const MAX_TABS = 12;

/** The tabs of all chats. They end with their chat, however that ends. */
export class ChatTabs {
  private readonly store: TabStore;
  readonly shells: ShellTabs;

  constructor(private readonly ctx: RouteContext, tmux: TmuxOptions | undefined) {
    this.store = new TabStore(ctx.db.db);
    this.shells = new ShellTabs(ctx, tmux);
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

  view({ id, session_id, kind, title, created_at }: TabRow): ChatTab {
    return { id, session_id, kind, title, created_at, ...this.shells.state(id) };
  }

  addTerminal(session: Session): ChatTab {
    const names = this.store.list(session.id).filter((row) => row.kind === 'terminal').map((row) => Number(/\d+$/.exec(row.title)?.[0] ?? 0));
    const row = this.store.create({
      session_id: session.id, kind: 'terminal', title: `终端 ${Math.max(0, ...names) + 1}`, remote_host_id: session.remote_host_id ?? null, cwd: session.cwd,
    });
    this.changed(row.id);
    return this.view(row);
  }

  async close(row: TabRow): Promise<void> {
    this.store.setClosing(row.id);
    this.ctx.sse.broadcast({ type: 'tab_closed', data: { id: row.id, sessionId: row.session_id } });
    await this.shells.end(row);
  }

  changed(id: string): void {
    const row = this.get(id);
    if (row && !this.ctx.isClosed) this.ctx.sse.broadcast({ type: 'tab', data: this.view(row) });
  }

  /** Nothing is left of it on the executor. */
  ended(id: string): void { this.store.remove(id); }

  async shutdown(): Promise<void> { await this.shells.detachAll(); }

  private closeAll(sessionId: string): void {
    if (this.ctx.isClosed) return;
    for (const row of this.store.list(sessionId)) if (!row.closing) void this.close(row).catch(() => {});
  }
}

const size = (body: { cols?: unknown; rows?: unknown } | undefined) => {
  const ok = (value: unknown, max: number): value is number => Number.isInteger(value) && (value as number) > 0 && (value as number) <= max;
  return ok(body?.cols, 500) && ok(body?.rows, 250) ? { cols: body.cols as number, rows: body.rows as number } : null;
};

export function registerTabRoutes(app: FastifyInstance, ctx: RouteContext): void {
  type Tab = { Params: { id: string } };
  const { tabs } = ctx;
  const gone = { error: '这个标签已经关闭' };

  app.get<Tab>('/api/sessions/:id/tabs', async (req, reply): Promise<TabsResponse | undefined> => {
    if (!ctx.db.getSession(req.params.id)) return reply.code(404).send({ error: 'Session not found' });
    return { tabs: tabs.list(req.params.id) };
  });

  app.post<Tab & { Body: { kind?: string } }>('/api/sessions/:id/tabs', async (req, reply) => {
    const session = ctx.db.getSession(req.params.id);
    if (!session) return reply.code(404).send({ error: 'Session not found' });
    if (session.archived) return reply.code(409).send({ error: '请先取消归档' });
    if (tabs.list(session.id).length >= MAX_TABS) return reply.code(409).send({ error: `一个对话最多开 ${MAX_TABS} 个标签` });
    if (req.body?.kind !== 'terminal') return reply.code(400).send({ error: 'kind must be terminal' });
    return reply.code(201).send(tabs.addTerminal(session));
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
    if (!row) return reply.code(404).send(gone);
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
