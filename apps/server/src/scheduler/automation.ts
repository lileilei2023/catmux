// What Relay does by the clock, without a model: it looks at the issues of
// projects that want it, at what the pool's priorities ask for, and at the
// times trains leave. What was done is written down, so a restart neither repeats nor forgets it.

import type { RouteContext } from '../routes/context.js';
import { departOnTime } from './departures.js';
import { lastSync, syncIssues } from './issues.js';
import { applyRules, runQueued } from './rules.js';

const TICK_MS = 30_000;
export const DEFAULT_SYNC_MINUTES = 10;

export class Automation {
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<void> | null = null;

  private woken: NodeJS.Timeout | null = null;

  constructor(private readonly ctx: RouteContext) {}

  private get engine() { return this.ctx.engine; }

  start(): void {
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    this.timer.unref();
    void this.tick();
  }

  /** The pool has changed: look at it soon instead of at the next round. */
  wake(): void {
    if (!this.timer || this.woken) return;
    this.woken = setTimeout(() => {
      this.woken = null;
      // A round under way may have passed the project already.
      void Promise.resolve(this.running).then(() => this.tick());
    }, 300);
    this.woken.unref();
  }

  /** The user has just acted on the pool: a question that is answered by it goes at once. */
  settle(projectId: string): void {
    const project = this.engine.db.getProject(projectId);
    if (project && !this.engine.stopped) applyRules(this.ctx, project);
    this.wake();
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    if (this.woken) clearTimeout(this.woken);
    this.timer = this.woken = null;
    await this.running;
  }

  /** One round at a time; a second call waits for the one under way. */
  tick(now = Date.now()): Promise<void> {
    this.running ??= this.round(now)
      .catch((err) => { if (!this.engine.stopped) console.error('[relay-server] automation:', err); })
      .finally(() => { this.running = null; });
    return this.running;
  }

  private async round(now: number): Promise<void> {
    const e = this.engine;
    // First, so that a slow look at GitHub does not make a train late.
    departOnTime(e, now);
    for (const project of e.db.listProjects()) {
      if (e.stopped) return;
      const { issueSync, issueSyncMinutes } = project.config;
      if (issueSync && now - (lastSync(e, project.id)?.at ?? 0) >= Math.max(1, issueSyncMinutes ?? DEFAULT_SYNC_MINUTES) * 60_000) await syncIssues(e, project);
      if (e.stopped) return;
      const fresh = e.db.getProject(project.id);
      if (!fresh) continue;
      try {
        applyRules(this.ctx, fresh);
        await runQueued(this.ctx, fresh);
      } catch (err) { if (!e.stopped) console.error(`[relay-server] rules of ${project.id}:`, err); }
    }
  }
}
