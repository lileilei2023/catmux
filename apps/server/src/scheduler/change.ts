// A change to several records that only makes sense as a whole: written in one
// transaction, and told to the clients only once it is final.

import type { Item, NeedsYouItem, Run, Task } from '@relay/shared';
import type { FlowEngine } from './engine.js';

export const ABOARD: ReadonlySet<Task['status']> = new Set(['boarded', 'pr_ready']);
export const LIVE: ReadonlySet<Task['status']> = new Set(['ready', 'running', 'verifying', 'repairing']);
export const isOpen = (x: Item): boolean => x.status !== 'done' && x.status !== 'cancelled';

/** The lanes a card is about; one question can be about several lanes of a chat. */
export const lanesOfCard = (x: NeedsYouItem): string[] =>
  (Array.isArray(x.payload.taskIds) ? x.payload.taskIds as string[] : x.task_id ? [x.task_id] : []);

export class Change {
  private readonly touched = { item: new Set<string>(), task: new Set<string>(), run: new Set<string>(), needs_you: new Set<string>(), pull_request: new Set<string>() };
  /** Trains and lanes to look at again once this is written. */
  readonly trains = new Set<string>();

  constructor(private readonly e: FlowEngine) {}

  item(id: string, patch: Partial<Item>): void { this.e.store.updateItem(id, patch); this.touched.item.add(id); }

  task(id: string, patch: Partial<Task>): void {
    if ('block_index' in patch || 'lane_key' in patch) this.e.store.setLane(id, patch);
    this.e.db.updateTask(id, patch);
    this.touched.task.add(id);
  }

  run(id: string, patch: Partial<Run>): void { this.e.store.updateRun(id, patch); this.touched.run.add(id); }

  landedPullRequest(id: string, sha: string | null, at: number): void {
    this.e.store.updatePullRequest(id, { state: 'merged', merge_sha: sha, merged_at: at, sync_error: null });
    this.touched.pull_request.add(id);
  }

  /** The step the lane was in ends here, whatever comes of it. */
  endRuns(taskId: string): void {
    for (const x of this.e.store.listRuns({ taskId })) {
      if (x.kind === 'block' && (x.status === 'running' || x.status === 'waiting')) this.run(x.id, { status: 'interrupted', ended_at: Date.now() });
    }
  }

  /** The lane has nothing to ask any more. A card it shares goes on for the others. */
  settleCards(taskId: string): void {
    for (const card of this.e.db.listNeedsYou({ status: 'pending' })) {
      if (card.payload.reason !== 'lane_blocked' || !lanesOfCard(card).includes(taskId)) continue;
      const rest = lanesOfCard(card).filter((x) => x !== taskId);
      if (rest.length) this.e.db.moveNeedsYou(card.id, rest[0], { ...card.payload, taskId: rest[0], taskIds: rest });
      else this.e.db.resolveNeedsYou(card.id, { decision: 'accept' }, 'resolved');
      this.touched.needs_you.add(card.id);
    }
  }

  /** After requirements were finished or taken away: a lane with nothing left to do is over. Its worktree and branch stay. */
  closeIfEmpty(taskId: string): void {
    const task = this.e.db.getTask(taskId);
    if (!task) return;
    const left = this.e.store.listItems({ taskId }).filter((x) => x.status !== 'cancelled');
    if (task.train_id) this.trains.add(task.train_id);
    if (left.some(isOpen)) return;
    this.settleCards(taskId);
    const train = task.train_id ? this.e.db.getTrain(task.train_id) : null;
    // Its commits are on the train; that one closes the lane.
    if (task.status === 'done' || (ABOARD.has(task.status) && train && !this.e.trainOver(train))) return;
    this.endRuns(taskId);
    this.e.store.setOutbox(taskId, null);
    this.task(taskId, { status: left.length ? 'done' : 'interrupted', ...(train && !ABOARD.has(task.status) ? { train_id: null } : {}) });
  }

  announce(): void {
    const { db, store, ctx } = this.e;
    const read = { item: store.getItem.bind(store), task: db.getTask.bind(db), run: store.getRun.bind(store), needs_you: db.getNeedsYou.bind(db), pull_request: store.getPullRequest.bind(store) };
    for (const type of ['task', 'item', 'run', 'needs_you', 'pull_request'] as const) {
      for (const id of this.touched[type]) {
        const data = read[type](id);
        if (data) ctx.sse.broadcast({ type, data } as Parameters<typeof ctx.sse.broadcast>[0]);
      }
    }
    for (const id of this.trains) void this.e.kickTrain(id);
  }
}

export function change<T>(e: FlowEngine, work: (c: Change) => T): T {
  const c = new Change(e);
  const out = e.store.atomic(() => work(c));
  c.announce();
  return out;
}
