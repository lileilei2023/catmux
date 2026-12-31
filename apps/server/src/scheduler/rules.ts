// Decides when requirements of the pool start: P00 and P0 at once, P1 when
// enough have come together, P2 never by itself. Counting only, no model. What
// was asked is kept in the database, so a restart does not ask again.

import { PRIORITIES, batchSize, isTrustedItem, type Item, type NeedsYouItem, type PoolState, type Priority, type Project, type RuleMode, type Task } from '@relay/shared';
import type { RouteContext } from '../routes/context.js';
import { errorText, type FlowEngine } from './engine.js';
import { inPool, lastSync } from './issues.js';
import { TaskAdmissionError } from './queue.js';
import { planBatch, queueAuto } from './start.js';
import { tidying } from './tidy.js';

const ASKED = 'asked';
const AUTO_PROBLEM = 'auto_problem';
type Asked = Partial<Record<Priority, string[]>>;

/** Priorities that start something. P2 is only counted. */
const STARTING = ['P00', 'P0', 'P1'] as const;

/** Subscriptions may not work unattended, and the API runner only knows this machine. */
export function autoBlocked(ctx: RouteContext, project: Project): string | null {
  if (project.remote_host_id) return 'SSH 项目不能全自动开始，API Key 只能在本机用';
  if (!ctx.registry.hasApiSdkCredentials()) return '没有配置 API Key。订阅账号只提醒，由你点开始';
  if (!ctx.registry.get('api_sdk')) return 'API Key 的执行器现在不能用';
  return null;
}

export function ruleMode(ctx: RouteContext, project: Project): RuleMode {
  const wanted = project.config.rules ?? 'remind';
  return wanted === 'auto' && autoBlocked(ctx, project) ? 'remind' : wanted;
}

export const poolState = (ctx: RouteContext, project: Project): PoolState =>
  ({ sync: lastSync(ctx.engine, project.id), mode: ruleMode(ctx, project), auto_blocked: autoBlocked(ctx, project), tidying: tidying(ctx.engine, project.id) });

/** Requirements a rule may act on, by priority, oldest first. */
function counted(e: FlowEngine, project: Project): Record<Priority, Item[]> {
  const items = e.store.listItems({ projectId: project.id }).filter((x) => inPool(e, x) && isTrustedItem(x, project.config));
  return Object.fromEntries(PRIORITIES.map((p) => [p, items.filter((x) => x.priority === p)])) as Record<Priority, Item[]>;
}

const idsOf = (card: NeedsYouItem): string[] => (Array.isArray(card.payload.itemIds) ? card.payload.itemIds as string[] : []);

function batchCard(e: FlowEngine, projectId: string, priority: Priority): NeedsYouItem | undefined {
  return e.db.listNeedsYou({ status: 'pending' }).find((x) => (x.payload.reason === 'batch_ready' || x.payload.reason === 'pool_tidy') && x.payload.projectId === projectId && x.payload.priority === priority);
}

function titleOf(priority: Priority, count: number): string {
  if (priority === 'P2') return `P2 攒了 ${count} 条，可以整理一下`;
  if (priority === 'P1') return `P1 攒了 ${count} 条，可以一起开始`;
  return count > 1 ? `有 ${count} 条 ${priority}，要立即开始` : `有一条 ${priority}，要立即开始`;
}

function remind(e: FlowEngine, project: Project, priority: Priority, items: Item[], asked: Asked): void {
  const ids = items.map((x) => x.id);
  const card = batchCard(e, project.id, priority);
  const need = batchSize(priority, project.config);
  const settle = () => {
    const data = card && e.db.resolveNeedsYou(card.id, { decision: 'accept' }, 'resolved');
    if (data) e.ctx.sse.broadcast({ type: 'needs_you', data });
  };
  if (card && items.length < need) {
    // Started, cancelled or no longer enough of them. Should it fill up again, that is news again.
    settle();
    asked[priority] = [];
    return;
  }
  const known = new Set(asked[priority] ?? []);
  if (card ? ids.join() === idsOf(card).join() : ids.filter((x) => !known.has(x)).length < need) return;
  settle();
  const data = e.db.createNeedsYou({ session_id: `project:${project.id}`, kind: 'blocked', title: titleOf(priority, items.length),
    payload: { reason: priority === 'P2' ? 'pool_tidy' : 'batch_ready', projectId: project.id, priority, itemIds: ids } });
  e.ctx.sse.broadcast({ type: 'needs_you', data });
  asked[priority] = ids;
}

