// A lane keeps the pipeline it was begun with. When that one was edited since,
// its remaining steps may be different ones: here is where the lane would stand
// in the new version, and the way over, which only a person takes.
//
// A finished lane may also be on its way without Relay, in a pull request that
// a chat or the project's own script has put together. Git knows: its commits
// are in there.

import { BLOCK_INFO, REPLACED_PIPELINES, blockLabel, type CarriedBy, type NewerPipeline, type Pipeline, type PipelineBlock, type Project, type Task } from '@relay/shared';
import { isAncestor, listOpenPullRequests, revParse } from '../git/index.js';
// First: the blocks need the engine to be loaded before them.
import { enabled, errorText, type FlowEngine } from './engine.js';
import { openTrain } from './blocks/prepare.js';
import { LIVE, change, isOpen } from './change.js';
import { TaskAdmissionError } from './queue.js';

const refuse = (message: string, code: string, status = 409) => new TaskAdmissionError(message, code, status);
const has = (list: PipelineBlock[], kind: PipelineBlock['kind']) => list.some((x) => x.kind === kind);
const same = (a: PipelineBlock | undefined, b: PipelineBlock | undefined) => a?.kind === b?.kind && (a?.kind !== 'custom' || a.id === b?.id);
/** Finished, and by its own pipeline there is nothing left to do but to wait for a person. */
const waits = (task: Task) => task.status === 'pr_ready' && !task.train_id;

export interface Ahead { pipeline: Pipeline; at: number }
/** Where a lane stands against what its pipeline, or the project, says now. */
export type Standing = Ahead & { other: boolean; blocked?: string };

const steps = (p: Pick<Pipeline, 'lane' | 'train'>) => JSON.stringify([enabled(p.lane), enabled(p.train)]);

/** null when the lane goes the way it would go if it were begun now, or there is nothing left for it to do. */
export function standingOf(e: FlowEngine, task: Task): Standing | null {
  if (task.block_index == null || !(waits(task) || LIVE.has(task.status))) return null;
  const old = e.store.pinnedPipeline('tasks', task.id);
  if (!old) return null;
  const chosen = e.store.pipelineFor(e.project(task.project_id));
  // Begun with a shipped one that is gone: what stands in its place is not a newer version of it.
  const replaced = REPLACED_PIPELINES[old.id];
  if (replaced === chosen.id) return null;
  // Its own pipeline was edited; or it is as it was, and the project uses another by now.
  const own = replaced ? null : e.store.getPipeline(old.id);
  const next = own && steps(own) !== steps(old) ? own : chosen;
  const other = next.id !== old.id;
  // A new name or a step nobody has to walk changes nothing; another pipeline is said even when its lanes are alike.
  if (!other && steps(old) === steps(next)) return null;
  const cannot = (blocked: string): Standing => ({ pipeline: next, at: 0, other, blocked });
  const [from, to] = [enabled(old.lane), enabled(next.lane)];
  const toTrain = enabled(next.train);
  if (waits(task) && e.carried.has(task.id)) return null;
  // What it has boarded, or opened, cannot be taken back; a train without a shared branch is joined at the start only.
  if (has(from, 'merge') && !has(to, 'merge')) return cannot('这组是按「合并上车」开工的，新的步骤里 lane 不合并');
  if (toTrain.length && !has(to, 'merge') && !task.train_id) return cannot('新的步骤要单独开 PR 再由班车发布，只能从开工时加入');
  if (waits(task)) {
    const built = to.findIndex((x) => x.kind === 'develop');
    let at = built + 1;
    while (at < to.length && from.some((x) => same(x, to[at]))) at += 1;
    return built >= 0 && at < to.length ? { pipeline: next, at, other } : null;
  }
  const at = task.block_index; const now = from[at]?.kind;
  if (!now) return null;
  if (now === 'prepare') return cannot('正在准备工作树，稍后再换');
  if (now === 'merge' || now === 'open_pr') return cannot(`已经走到「${BLOCK_INFO[now].label}」，这一步换不了`);
  return from.slice(0, at + 1).every((x, i) => same(x, to[i]) && (x.agent === 'codex') === (to[i].agent === 'codex'))
    ? { pipeline: next, at, other } : cannot('做过的步骤和新的对不上。中断它以后，可以用「换流水线重做」');
}

/** Where the lane would go on in the pipeline as it is now; null when nothing changed for it, or it cannot go over. */
export function aheadOf(e: FlowEngine, task: Task): Ahead | null {
  const x = standingOf(e, task);
  return x && !x.blocked ? { pipeline: x.pipeline, at: x.at } : null;
}

/** The same in words, for the home page. */
export function newerOf(e: FlowEngine, task: Task): NewerPipeline | null {
  const ahead = standingOf(e, task);
  if (!ahead) return null;
  const { pipeline, at, other, blocked } = ahead;
  const extra = other ? { other } : {};
  if (blocked) return { id: pipeline.id, name: pipeline.name, next: [], waits: waits(task), unasked: [], ...extra, blocked };
  const project = e.project(task.project_id); const branch = project.default_base_branch || 'main';
  const train = enabled(pipeline.train);
  const release = train.find((x) => x.kind === 'release');
  const releases = Boolean(release && (release.command?.trim() || project.config.releaseCmd?.trim()));
  const lane = enabled(pipeline.lane).slice(waits(task) ? at : at + 1).map((x) => (x.kind === 'merge' ? '合上班车' : blockLabel(x)));
  const rest = train.map((x) => (x.kind === 'merge' ? `合进 ${branch}` : x.kind === 'release' && !releases ? '发布（没配命令，会跳过）' : x.kind === 'check' ? '整趟车检查' : blockLabel(x)));
  const alone = !has(train, 'confirm') && !e.store.listDepartures(project.id).some((x) => x.enabled);
  return { id: pipeline.id, name: pipeline.name, next: [...lane, ...rest], waits: waits(task),
    unasked: alone ? [has(train, 'merge') && `合进 ${branch}`, releases && '运行发布命令'].filter((x): x is string => Boolean(x)) : [], ...extra };
}

