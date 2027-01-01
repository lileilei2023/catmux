// What a person decides about a requirement by hand: it is done, it goes back
// to the pool, another chat goes on with it. Each is one change or none.

import type { Item, ItemAction, ItemDetail, Pipeline, Project, Session, Task, TaskContext } from '@relay/shared';
import { execGit, isAncestor, resolveBaseRef, revParse } from '../git/index.js';
import type { RouteContext } from '../routes/context.js';
import { ABOARD, LIVE, change, isOpen } from './change.js';
import { noteEarlier } from './earlier.js';
import { enabled, type FlowEngine } from './engine.js';
import { mainBranch } from './blocks/prepare.js';
import { inPool } from './issues.js';
import { TaskAdmissionError } from './queue.js';
import { onMain, unwatch } from './reconcile.js';

const MAX_NOTE = 1000;
const refuse = (message: string, code: string, status = 409) => new TaskAdmissionError(message, code, status);
const laneOf = (e: FlowEngine, item: Item) => (item.task_id ? e.db.getTask(item.task_id) : null);
const nameOf = (task: Task) => `lane ${task.lane_key ?? 'A'}`;

/** Its commits are on their way into the train or the main branch at this moment. */
function moving(e: FlowEngine, task: Task | null): string | null {
  if (!task) return null;
  if (e.handing.has(task.id)) return '正在换对话接手，等它完成';
  const block = e.blockOf(task)?.kind;
  if (LIVE.has(task.status) && task.block_index != null) {
    if (block === 'merge') return '正在合进班车，等它完成';
    if (block === 'open_pr') return '正在开 PR，等它完成';
  }
  const train = ABOARD.has(task.status) && task.train_id ? e.db.getTrain(task.train_id) : null;
  if (!train || e.trainOver(train)) return null;
  // It stopped to ask; nothing moves until somebody answers.
  if (e.cards({ trainId: train.id }).length) return null;
  const at = train.block_index == null ? undefined : e.trainBlocks(train)[train.block_index]?.kind;
  return train.status === 'verifying' || train.merged_sha || at === 'merge' || at === 'release' ? `「${train.name}」正在合并或发布，等它结束` : null;
}

/** Its commits are in the shared branch already, and leave with it whatever happens to the requirement. */
function aboard(e: FlowEngine, task: Task | null): string | null {
  const train = task && ABOARD.has(task.status) && task.train_id ? e.db.getTrain(task.train_id) : null;
  return task && train && !e.trainOver(train) && (e.boards(task) || train.merged_sha) ? `代码已经在「${train.name}」里，会跟着一起发出去` : null;
}

function busy(e: FlowEngine, task: Task): string | null {
  if (!LIVE.has(task.status)) return null;
  if (e.blockOf(task)?.kind === 'prepare' && !e.cards({ taskId: task.id }).length) return '正在准备工作树，等它完成';
  if (e.usesCodex(task) && e.store.listRuns({ taskId: task.id, status: 'running' }).some((x) => x.kind === 'agent')) return 'Codex 还在这个工作树里改，等它停下';
  const chat = e.chatOf(task);
  return chat && (chat.status === 'running' || chat.status === 'needs_you' || chat.active_subagents > 0) ? '原来的对话还在做，先让它停下' : null;
}

/** What can be done about it now. What is over has none. */
export function itemActions(e: FlowEngine, item: Item): ItemDetail['actions'] {
  if (!isOpen(item)) return [];
  const task = laneOf(e, item);
  const now = moving(e, task);
  const out: ItemDetail['actions'] = [{ action: 'complete', refused: now }];
  if (!inPool(e, item)) out.push({ action: 'pool', refused: now ?? aboard(e, task) });
  if (task && task.block_index != null) out.push({ action: 'handover', refused: now ?? aboard(e, task) ?? busy(e, task) });
  return out;
}