/** One look at a project's pool. */
export function applyRules(ctx: RouteContext, project: Project): void {
  const e = ctx.engine;
  const mode = ruleMode(ctx, project);
  const pool = counted(e, project);
  const before = e.store.getState<Asked>(project.id, ASKED) ?? {};
  const asked: Asked = structuredClone(before);
  for (const priority of STARTING) {
    const items = pool[priority];
    if (mode === 'remind') { remind(e, project, priority, items, asked); continue; }
    // Nothing is asked in the other modes, also not what was asked before.
    remind(e, project, priority, [], asked);
    if (mode !== 'auto' || items.length < batchSize(priority, project.config)) continue;
    for (const { ids } of planBatch(ctx, items).groups) queueAuto(ctx, project, items.filter((x) => ids.includes(x.id)));
  }
  // Tidying asks a model, so it always waits for a click.
  const busy = Boolean(tidying(e, project.id));
  remind(e, project, 'P2', mode === 'off' || busy ? [] : pool.P2, asked);
  // What is being tidied is no news once that is done.
  if (busy) asked.P2 = pool.P2.map((x) => x.id);
  if (JSON.stringify(asked) !== JSON.stringify(before)) e.store.setState(project.id, ASKED, asked);
}

/** Lanes a rule has queued and that have no chat yet, the urgent ones first. */
const queued = (e: FlowEngine, projectId: string): Task[] => e.db.listTasks({ projectId })
  .filter((x) => x.context?.auto && !x.session_id && (x.status === 'ready' || x.status === 'running'))
  .sort((a, b) => Number(Boolean(b.context?.express)) - Number(Boolean(a.context?.express)) || a.created_at - b.created_at);

/** Starts queued lanes, one at a time but for P00. A full budget or a busy project is waited out, anything else stops the lane. */
export async function runQueued(ctx: RouteContext, project: Project): Promise<void> {
  const e = ctx.engine;
  let waits: string | null = null;
  for (const { id, context } of queued(e, project.id)) {
    waits = autoBlocked(ctx, project) ?? (!context?.express && ctx.orchestrator.getActiveWriterTask(project.id, id) ? '前面还有一条在做，做完就开始' : null);
    if (waits) break;
    try { await ctx.orchestrator.startTask(id, { unattended: true }); } catch (err) {
      if (e.stopped) return;
      if (err instanceof TaskAdmissionError && ['DAILY_BUDGET_EXCEEDED', 'SINGLE_WRITER_BUSY'].includes(err.code)) { waits = err.message; break; }
      const now = e.db.getTask(id);
      // It is asked about once; trying again every half minute would only spend more.
      if (now && now.status !== 'frozen') e.stopLane(e.adopt(now), `没能自动开始：${errorText(err)}`);
    }
    if (e.stopped) return;
  }
  if (e.store.getState(project.id, AUTO_PROBLEM) !== waits) e.store.setState(project.id, AUTO_PROBLEM, waits);
}

/** Why a requirement of the pool has not been started, in one line. */
export function whyWaiting(ctx: RouteContext, projectId: string): (item: Item) => string {
  const e = ctx.engine;
  const project = e.project(projectId);
  const mode = ruleMode(ctx, project);
  const pool = counted(e, project);
  const cards = new Map(STARTING.map((p) => [p as Priority, new Set(batchCard(e, projectId, p) ? idsOf(batchCard(e, projectId, p)!) : [])]));
  return (item) => {
    if (!inPool(e, item)) return e.store.getState<string>(projectId, AUTO_PROBLEM) ?? '排队中，马上自动开始';
    if (!isTrustedItem(item, project.config)) return '外部的人提的，等你确认';
    if (mode === 'off') return '还没开始';
    const { priority } = item;
    const have = pool[priority].length; const need = batchSize(priority, project.config);
    if (priority === 'P2') return `P2 只积累，已攒 ${have}/${need} 条${have >= need ? '，可以整理' : ''}`;
    const open = cards.get(priority)!.has(item.id);
    const then = mode === 'auto' ? '马上自动开始' : open ? '等你点开始' : (e.store.getState<Asked>(projectId, ASKED)?.[priority] ?? []).includes(item.id) ? '提醒过了，你还没开始' : '马上提醒你';
    if (priority === 'P1') return `P1 已攒 ${have}/${need} 条${have >= need || open ? `，${then}` : ''}`;
    return `${priority}，${then}`;
  };
}
