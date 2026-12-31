// What Relay does by the clock, without a model: it looks at the issues of
// projects that want it. What was done is written down, so a restart neither
// repeats nor forgets it.

import type { FlowEngine } from './engine.js';
import { lastSync, syncIssues } from './issues.js';

const TICK_MS = 30_000;
export const DEFAULT_SYNC_MINUTES = 10;

export class Automation {
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<void> | null = null;

  constructor(private readonly engine: FlowEngine) {}

  start(): void {
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    this.timer.unref();
    void this.tick();
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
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
    for (const project of e.db.listProjects()) {
      if (e.stopped) return;
      const { issueSync, issueSyncMinutes } = project.config;
      if (issueSync && now - (lastSync(e, project.id)?.at ?? 0) >= Math.max(1, issueSyncMinutes ?? DEFAULT_SYNC_MINUTES) * 60_000) await syncIssues(e, project);
    }
  }
}