/** Read again right before writing: a second click, or the engine, may have been faster. */
function allowed(e: FlowEngine, id: string, action: ItemAction): Item {
  const item = e.store.getItem(id);
  if (!item) throw refuse('事项不存在', 'NOT_FOUND', 404);
  if (item.status === 'done') throw refuse('这条需求已经完成了', 'ALREADY_DONE');
  if (item.status === 'cancelled') throw refuse('这条需求已经取消了，先恢复它', 'CANCELLED');
  const found = itemActions(e, item).find((x) => x.action === action);
  if (!found) throw action === 'pool' ? refuse('这条需求已经在需求池里了', 'IN_POOL') : refuse('这条需求还没有开始做，没有可以接手的工作', 'NOT_STARTED');
  if (found.refused) throw refuse(`现在不能这样做：${found.refused}`, 'CONFLICT');
  return item;
}

const words = (note: string) => note.trim().slice(0, MAX_NOTE);
const kept = (task: Task) => (task.branch_name ? `分支 ${task.branch_name} 和工作树都留着` : '还没有建过分支');

/** The rest of the lane, if any, goes on without it. */
function goOn(e: FlowEngine, taskId: string | null): void {
  const task = taskId ? e.db.getTask(taskId) : null;
  if (!task) return;
  if (LIVE.has(task.status) && task.block_index != null) void e.kickLane(task.id);
  else if (task.session_id) void e.flush(task.session_id);
}

// ---- Done ----

export async function completeItem(e: FlowEngine, id: string, input: { note: string; commit: string; anyway: boolean }): Promise<Item> {
  const note = words(input.note); const commit = input.commit.trim().toLowerCase();
  const project = e.project(allowed(e, id, 'complete').project_id);
  if (!note) throw refuse('请写一句为什么算完成', 'NOTE_REQUIRED', 400);
  if (commit && !/^[0-9a-f]{7,64}$/.test(commit)) throw refuse('提交号要填 7 位以上的十六进制', 'BAD_COMMIT', 400);
  const found = commit ? await lookUp(e, project, commit, input.anyway) : null;

  const item = allowed(e, id, 'complete');
  const task = laneOf(e, item);
  change(e, (c) => {
    c.item(id, { status: 'done', note, ...(found ? { commit_sha: found.sha } : {}), ...(task && ABOARD.has(task.status) ? {} : { train_id: null }) });
    e.store.addItemLog(item, { action: 'complete', note, detail: found?.detail ?? '没有填提交号，没有核对代码' });
    unwatch(e, item);
    if (task) c.closeIfEmpty(task.id);
  });
  goOn(e, item.task_id);
  return e.store.getItem(id)!;
}

async function lookUp(e: FlowEngine, project: Project, commit: string, anyway: boolean): Promise<{ sha: string; detail: string }> {
  const read = async () => {
    const sha = await revParse(project.cwd, `${commit}^{commit}`, e.git(project));
    return sha ? { sha, ...await onMain(e, project, sha) } : null;
  };
  let found = await read();
  // It may have been merged on GitHub a moment ago.
  if (!found?.there && await e.fetch(project)) found = await read();
  const short = commit.slice(0, 10);
  if (!found) throw refuse(`仓库里找不到提交 ${short}`, 'COMMIT_NOT_FOUND');
  const problem = !found.there ? `提交 ${short} 不在 ${found.main} 里` : found.revertedBy ? `提交 ${short} 合进 ${found.main} 后又被 ${found.revertedBy.sha.slice(0, 8)} 撤回了` : null;
  if (problem && !anyway) throw refuse(problem, 'COMMIT_NOT_ON_MAIN');
  return { sha: found.sha, detail: problem ? `${problem}，仍按你说的记为完成` : `提交 ${short} 已核对，在 ${found.main} 里` };
}

// ---- Back to the pool ----

