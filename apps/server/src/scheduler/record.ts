// Trains and what became of them, worked out from the records. Nothing here
// asks git or GitHub, so a page can be read again on every change.

import {
  blockLabel, isRunOf, pipelineCautions,
  type Caution, type GateReport, type HistoryEntry, type HistoryResponse, type Item, type NeedsYouItem, type Pipeline, type PipelineBlock, type PipelineUsage,
  type Run, type Stage, type Task, type Train, type TrainDetail, type TrainLane, type TrainPhase, type TrainView,
} from '@relay/shared';
import { releaseCommand } from './blocks/release.js';
import { configuredChecks, type FlowEngine } from './engine.js';

const CARRIED = new Set<Task['status']>(['boarded', 'pr_ready', 'done']);
const LIVE = new Set<Task['status']>(['ready', 'running', 'verifying', 'repairing']);
const MOVING: Partial<Record<PipelineBlock['kind'], string>> = {
  check: '正在检查整趟车', review: '正在审查整趟车', confirm: '等你确认发车', merge: '正在合进主干', release: '正在发布',
};

const settled = (run: Run) => run.status === 'passed' || run.status === 'skipped';

/**
 * Where each block stands. A custom step finds its runs by id. The others name their kind only, so of two checks
 * the later run belongs to the later block.
 */
export function stagesOf(blocks: PipelineBlock[], runs: Run[], index: number | null): Stage[] {
  const own = runs.filter((x) => x.kind === 'block');
  return blocks.map((block, i): Stage => {
    const mine = own.filter((x) => isRunOf(x, block));
    const same = blocks.flatMap((x, at) => (x.kind === block.kind && x.id === block.id ? [at] : []));
    const failures = same[0] === i ? mine.filter((x) => x.status === 'failed').length : 0;
    const todo: Stage = { kind: block.kind, label: blockLabel(block), state: 'todo', summary: null, failures, started_at: null, ended_at: null, run_id: null };
    if (index === null || i > index) return todo;
    const behind = same.filter((at) => at < index);
    const last = mine.at(-1);
    // The position can move a moment before the result is written, hence "?? last".
    // A result at the block it stands on is from the round before; this one is still to come.
    const run = i < index ? mine.filter(settled).at(same.indexOf(i) - behind.length) ?? last : last && !settled(last) ? last : undefined;
    // Finished before runs were written down.
    if (!run) return i < index ? { ...todo, state: 'skipped', summary: '没有留下记录' } : todo;
    return {
      ...todo, state: run.status, summary: run.summary, started_at: run.started_at, ended_at: run.ended_at,
      run_id: run.log_ref ? run.id : null,
    };
  });
}

function laneState(task: Task, train: Train, over: boolean): TrainLane['state'] {
  if (CARRIED.has(task.status)) return 'aboard';
  if (over || train.merged_sha) return 'left';
  return LIVE.has(task.status) ? 'building' : 'stopped';
}

function lanesOf(e: FlowEngine, train: Train, over: boolean): TrainLane[] {
  return e.lanesOf(train).sort((a, b) => a.created_at - b.created_at || (a.lane_key ?? '').localeCompare(b.lane_key ?? '')).map((task) => ({
    task_id: task.id, key: task.lane_key ?? 'A', title: task.title, session_id: task.session_id, state: laneState(task, train, over),
    items: e.store.listItems({ taskId: task.id }), stages: stagesOf(e.blocksOf(task), e.store.listRuns({ taskId: task.id }), task.block_index ?? null),
    pull_request: e.lanePullRequest(task), builder: e.laneBuilder(task),
  }));
}

/** What really happened, as opposed to what the pipeline promises. */
function lookBack(lanes: TrainLane[], own: Stage[]): Caution[] {
  const out: Caution[] = [];
  const unchecked = lanes.filter((x) => !x.stages.some((s) => s.kind === 'check' && s.state === 'passed') && !own.some((s) => s.kind === 'check' && s.state === 'passed'));
  if (unchecked.length) out.push({ level: 'warn', text: lanes.length > 1 ? `${unchecked.length} 条 lane 没跑过检查命令` : '没跑过检查命令' });
  if (lanes.some((x) => x.stages.some((s) => s.kind === 'review' && s.state === 'skipped'))) out.push({ level: 'info', text: '有审查意见没有处理' });
  const failures = [...lanes.flatMap((x) => x.stages), ...own].reduce((n, s) => n + s.failures, 0);
  if (failures) out.push({ level: 'info', text: `中途失败过 ${failures} 次` });
  return out;
}

