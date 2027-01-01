// Requirements from chats that Relay did not start, through the relay-items
// command. They go into the pool, or are marked as being built when that chat
// builds them itself; no lane is made for them. No model is asked.

import { parseFlowBody, type Item, type Project, type ReportedItem, type PlannedItem, type Session } from '@relay/shared';
import type { RouteContext } from '../routes/context.js';
import type { HookRoute } from '../runners/hook-route.js';
import { COLLECT_SH, parseCollected, parseNote, replyScript } from '../runners/intake-command.js';
import { shellExec } from '../runners/tmux.js';
import { inPool } from './issues.js';
import { splitKnown } from './known.js';

const LOOK_MS = 10_000;
const MAX_WAIT_MS = 5 * 60_000;
/** How often the way back from an executor is checked; without it the notes still arrive. */
const PREPARE_MS = 5 * 60_000;

/** `unknown`: this Relay does not have the project. */
export interface IntakeResult { state: 'ok' | 'bad' | 'unknown'; text: string }

const bad = (text: string): IntakeResult => ({ state: 'bad', text });
const plain = (path: string) => path.replace(/\/+$/, '').replace(/^\/private(?=\/(?:tmp|var)\/)/, '');

export class Intake {
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly prepared = new Map<string, number>();
  private readonly looking = new Set<Promise<void>>();
  private stopped = false;

  constructor(private readonly ctx: RouteContext, private readonly route: HookRoute) {}

  // ---- What a note says ----

  /** `where`: the executor it came from ('' is this machine), or the project whose folder it lay in. */
  take(text: string, where: { host: string } | { projectId: string }): IntakeResult {
    const note = parseNote(text);
    if (!note) return bad('没有登记：内容不完整。用 relay-items --help 看用法。');
    const project = 'projectId' in where ? this.ctx.db.getProject(where.projectId) : this.projectAt(where.host, note.dirs);
    if (!project) return { state: 'unknown', text: 'Saidone 里没有这个目录的项目' };
    const block = parseFlowBody(note.kind, note.body);
    if (!block) {
      return bad(note.kind === 'plan' ? '没有登记：JSON 格式不对，每项都要有 title，例如 {"items":[{"title":"标题","accept":["验收标准"]}]}'
        : '没有回报：JSON 格式不对，例如 {"items":[{"id":12,"status":"done","verify":"怎么验证的"}]}');
    }
    const session = note.chats.map((x) => this.ctx.db.getSessionByClaudeSessionId(x)).find((x) => x?.project_id === project.id) ?? null;
    return block.kind === 'plan' ? this.plan(project, session, block.items, note.doing) : this.report(project, block.items);
  }

  private projectAt(host: string, dirs: string[]): Project | null {
    const here = this.ctx.db.listProjects().filter((x) => (x.remote_host_id ?? '') === host);
    for (const dir of dirs) {
      const exact = here.find((x) => plain(x.cwd) === plain(dir));
      if (exact) return exact;
    }
    return here.filter((x) => dirs.some((dir) => plain(dir).startsWith(`${plain(x.cwd)}/`))).sort((a, b) => b.cwd.length - a.cwd.length)[0] ?? null;
  }

  private plan(project: Project, session: Session | null, planned: PlannedItem[], doing: boolean): IntakeResult {
    const { engine } = this.ctx;
    const before = engine.store.listItems({ projectId: project.id }).filter((x) => x.source === 'chat' && x.session_id === (session?.id ?? null));
    const { fresh, known } = splitKnown(planned, before);
    const made = engine.store.atomic(() => fresh.map((x) => engine.store.createItem({
      project_id: project.id, title: x.title, accept: x.accept, session_id: session?.id ?? null, source: 'chat', status: doing ? 'doing' : 'todo',
    })));
    for (const x of made) this.ctx.sse.broadcast({ type: 'item', data: x });
    // Written down first, and now the chat goes on to build it.
    if (doing) for (const { item } of known) if (inPool(engine, item)) engine.setItem(item.id, { status: 'doing' });
    this.ctx.automation?.wake();
    return { state: 'ok', text: [
      made.length ? `登记了 ${made.length} 项需求：` : '这些需求之前都登记过，没有重复登记：',
      ...made.map((x) => `#${x.number} ${x.title}`),
      ...known.map(({ item }) => `#${item.number} ${item.title}${made.length ? '（之前登记过）' : ''}`),
      doing ? '做完并验证后，用 relay-items report 按编号回报。' : '已放进需求池，等人开始。',
    ].join('\n') };
  }