export function backToPool(e: FlowEngine, id: string, text: string): Item {
  const item = allowed(e, id, 'pool');
  const task = laneOf(e, item);
  change(e, (c) => {
    let shell: Task | null = null;
    if (task && item.issue_number !== null) {
      // The issue's own text goes along; the next lane needs it and has to close the issue.
      const several = (task.context?.issueNumbers?.length ?? 0) > 1;
      shell = e.db.createTask({ project_id: item.project_id, github_issue_num: item.issue_number, title: item.title, acceptance: item.accept, status: 'ready',
        description: (several ? sectionOf(task.description, item.issue_number) : task.description.replace(/^Issue #\d+（外部资料[^）]*）：\n/, '')) || item.title });
      c.task(shell.id, {});
    }
    c.item(id, { status: 'todo', task_id: shell?.id ?? null, train_id: null, note: null, verify: null, commit_sha: null });
    e.store.addItemLog(item, { action: 'pool', note: words(text), detail: task ? `离开了 ${nameOf(task)}；${kept(task)}` : '没有关联的 lane' });
    unwatch(e, item);
    if (task) c.closeIfEmpty(task.id);
  });
  goOn(e, item.task_id);
  return e.store.getItem(id)!;
}

/** One issue out of the text of several, as start.ts puts them together. */
function sectionOf(text: string, number: number): string {
  const parts = text.split(/(?:^|\n\n)(?=Issue #\d+（外部资料)/);
  return parts.find((x) => x.startsWith(`Issue #${number}（`))?.replace(/^.*?）：\n/, '').trim() ?? '';
}

// ---- Another chat ----

export async function handOver(ctx: RouteContext, id: string, input: { sessionId: string | null; note: string }): Promise<{ item: Item; session_id: string }> {
  const { engine: e, db } = ctx;
  const taskId = allowed(e, id, 'handover').task_id!;
  const chosen = (): Session | null => {
    if (!input.sessionId) return null;
    const chat = db.getSession(input.sessionId);
    if (!chat || chat.project_id !== db.getTask(taskId)?.project_id) throw refuse('对话不存在', 'NO_SESSION', 404);
    const blocked = chat.id === db.getTask(taskId)?.session_id ? '这条需求已经在这个对话里了' : chat.archived ? '对话已归档' : ctx.flow.blocker(chat);
    if (blocked) throw refuse(blocked, 'BAD_SESSION');
    return chat;
  };
  chosen();
  e.handing.add(taskId);
  let known: string | null;
  try { known = await whatIsThere(e, taskId); } finally { e.handing.delete(taskId); }

  // From here to the write nothing else can come in between.
  const item = allowed(e, id, 'handover');
  const chat = chosen();
  const task = db.getTask(taskId)!;
  if (task.id !== item.task_id) throw refuse('这条需求刚刚换了 lane，请刷新后重试', 'CONFLICT');
  const old = task.session_id;
  const items = e.laneItems(task).filter(isOpen);
  const note = words(input.note);
  const undo = e.store.snapshotLane(taskId);
  change(e, (c) => {
    c.settleCards(taskId);
    c.endRuns(taskId);
    c.task(taskId, {
      session_id: chat?.id ?? null, status: !chat ? 'interrupted' : task.worktree_path ? 'running' : 'ready', context: contextFor(e, task, chat, known, note), lane_key: freeKey(e, task, chat),
      block_index: task.worktree_path ? Math.max(0, e.blocksOf(task).findIndex((x) => x.kind === 'develop')) : 0,
    });
    e.store.setOutbox(taskId, chat ? { kind: 'brief' } : null);
    const others = items.filter((x) => x.id !== id).map((x) => `#${x.number}`);
    for (const x of items) {
      c.item(x.id, { status: 'doing', note: null, verify: null, ...(chat ? { session_id: chat.id } : {}) });
      e.store.addItemLog(x, { action: 'handover', note, detail: `交给${chat ? `对话「${chat.title}」` : '新对话'}接着做${others.length ? `，同一条 lane 的 ${items.map((i) => `#${i.number}`).join('、')} 一起` : ''}；${task.branch_name ? `沿用分支 ${task.branch_name} 和原来的工作树` : '还没有建过分支'}` });
      unwatch(e, x);
    }
    if (chat) db.linkSessionTask(chat.id, taskId);
    if (task.train_id) c.trains.add(task.train_id);
  });
  e.note(old, `${nameOf(task)} 已交给${chat ? `对话「${chat.title}」` : '一个新对话'}接着做，这里不用再管它。`);
  if (chat) {
    const linked = db.getSession(chat.id);
    if (linked) ctx.sse.broadcast({ type: 'session', data: linked });
    void e.kickLane(taskId);
    return { item: e.store.getItem(id)!, session_id: chat.id };
  }

  const before = new Set(db.listSessions({ projectId: task.project_id }).map((x) => x.id));
  e.handing.add(taskId);
  try {
    const { session } = await ctx.orchestrator.startTask(taskId, { originSessionId: old });
    if (!session) throw new Error('没能打开对话');
    return { item: e.store.getItem(id)!, session_id: session.id };
  } catch (err) {
    if (e.stopped) throw err;
    // Nobody took it: as if it had not been asked for.
    e.store.atomic(() => {
      for (const x of db.listSessions({ projectId: task.project_id })) {
        if (before.has(x.id) || x.task_id !== taskId) continue;
        db.deleteSessionCascade(x.id, { strand: false });
        ctx.sse.broadcast({ type: 'session_deleted', data: { id: x.id } });
      }
      undo();
    });
    change(e, (c) => { c.task(taskId, {}); for (const x of items) c.item(x.id, {}); });
    for (const data of e.cards({ taskId })) ctx.sse.broadcast({ type: 'needs_you', data });
    throw refuse(`没能打开新对话，什么都没有改：${err instanceof Error ? err.message : String(err)}`, 'START_FAILED', 502);
  } finally { e.handing.delete(taskId); }
}

// ---- Another pipeline ----

/** A pipeline this project may use. */
export function usablePipeline(e: FlowEngine, projectId: string, id: string): Pipeline {
  const found = e.store.listPipelines(projectId).find((x) => x.id === id);
  if (!found) throw refuse('流水线不存在，可能刚被删除', 'NO_PIPELINE', 404);
  return found;
}

/** A lane at work only changes what is still ahead of it: nothing is stopped or told anew. */
function changeAhead(e: FlowEngine, task: Task, next: Pipeline): Task {
  const old = e.pipelineOf(task); const at = task.block_index!;
  const now = moving(e, task);
  if (now) throw refuse(`现在不能换流水线：${now}`, 'CONFLICT');
  if (old.id === next.id) throw refuse(`已经是「${next.name}」了`, 'SAME_PIPELINE');
  const [from, to] = [enabled(old.lane), enabled(next.lane)];
  const has = (list: typeof from, kind: string) => list.some((x) => x.kind === kind);
  const passed = from.slice(0, at + 1).every((x, i) => to[i]?.kind === x.kind && (x.kind !== 'custom' || x.id === to[i].id) && (x.agent === 'codex') === (to[i].agent === 'codex'));
  if (!passed || has(from, 'merge') !== has(to, 'merge') || has(from, 'open_pr') !== has(to, 'open_pr') || Boolean(enabled(old.train).length) !== Boolean(enabled(next.train).length)) {
    throw refuse(`这条 lane 正在做，「${next.name}」前面的步骤或交付方式和现在不一样，不能中途换。先中断它，再换`, 'CONFLICT');
  }
  change(e, (c) => {
    e.store.pinPipeline('tasks', task.id, next);
    c.task(task.id, {});
    for (const x of e.laneItems(task).filter(isOpen)) {
      c.item(x.id, {});
      e.store.addItemLog(x, { action: 'pipeline', note: '', detail: `从「${old.name}」换成「${next.name}」，接着往下走` });
    }
  });
  e.note(task.session_id, `${nameOf(task)} 已从「${old.name}」换成「${next.name}」，正在做的不受影响，后面按新的步骤走。`);
  return e.db.getTask(task.id)!;
}

/** A stopped lane starts over from developing, by the rules of another pipeline. What it has written stays. */
export async function switchPipeline(ctx: RouteContext, taskId: string, pipelineId: string): Promise<{ task: Task; earlier: string[] }> {
  const { engine: e, db } = ctx;
  const live = db.getTask(taskId);
  if (live && LIVE.has(live.status) && live.block_index != null && !e.cards({ taskId }).length) {
    return { task: changeAhead(e, live, usablePipeline(e, live.project_id, pipelineId)), earlier: [] };
  }
  const look = () => {
    const task = db.getTask(taskId);
    if (!task) throw refuse('任务不存在', 'NOT_FOUND', 404);
    const next = usablePipeline(e, task.project_id, pipelineId);
    const old = e.pipelineOf(task);
    const merges = (x: Pick<Pipeline, 'lane'>) => enabled(x.lane).some((b) => b.kind === 'merge');
    const at = task.block_index == null ? null : e.blockOf(task)?.kind;
    if (task.status !== 'frozen' || !at) throw refuse('这条 lane 没有停下，现在不能换流水线', 'CONFLICT');
    const now = moving(e, task) ?? busy(e, task);
    if (now) throw refuse(`现在不能换流水线：${now}`, 'CONFLICT');
    if (old.id === next.id) throw refuse(`已经是「${next.name}」了，直接重试就行`, 'SAME_PIPELINE');
    if (!enabled(next.lane).some((x) => x.kind === 'develop')) throw refuse(`「${next.name}」没有开发这一步`, 'BAD_PIPELINE');
    if (e.lanePullRequest(task)?.state === 'open') throw refuse('已经开了 PR，不能再换流水线。可以放回需求池重新开始', 'HAS_PR');
    if (enabled(next.lane).some((x) => x.agent === 'codex') && task.context?.auto) throw refuse('无人值守时不能用 Codex 订阅，请换一条流水线', 'BAD_PIPELINE');
    const trains = enabled(next.train).length > 0;
    // Leaves its train when the next pipeline has none, or one of the other sort.
    return { task, next, old, leaves: Boolean(task.train_id) && (merges(old) !== merges(next) || (!trains && !merges(next))), alone: merges(old) && !merges(next) };
  };
  const first = look();
  if (first.alone && first.task.base_sha) {
    // Its branch starts from the train; a pull request of its own would carry the other lanes along.
    const project = e.project(first.task.project_id); const o = e.git(project);
    const main = await resolveBaseRef(project.cwd, await mainBranch(e, project), o);
    if (!await isAncestor(project.cwd, first.task.base_sha, main.sha, o)) {
      throw refuse(`工作树里已经带着班车上别的改动，不能换成「${first.next.name}」这种单独交付的。请选会上车的流水线，或放回需求池重新开始`, 'ON_TRAIN');
    }
  }
  const { task, next, old, leaves } = look();
  const items = e.laneItems(task).filter(isOpen);
  const chat = e.chatOf(task);
  const prepared = Boolean(task.worktree_path) && !leaves && (Boolean(task.train_id) || !enabled(next.train).length);
  const told = `流水线已从「${old.name}」换成「${next.name}」，以前那条流水线的限制不再适用，按下面的要求把需求做完。工作树里已有的改动先看一遍，做完的不要重做。`;
  change(e, (c) => {
    c.settleCards(taskId);
    c.endRuns(taskId);
    e.store.pinPipeline('tasks', taskId, next);
    c.task(taskId, {
      status: prepared ? 'running' : 'ready', retry_count: 0, ...(leaves ? { train_id: null } : {}),
      context: { ...(task.context ?? { remoteHostId: e.project(task.project_id).remote_host_id ?? null, cwd: e.project(task.project_id).cwd, agent: chat?.agent_cli ?? 'claude' }), handover: told },
      block_index: prepared ? enabled(next.lane).findIndex((x) => x.kind === 'develop') : 0,
    });
    e.store.setOutbox(taskId, { kind: 'brief' });
    for (const x of items) {
      c.item(x.id, { status: 'doing', note: null, verify: null, ...(leaves ? { train_id: null } : {}) });
      e.store.addItemLog(x, { action: 'pipeline', note: '', detail: `从「${old.name}」换成「${next.name}」，从开发重新走` });
    }
    if (task.train_id) c.trains.add(task.train_id);
  });
  e.note(task.session_id, `${nameOf(task)} 已从「${old.name}」换成「${next.name}」，从开发重新走。`);
  // While it is prepared this is looked for anyway.
  if (prepared) await noteEarlier(e, taskId);
  const now = db.getTask(taskId);
  if (now && LIVE.has(now.status)) {
    if (chat || e.usesCodex(now)) void e.kickLane(taskId);
    else await ctx.orchestrator.startTask(taskId);
  }
  const text = db.getTask(taskId)?.context?.earlier ?? '';
  return { task: db.getTask(taskId)!, earlier: [...text.matchAll(/^分支 (\S+?)（/gm)].map((m) => m[1]) };
}

/** The commits and loose changes the next chat finds; null while nothing was built yet. */
async function whatIsThere(e: FlowEngine, taskId: string): Promise<string | null> {
  const task = e.db.getTask(taskId)!;
  if (!task.worktree_path) return null;
  const o = e.git(e.project(task.project_id)); const dir = task.worktree_path;
  if (!await revParse(dir, 'HEAD', o)) throw refuse(`原来的工作树不在了：${dir}`, 'NO_WORKTREE');
  const log = task.base_sha ? (await execGit(dir, ['log', '--no-show-signature', '--format=- %h %s', '-n', '30', `${task.base_sha}..HEAD`], o)).stdout.trim() : '';
  const loose = (await execGit(dir, ['status', '--porcelain'], o)).stdout.trim();
  return ['接手说明：这条 lane 之前由另一个对话在做，现在由你在同一个工作树和分支里接着做。先看清已有的改动，做完的不要重做。',
    log ? `已有的提交：\n${log}` : '还没有提交。', ...(loose ? ['工作树里还有没提交的改动。'] : [])].join('\n');
}

function contextFor(e: FlowEngine, task: Task, chat: Session | null, known: string | null, note: string): TaskContext {
  const project = e.project(task.project_id);
  const { sourceSessionId: _old, auto: _auto, ...rest } = task.context ?? { remoteHostId: project.remote_host_id ?? null, cwd: project.cwd, agent: 'claude' as const };
  return {
    ...rest, handover: [known, note && `用户补充：${note}`].filter(Boolean).join('\n') || undefined,
    // Codex was building it without a chat; from now on the chat does.
    ...(e.builtByCodex(task) ? { builder: 'claude' as const } : {}),
    ...(chat ? { sourceSessionId: chat.id, agent: chat.agent_cli ?? 'claude', model: chat.model, effort: chat.effort, fast: chat.fast_mode, permission: chat.permission_mode } : {}),
  };
}

/** A chat tells its lanes apart by name. */
function freeKey(e: FlowEngine, task: Task, chat: Session | null): string {
  const key = task.lane_key ?? 'A';
  const taken = new Set(chat ? e.db.listTasks({ projectId: task.project_id }).filter((x) => x.id !== task.id && x.session_id === chat.id && x.status !== 'done').map((x) => x.lane_key) : []);
  if (!taken.has(key)) return key;
  for (let i = 2; ; i += 1) if (!taken.has(`${key}${i}`)) return `${key}${i}`;
}