function cardsOf(e: FlowEngine, train: Train): NeedsYouItem[] {
  return e.db.listNeedsYou({}).filter((x) => x.payload.trainId === train.id && !x.task_id).sort((a, b) => a.created_at - b.created_at);
}

function phaseOf(e: FlowEngine, train: Train, lanes: TrainLane[], over: boolean, card: NeedsYouItem | undefined): { phase: TrainPhase; step: string } {
  if (train.status === 'aborted') return { phase: 'cancelled', step: '已取消' };
  if (over) return { phase: 'done', step: train.released_at ? '已发布' : e.trainMerges(train) ? `已合进 ${train.base_branch}` : '已结束' };
  if (card) {
    if (card.payload.reason !== 'confirm_departure' || card.payload.stopped) return { phase: 'stuck', step: '停下了，等你处理' };
    return { phase: 'asking', step: train.merged_sha ? '已合进主干，等你确认发布' : '等你确认发车' };
  }
  const retrying = e.retrying(train.id);
  if (retrying) return { phase: 'moving', step: retrying };
  const building = lanes.filter((x) => x.state === 'building').length;
  const leaving = train.status === 'verifying' || Boolean(train.merged_sha);
  if (building && !leaving) return { phase: 'boarding', step: `还有 ${building} 条 lane 没做完` };
  if (!lanes.some((x) => x.state === 'aboard')) return { phase: lanes.length ? 'stuck' : 'boarding', step: lanes.length ? 'lane 都停下了' : '还没有东西上车' };
  if (e.waitsForTime(train)) return { phase: 'boarding', step: '做完了，等发车时间' };
  const block = train.block_index != null ? e.trainBlocks(train)[train.block_index] : undefined;
  return { phase: 'moving', step: (block && (block.kind === 'custom' ? `正在跑「${blockLabel(block)}」` : MOVING[block.kind])) ?? '准备发车' };
}

export function trainView(e: FlowEngine, train: Train): TrainView {
  const over = e.trainOver(train);
  const lanes = lanesOf(e, train, over);
  const pipeline = e.trainPipeline(train);
  const blocks = e.trainBlocks(train);
  // A train that is over has gone through all of it, whatever was written down at the time.
  const done = over && train.status !== 'aborted';
  const stages = stagesOf(blocks, e.store.listRuns({ trainId: train.id }).filter((x) => !x.task_id), done ? blocks.length : train.block_index ?? null);
  const card = over ? undefined : cardsOf(e, train).filter((x) => x.status === 'pending').at(-1);
  const project = e.project(train.project_id);
  const aboard = lanes.filter((x) => x.state === 'aboard');
  const cautions: Caution[] = [];
  if (over) {
    cautions.push(...lookBack(aboard, stages));
    if (done && !blocks.some((x) => x.kind === 'confirm')) cautions.push({ level: 'info', text: '没有经过人工确认' });
    if (train.express && e.store.listRuns({ trainId: train.id, status: 'passed' }).some((x) => x.block === 'confirm' && x.summary?.startsWith('按 P00 规则'))) cautions.push({ level: 'info', text: '按 P00 规则自动上线，没有经过人工确认' });
    if (lanes.some((x) => x.state === 'left')) cautions.push({ level: 'info', text: `有 ${lanes.filter((x) => x.state === 'left').length} 条 lane 没赶上` });
  } else {
    if (train.express) cautions.push({ level: 'warn', text: 'P00：只带这一条，检查通过就直接合并和发布，不会先问你' });
    const stopped = lanes.filter((x) => x.state === 'stopped').length;
    if (stopped) cautions.push({ level: 'warn', text: `有 ${stopped} 条 lane 停下了，发车不会带上` });
    if (train.ci_status === 'fail') cautions.push({ level: 'warn', text: '班车 PR 的 CI 没通过' });
    const owed = [e.trainPullRequest(train), ...lanes.map((x) => x.pull_request)].find((x) => x?.sync_error);
    if (owed) cautions.push({ level: 'warn', text: `没同步到 GitHub：${owed.sync_error}`.slice(0, 160) });
    cautions.push(...pipelineCautions(pipeline, { hasChecks: configuredChecks(project), releaseCmd: project.config.releaseCmd, branch: train.base_branch,
      timed: e.store.listDepartures(project.id).some((x) => x.enabled) }));
  }
  return { train, ...phaseOf(e, train, lanes, over, card), pipeline: pipeline.name, stages, lanes, cautions, waiting_since: card?.created_at ?? null,
    timed: !over && !card && aboard.length > 0 && e.waitsForTime(train),
    held_by: !over && !card && aboard.length > 0 && train.status !== 'verifying' && !train.merged_sha ? e.pendingLanes(train).map((x) => x.title) : [] };
}

