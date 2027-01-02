// What the home page says about each requirement, worked out from the records.

import { blockLabel, type Stage, type HomeEntry, type HomeGroup, type Item, type ItemDetail, type NeedsYouItem, type PullRequest, type QuotaHold, type Run, type Task, type Train } from '@relay/shared';
import type { FlowEngine } from './engine.js';
import { aheadOf, newerOf } from './newer-pipeline.js';
import { enabled } from './engine.js';
import { itemActions } from './manual.js';
import { stagesOf } from './record.js';
import { quotaHold } from './quota.js';
import { whyWaiting } from './rules.js';

const LANE_STEP: Record<string, string> = {
  prepare: '正在准备', check: '正在检查', review: '正在审查', open_pr: '正在开 PR', merge: '正在上车',
};
const TRAIN_STEP: Record<string, string> = { check: '正在检查班车', review: '正在审查班车', confirm: '等你确认发车', merge: '正在合进主干', release: '正在发布' };
const MAX_CLOSED = 200;

interface Records { cards: NeedsYouItem[]; tasks: Map<string, Task>; trains: Map<string, Train>; prs: PullRequest[]; why: (item: Item) => string; ways: Map<string, Stage[]> }

/** Ready to begin with an agent whose quota is used up to the limit that was set. */
function holdOf(e: FlowEngine, item: Item, task: Task | undefined): QuotaHold | null {
  if (item.status !== 'doing' || !task || task.block_index == null) return null;
  const codex = e.usesCodex(task);
  const begun = codex ? e.store.listRuns({ taskId: task.id }).some((x) => x.kind === 'agent' && (x.status === 'running' || x.status === 'waiting')) : !e.store.outbox(task.id);
  const kind = e.blockOf(task)?.kind;
  if (begun || (kind !== 'develop' && kind !== 'review')) return null;
  const session = task.session_id ? e.db.getSession(task.session_id) : null;
  return quotaHold(e, e.project(task.project_id), codex ? 'codex' : session?.agent_cli ?? 'claude');
}

function step(e: FlowEngine, item: Item, task: Task | undefined, train: Train | undefined, r: Records): string {
  if (item.status === 'done') return train?.released_at ? '已发布' : '已完成';
  if (item.status === 'cancelled') return item.note ?? '已取消';
  if (item.status === 'blocked') return item.note ?? '停下了';
  if (item.status === 'todo' && task?.block_index != null) return '排队中';
  if (item.status === 'todo') return r.why(item);
  if (item.status === 'ready') {
    if (train && !e.trainOver(train)) {
      const others = e.pendingLanes(train).length;
      if (train.status === 'open' && others) return `已上车，还有 ${others} 条 lane 没做完`;
      const block = train.block_index != null ? e.trainBlocks(train)[train.block_index] : undefined;
      if (block?.kind === 'custom') return `正在跑「${blockLabel(block)}」`;
      return (block?.kind === 'confirm' && train.merged_sha ? '已合进主干，等你确认发布' : block && TRAIN_STEP[block.kind]) || (e.waitsForTime(train) ? '已上车，等发车时间' : '已上车');
    }
    const carried = task && e.carried.get(task.id);
    if (carried) return `已并进 PR #${carried.number}，等它合并`;
    const newer = task && !train ? newerOf(e, task) : null;
    if (newer && !newer.blocked) return `${newer.other ? '换了流水线' : '流水线改过了'}，下一步：${newer.next[0]}`;
    const pr = r.prs.find((x) => x.task_id === item.task_id && x.kind === 'lane');
    return pr?.remote_number ? `等你合并 PR #${pr.remote_number}` : item.note ?? '改好了，等你看';
  }
  const block = task ? e.blockOf(task) : null;
  if (!task || !block) return '正在做';
  if (block.kind === 'custom') return `正在跑「${blockLabel(block)}」`;
  if (block.kind !== 'develop') return LANE_STEP[block.kind] ?? '正在做';
  if (e.usesCodex(task)) return task.status === 'repairing' ? 'Codex 正在修' : 'Codex 正在开发';
  const session = task.session_id ? e.db.getSession(task.session_id) : null;
  if (!session) return '来源对话不在了';
  if (e.store.outbox(task.id)) return '等对话空下来就开始';
  if (item.verify) return '做完了，等同一条 lane 的其他事项';
  if (task.status === 'repairing') return '正在修';
  return session.status === 'running' ? '正在开发' : session.status === 'needs_you' ? '对话在等你' : session.active_subagents ? '子代理正在开发' : '等对话回报';
}