// ---- Pull requests that carry a lane along ----

/** Looks again which finished lanes of a project are in somebody else's open pull request. Throws when GitHub cannot be asked. */
export async function lookForCarriers(e: FlowEngine, project: Project): Promise<void> {
  const lanes = e.db.listTasks({ projectId: project.id }).flatMap((task) => {
    const pr = waits(task) ? e.lanePullRequest(task) : null;
    return pr?.state === 'open' && pr.remote_number && pr.head_sha ? [{ task, pr }] : [];
  });
  const found = new Map<string, CarriedBy>();
  if (lanes.length) {
    const own = new Set(e.store.listPullRequests({ projectId: project.id }).map((x) => x.remote_number));
    const others = (await listOpenPullRequests(project.cwd, e.gh(project))).filter((x) => !own.has(x.number) && x.base === lanes[0].pr.base_branch);
    const o = e.git(project);
    if (others.length && !await e.fetch(project)) throw new Error('没能拉取远端');
    for (const other of others) {
      const head = await revParse(project.cwd, `refs/remotes/origin/${other.head}`, o);
      if (head) for (const { task, pr } of lanes) {
        if (!found.has(task.id) && await isAncestor(project.cwd, pr.head_sha!, head, o)) found.set(task.id, { number: other.number, url: other.url, title: other.title });
      }
    }
  }
  if (e.stopped) return;
  for (const { task, pr } of lanes) {
    const [was, now] = [e.carried.get(task.id), found.get(task.id)];
    if (was?.number === now?.number || !waits(e.db.getTask(task.id)!)) continue;
    if (now) e.carried.set(task.id, now); else e.carried.delete(task.id);
    for (const x of e.laneItems(task).filter(isOpen)) e.setItem(x.id, { note: now ? `已并进 PR #${now.number}` : `GitHub #${pr.remote_number} 已开好` });
  }
  const open = new Set(lanes.map((x) => x.task.id));
  for (const id of e.carried.keys()) if (!open.has(id) && e.db.getTask(id)?.project_id === project.id) e.carried.delete(id);
}

export async function pollCarriers(e: FlowEngine): Promise<void> {
  const ids = new Set(e.db.listTasks().filter(waits).map((x) => x.project_id));
  for (const id of [...e.carried.keys()]) if (!waits(e.db.getTask(id) ?? { status: 'done', train_id: null } as Task)) e.carried.delete(id);
  for (const id of ids) {
    const project = e.db.getProject(id);
    if (project && !e.stopped && (await e.access(project)).state === 'github') await lookForCarriers(e, project).catch(() => {});
  }
}

// ---- Going over ----

/** All of these lanes go on by the new version. Those that were finished leave together, on one train. */
export async function goByNewer(e: FlowEngine, ids: string[]): Promise<{ lanes: number }> {
  const read = () => ids.map((id) => {
    const task = e.db.getTask(id);
    if (!task) throw refuse('任务不存在', 'NOT_FOUND', 404);
    const carried = e.carried.get(id);
    if (carried) throw refuse(`lane ${task.lane_key ?? 'A'} 已经并进 PR #${carried.number}，不用再走一遍`, 'CARRIED');
    const ahead = aheadOf(e, task);
    if (!ahead) throw refuse(`lane ${task.lane_key ?? 'A'} 已经按新流程在走，或者现在换不过去`, 'NOTHING_NEW');
    return { task, ...ahead };
  });
  const first = read();
  const project = e.project(first[0].task.project_id);
  if (first.some((x) => x.task.project_id !== project.id || x.pipeline.id !== first[0].pipeline.id)) throw refuse('一次只能换同一个项目、同一条流水线的', 'MIXED', 400);
  let train: string | null = null;
  if (first.some((x) => waits(x.task))) {
    const access = await e.access(project, true);
    // Sent out twice would be worse than waiting for GitHub.
    if (access.offline) throw refuse('连不上 GitHub，没法确认是不是已经有人在发布，稍后再试', 'OFFLINE', 502);
    if (access.state === 'github') {
      try { await lookForCarriers(e, project); } catch (err) { throw refuse(`没法确认是不是已经有人在发布，稍后再试：${errorText(err).slice(0, 200)}`, 'OFFLINE', 502); }
    }
    const { pipeline } = read()[0];
    if (enabled(pipeline.train).length) train = (await e.serial(`${project.id}:refs`, async () => { await e.fetch(project); return openTrain(e, project, null, pipeline); })).id;
  }
  const lanes = read();
  change(e, (c) => {
    for (const { task, pipeline, at } of lanes) {
      const done = waits(task);
      e.store.pinPipeline('tasks', task.id, pipeline);
      c.task(task.id, done ? { status: 'verifying', block_index: at, train_id: train } : {});
      for (const x of e.laneItems(task).filter(isOpen)) {
        c.item(x.id, done ? { status: 'doing', note: null, train_id: train } : {});
        e.store.addItemLog(x, { action: 'pipeline', note: '', detail: `换成现在的「${pipeline.name}」，从「${BLOCK_INFO[enabled(pipeline.lane)[at].kind].label}」起按新的步骤走` });
      }
    }
  });
  for (const { task, pipeline } of lanes) {
    e.note(task.session_id, `lane ${task.lane_key ?? 'A'} 改按新的「${pipeline.name}」往下走，做完的步骤不重跑。`);
    void e.kickLane(task.id);
  }
  return { lanes: lanes.length };
}