/** Which projects a pipeline is chosen for, and how the last lanes and trains that started with it went. */
export function pipelineUsage(e: FlowEngine, id: string): PipelineUsage {
  const now = e.store.getPipeline(id);
  const same = (p: Pick<Pipeline, 'lane' | 'train'> | null) => !p || !now || JSON.stringify([p.lane, p.train]) === JSON.stringify([now.lane, now.train]);
  return {
    projects: e.db.listProjects().filter((x) => e.store.pipelineFor(x).id === id).map((x) => ({ id: x.id, name: x.name })),
    recent: e.store.startedWith(id, 8).flatMap((x): PipelineUsage['recent'] => {
      if (x.kind === 'train') {
        const train = e.db.getTrain(x.id)!;
        return [{ kind: 'train', id: x.id, title: train.name, project_id: train.project_id, at: x.at, stages: trainView(e, train).stages,
          outdated: !same(e.store.pinnedPipeline('trains', x.id)), item_id: null }];
      }
      const task = e.db.getTask(x.id)!;
      return [{ kind: 'lane', id: x.id, title: task.title, project_id: task.project_id, at: x.at, outdated: !same(e.store.pinnedPipeline('tasks', x.id)),
        stages: stagesOf(e.blocksOf(task), e.store.listRuns({ taskId: x.id }), task.block_index ?? null), item_id: e.store.listItems({ taskId: x.id })[0]?.id ?? null }];
    }),
  };
}

/** Trains under way. One that never got a lane is nothing to look at. */
export function openTrains(e: FlowEngine, projectId?: string): TrainView[] {
  return e.db.listTrains(projectId).filter((x) => !e.trainOver(x) && e.lanesOf(x).length > 0).map((x) => trainView(e, x));
}

/** The checks behind a train: of the whole when it was checked as one, otherwise the worst of its lanes. */
export function checksOf(e: FlowEngine, train: Train, tasks: Task[]): TrainDetail['checks'] {
  const whole = e.db.listArtifacts(`train:${train.id}`).filter((x) => x.kind === 'gate_report').map((x) => x.meta.report as GateReport).at(-1);
  const checks = new Map<string, 'pass' | 'fail' | 'skipped'>();
  const rank = { skipped: 0, pass: 1, fail: 2 };
  for (const report of whole ? [whole] : tasks.map((x) => x.gate_report)) {
    for (const c of report?.checks ?? []) {
      const known = checks.get(c.label);
      if (!known || rank[c.status] > rank[known]) checks.set(c.label, c.status);
    }
  }
  return [...checks].map(([label, status]) => ({ label, status }));
}

function costOf(e: FlowEngine, taskIds: string[]): { cost_usd: number | null; tokens: number } {
  const all = taskIds.map((id) => e.usage(id));
  const priced = all.flatMap((x) => (x.cost_usd === null ? [] : [x.cost_usd]));
  const tokens = all.reduce((n, x) => n + x.tokens, 0);
  // Part of a sum would look like the whole.
  return { cost_usd: priced.length === all.length ? priced.reduce((n, x) => n + x, 0) : null, tokens };
}

const endOf = (train: Train, items: Item[], runs: Run[]) =>
  Math.max(train.released_at ?? 0, ...items.map((x) => x.closed_at ?? 0), ...runs.map((x) => x.ended_at ?? 0)) || train.updated_at;

export function trainDetail(e: FlowEngine, train: Train): TrainDetail {
  const view = trainView(e, train);
  const runs = e.store.listRuns({ trainId: train.id }).filter((x) => !x.task_id);
  const aboard = view.lanes.filter((x) => x.state === 'aboard');
  const over = view.phase === 'done' || view.phase === 'cancelled';
  return {
    ...view, runs, pull_request: e.trainPullRequest(train), needs: cardsOf(e, train),
    checks: checksOf(e, train, aboard.flatMap((x) => e.db.getTask(x.task_id) ?? [])),
    release_command: releaseCommand(e, e.project(train.project_id), train),
    ended_at: over ? endOf(train, aboard.flatMap((x) => x.items), runs) : null, usage: costOf(e, view.lanes.map((x) => x.task_id)),
  };
}