/** The blocks a lane goes through, and those of the train after it. */
function wayOf(e: FlowEngine, task: Task | null | undefined, train: Train | null | undefined, ways?: Map<string, Stage[]>): Stage[] {
  if (!task || task.block_index == null) return [];
  const key = `${task.id} ${train?.id ?? ''}`;
  const known = ways?.get(key);
  if (known) return known;
  const on = train && (task.status === 'boarded' || task.status === 'pr_ready' || task.status === 'done') ? train : null;
  // Finished by the old version: what the new one still has in store belongs to its way.
  const ahead = task.status === 'pr_ready' && !on ? aheadOf(e, task) : null;
  const blocks = ahead ? enabled(ahead.pipeline.train) : on ? e.trainBlocks(on) : e.pipelineOf(task).train.filter((x) => x.on);
  const way = [
    ...stagesOf(ahead ? enabled(ahead.pipeline.lane) : e.blocksOf(task), e.store.listRuns({ taskId: task.id }), ahead ? ahead.at : task.block_index),
    ...stagesOf(blocks, on ? e.store.listRuns({ trainId: on.id }).filter((x) => !x.task_id) : [], on ? (e.trainOver(on) && on.status !== 'aborted' ? blocks.length : on.block_index ?? null) : null)
      .map((x) => ({ ...x, train: true })),
  ];
  ways?.set(key, way);
  return way;
}

function entry(e: FlowEngine, item: Item, r: Records): HomeEntry {
  const task = item.task_id ? r.tasks.get(item.task_id) : undefined;
  const train = item.train_id ? r.trains.get(item.train_id) : undefined;
  const closed = item.status === 'done' || item.status === 'cancelled';
  const needs_you = r.cards.filter((x) => {
    const lanes = Array.isArray(x.payload.taskIds) ? x.payload.taskIds : [x.task_id];
    if (x.payload.reason === 'lane_blocked') return !closed && item.task_id !== null && lanes.includes(item.task_id);
    if (typeof x.payload.trainId === 'string' && !x.task_id) return x.payload.trainId === item.train_id && (item.status === 'ready' || item.status === 'done');
    // Permission and question cards of the chat belong to what it is building now.
    return item.status === 'doing' && x.session_id === (task?.session_id ?? item.session_id) && (x.kind === 'permission' || x.kind === 'question');
  });
  const group: HomeGroup = needs_you.length || item.status === 'blocked' ? 'needs_you' : closed ? 'done' : item.status === 'ready' ? 'ready' : 'active';
  const hold = holdOf(e, item, task);
  const newer = task && !closed ? newerOf(e, task) : null;
  const carried = task && !closed ? e.carried.get(task.id) : undefined;
  return { item, group, step: hold?.text ?? step(e, item, task, train, r), ...(hold ? { hold } : {}), unseen: item.updated_at > item.seen_at, needs_you,
    ...(!closed && task?.block_index != null ? { pipeline: (({ id, name }) => ({ id, name: e.store.getPipeline(id)?.name ?? name }))(e.pipelineOf(task)) } : {}),
    ...(newer ? { newer } : {}), ...(carried ? { carried } : {}),
    builder: task?.block_index != null ? e.builderOf(task) : null, ...(closed ? {} : { stages: wayOf(e, task, train, r.ways) }) };
}

function records(e: FlowEngine, projectId?: string): Records {
  const pools = new Map<string, (item: Item) => string>();
  return {
    ways: new Map(),
    why(item) {
      const known = pools.get(item.project_id) ?? whyWaiting(e.ctx, item.project_id);
      pools.set(item.project_id, known);
      return known(item);
    },
    cards: e.db.listNeedsYou({ status: 'pending' }), prs: e.store.listPullRequests({ projectId }),
    tasks: new Map(e.db.listTasks({ projectId }).map((x) => [x.id, x])), trains: new Map(e.db.listTrains(projectId).map((x) => [x.id, x])),
  };
}

export function homeEntries(e: FlowEngine, projectId?: string): HomeEntry[] {
  const r = records(e, projectId);
  const items = e.store.listItems({ projectId });
  const closed = items.filter((x) => x.closed_at).sort((a, b) => b.closed_at! - a.closed_at!).slice(0, MAX_CLOSED);
  return [...items.filter((x) => !x.closed_at), ...closed].map((x) => entry(e, x, r)).sort((a, b) => b.item.updated_at - a.item.updated_at);
}

export function itemDetail(e: FlowEngine, item: Item): ItemDetail {
  const r = records(e, item.project_id);
  const task = item.task_id ? r.tasks.get(item.task_id) ?? null : null;
  const train = item.train_id ? r.trains.get(item.train_id) ?? null : null;
  const runs = new Map<string, Run>();
  for (const x of [...(task ? e.store.listRuns({ taskId: task.id }) : []), ...(train ? e.store.listRuns({ trainId: train.id }).filter((x) => !x.task_id) : [])]) runs.set(x.id, x);
  const prs = r.prs.filter((x) => (task && x.task_id === task.id) || (train && x.train_id === train.id && x.kind === 'train'));
  return {
    item, entry: entry(e, item, r), lane_items: task ? e.store.listItems({ taskId: task.id }).filter((x) => x.id !== item.id && x.status !== 'cancelled') : [], task, train,
    runs: [...runs.values()].sort((a, b) => a.started_at - b.started_at), pull_requests: prs,
    artifacts: task ? e.db.listArtifactsByTask(task.id) : [], usage: e.usage(item.task_id ?? ''),
    stops: task ? e.db.listNeedsYou({ status: 'resolved' }).filter((x) => x.task_id === task.id && x.payload.reason === 'lane_blocked') : [],
    pipeline: task?.block_index != null ? e.pipelineOf(task).name : null,
    stages: wayOf(e, task, train, r.ways), log: e.store.listItemLog(item.id), actions: itemActions(e, item),
  };
}