  private report(project: Project, reported: ReportedItem[]): IntakeResult {
    const { engine } = this.ctx;
    const items = engine.store.listItems({ projectId: project.id });
    const lines = reported.map((r) => {
      const item = items.find((x) => x.number === r.id);
      const problem = this.notReportable(item, r);
      if (!item || problem) return { ok: false, text: `#${r.id} 没有记下：${problem}` };
      engine.setItem(item.id, r.status === 'done' ? { status: 'done', verify: r.verify, note: null } : { status: 'blocked', note: r.verify || '没有说明原因', verify: null });
      return { ok: true, text: `#${r.id} ${item.title}：${r.status === 'done' ? '已完成' : '停下了'}` };
    });
    this.ctx.automation?.wake();
    return { state: lines.some((x) => x.ok) ? 'ok' : 'bad', text: lines.map((x) => x.text).join('\n') };
  }

  private notReportable(item: Item | undefined, r: ReportedItem): string | null {
    if (!item) return '没有这个编号';
    if (item.status === 'done') return '已经完成了';
    if (item.status === 'cancelled') return '已经取消了';
    const task = item.task_id ? this.ctx.db.getTask(item.task_id) : null;
    if (task && (task.block_index != null || task.context?.auto)) return '它在 Saidone 的 lane 里做，要由那条 lane 回报';
    return r.status === 'done' && !r.verify ? '缺少 verify，请写明怎么验证的' : null;
  }

  // ---- Notes left in the folders ----

  start(): void {
    for (const host of this.hosts()) this.later(host, 1000, LOOK_MS);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    await Promise.race([Promise.allSettled([...this.looking]), new Promise((r) => { setTimeout(r, 3000).unref(); })]);
  }

  private hosts(): Set<string> {
    return new Set(this.ctx.db.listProjects().map((x) => x.remote_host_id ?? ''));
  }

  private later(host: string, ms: number, wait: number): void {
    if (this.stopped) return;
    const timer = setTimeout(() => {
      const work = this.round(host).catch(() => false).then((ok) => {
        this.looking.delete(work);
        if (this.stopped) return;
        this.timers.delete(host);
        // Projects come and go; an executor that does not answer is asked less and less often.
        const next = ok ? LOOK_MS : Math.min(wait * 2, MAX_WAIT_MS);
        const hosts = this.hosts();
        if (hosts.has(host)) this.later(host, next, next);
        for (const other of hosts) if (other !== host && !this.timers.has(other)) this.later(other, 1000, LOOK_MS);
      });
      this.looking.add(work);
    }, ms);
    timer.unref();
    this.timers.set(host, timer);
  }

  private async round(host: string): Promise<boolean> {
    if (!await this.collect(host)) return false;
    if (!this.stopped && Date.now() - (this.prepared.get(host) ?? 0) >= PREPARE_MS) {
      this.prepared.set(host, Date.now());
      await this.route.prepare(host ? this.ctx.db.getRemoteHost(host) : null);
    }
    return true;
  }

  /** One look at an executor. False when it could not be asked. */
  async collect(host: string): Promise<boolean> {
    const remote = host ? this.ctx.db.getRemoteHost(host) : null;
    if (host && !remote) return false;
    const exec = shellExec(remote, this.ctx.remoteSshOpts);
    const projects = this.ctx.db.listProjects().filter((x) => (x.remote_host_id ?? '') === host && !/[\t\n]/.test(x.cwd));
    const res = await exec(COLLECT_SH, { stdin: projects.map((x) => `${x.id}\t${x.cwd}\n`).join('') });
    if (!res.stdout.includes('@done')) return false;
    for (const { projectId, file, text } of parseCollected(res.stdout)) {
      if (this.stopped) return true;
      const { state, text: answer } = this.take(text, { projectId });
      await exec(replyScript(file), { stdin: `${state === 'ok' ? 'ok' : 'no'}\n${answer}\n` });
    }
    return true;
  }
}