// ---- What is over ----

type Draft = Omit<HistoryEntry, 'cautions' | 'cost_usd' | 'tokens'> & { train?: Train; task?: Task };

function drafts(e: FlowEngine, projectId?: string): Draft[] {
  const closed = e.store.listItems({ projectId }).filter((x) => x.closed_at);
  const trains = new Map(e.db.listTrains(projectId).filter((x) => e.trainOver(x)).map((x) => [x.id, x]));
  const tasks = new Map(e.db.listTasks({ projectId }).map((x) => [x.id, x]));
  const groups = new Map<string, Item[]>();
  for (const x of closed) {
    const key = x.train_id && trains.has(x.train_id) ? x.train_id : x.task_id && tasks.has(x.task_id) ? x.task_id : x.id;
    groups.set(key, [...groups.get(key) ?? [], x]);
  }
  return [...groups].map(([id, items]): Draft => {
    const train = trains.get(id); const task = tasks.get(id);
    const ended = Math.max(...items.map((x) => x.closed_at!));
    const pr = train ? e.trainPullRequest(train) : task ? e.lanePullRequest(task) : null;
    const done = items.some((x) => x.status === 'done');
    const note = items.find((x) => x.status === (done ? 'done' : 'cancelled'))?.note ?? null;
    const base = {
      id, project_id: items[0].project_id, note, items, ended_at: ended, started_at: Math.min(...items.map((x) => x.created_at)),
      pull_request: pr && { number: pr.number, remote_number: pr.remote_number, remote_url: pr.remote_url },
    };
    if (train) {
      return {
        ...base, train, kind: 'train', title: train.name, outcome: train.status === 'aborted' ? 'cancelled' : train.released_at ? 'released' : 'merged',
        ended_at: train.released_at ?? ended, sha: train.merged_sha ?? null, branch: train.base_branch,
      };
    }
    return {
      ...base, ...(task ? { task } : {}), kind: task ? 'lane' : 'item', title: items.length > 1 && task ? task.title : items[0].title, outcome: done ? 'merged' : 'cancelled',
      sha: done && task ? pr?.merge_sha ?? task.candidate_sha : null, branch: done ? pr?.base_branch ?? null : null,
    };
  }).sort((a, b) => b.ended_at - a.ended_at);
}

/** "#12", a commit, a pull request, or words of a title. */
function matches(x: Draft, query: string): boolean {
  const number = /^#?(\d+)$/.exec(query)?.[1];
  if (number && (x.items.some((i) => i.number === Number(number)) || [x.pull_request?.number, x.pull_request?.remote_number].includes(Number(number)))) return true;
  if (/^[0-9a-f]{6,40}$/.test(query) && [x.sha, ...x.items.map((i) => i.commit_sha)].some((sha) => sha?.startsWith(query))) return true;
  return [x.title, ...x.items.map((i) => i.title)].some((text) => text.toLowerCase().includes(query));
}

export function history(e: FlowEngine, filter: { projectId?: string; query?: string; limit: number }): HistoryResponse {
  const query = filter.query?.trim().toLowerCase() ?? '';
  const all = drafts(e, filter.projectId).filter((x) => !query || matches(x, query));
  return {
    total: all.length,
    entries: all.slice(0, filter.limit).map(({ train, task, ...x }): HistoryEntry => {
      if (train) {
        const view = trainView(e, train);
        return { ...x, cautions: view.cautions, ...costOf(e, view.lanes.map((l) => l.task_id)) };
      }
      if (!task) return { ...x, cautions: [], cost_usd: 0, tokens: 0 };
      const stages = stagesOf(e.blocksOf(task), e.store.listRuns({ taskId: task.id }), task.block_index ?? null);
      const lane = { task_id: task.id, key: '', title: '', session_id: null, state: 'aboard' as const, items: x.items, stages, pull_request: null };
      return { ...x, cautions: x.outcome === 'merged' ? lookBack([lane], []) : [], ...costOf(e, [task.id]) };
    }),
  };
}

