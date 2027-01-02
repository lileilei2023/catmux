// Develop: done by the chat (or Codex). Relay only decides, from git and the
// report, which requirements are really finished.

import { buildLaneContinuePrompt, buildLanesPrompt, parseFlowBlock, type Item, type Task } from '@relay/shared';
import { commitCandidate, execGit, execGitOrThrow, laneCommits, revParse } from '../../git/index.js';
import { commitWork } from '../../runners/codex-exec.js';
import { codexBuilds, runCodex } from './codex.js';
import { laneBase } from './prepare.js';
import type { LaneBlock, LaneStep, Outcome } from './types.js';
import type { FlowEngine } from '../engine.js';

export const develop: LaneBlock = async (e, step) => {
  const { task, run } = step;
  // Asked for once: a repair that follows waits for the chat again.
  const manual = e.manual.delete(task.id);
  if (step.block.agent === 'codex' && !manual) return developWithCodex(e, step);
  if (run.status === 'waiting' && !manual) {
    if (!e.store.outbox(task.id)) e.store.setOutbox(task.id, { kind: 'brief' });
    // Without a chat, startTask opens one and sends this itself.
    if (task.session_id) void e.flush(task.session_id);
    return { do: 'wait' };
  }
  // The subagent that repairs it may still be at work, whatever the chat has said.
  if (!manual && task.context?.repairFrom && e.helperBusy(task)) { e.held.add(task.id); return { do: 'wait' }; }
  const partial = e.partial.delete(task.id);
  if (!e.accounted(task) && !partial && !manual) return { do: 'wait' };
  return settleLane(e, step, manual);
};

/** Which requirements have a commit and evidence; the rest is asked for once, then set apart. */
async function settleLane(e: FlowEngine, { project, task }: LaneStep, manual = false): Promise<Outcome> {
  const items = e.laneItems(task);
  if (manual) for (const x of items) if (!x.verify) e.setItem(x.id, { status: 'doing', verify: '手动确认完成' });
  const now = e.laneItems(task);
  if (!now.length) return { do: 'stop', summary: '这条 lane 的需求都取消了' };
  if (!task.worktree_path) return { do: 'next', summary: `${now.length} 项完成` };

  const o = e.git(project); const dir = task.worktree_path;
  const base = await laneBase(e, project, task);
  const claimed = now.filter((x) => x.status !== 'blocked' && x.verify);
  const first = !manual && e.failures({ task }, { kind: 'develop' }) === 0;
  const ask = (list: Array<{ item: Item; note: string }>): Outcome => ({
    do: 'fix', summary: `${now.length - list.length}/${now.length} 项完成，其余的再问一次`,
    text: buildLaneContinuePrompt({ ...e.brief(task), items: list.map((x) => ({ number: x.item.number, title: x.item.title, accept: [], note: x.note })) }),
  });
  // Before committing anything for the lane: the loose changes may belong to these.
  const silent = now.filter((x) => x.status !== 'blocked' && !x.verify);
  if (silent.length && first) return ask(silent.map((item) => ({ item, note: '没有验证结果' })));
  let commits = await laneCommits(dir, base, o);
  const dirty = Boolean((await execGitOrThrow(dir, ['status', '--porcelain'], o)).trim());
  const bare = claimed.filter((x) => !commits.byItem.has(x.number));
  if (dirty) {
    const title = bare.length ? bare.map((x) => x.title).join('；') : '收尾改动';
    await commitCandidate(dir, `${title.slice(0, 120)}\n\n${bare.map((x) => `Relay-Item: ${x.number}`).join('\n')}`.trim(), o);
    commits = await laneCommits(dir, base, o);
  }
  // Commits without a number belong to the lane as a whole.
  const shaOf = (x: Item) => commits.byItem.get(x.number)?.[0] ?? commits.untagged[0];
  const open: Array<{ item: Item; note: string }> = [];
  for (const x of now) {
    if (x.status === 'blocked') open.push({ item: x, note: x.note ?? '没有说明原因' });
    else if (!x.verify) open.push({ item: x, note: '没有验证结果' });
    else if (!shaOf(x)) open.push({ item: x, note: '工作树里没有对应的提交' });
    else e.setItem(x.id, { commit_sha: shaOf(x) });
  }
  const uncommitted = open.filter((x) => x.item.status !== 'blocked' && x.item.verify);
  if (uncommitted.length && first) {
    const stray = (await execGit(project.cwd, ['status', '--porcelain'], o)).stdout.trim();
    return ask(uncommitted.map((x) => ({ item: x.item,
      note: `${x.note}${stray ? '，主目录里却有改动，确认没有改错地方' : ''}；已经和别的一起提交了，就补一个带 \`Relay-Item: ${x.item.number}\` 的空提交` })));
  }
  if (open.length === now.length) {
    return { do: 'stop', summary: open.map((x) => `#${x.item.number} ${x.item.title}：${x.note}`).join('\n') };
  }
  for (const x of open) {
    const shas = commits.byItem.get(x.item.number) ?? [];
    if (shas.length && !await takeBack(e, task, shas)) {
      return { do: 'stop', summary: `#${x.item.number} 没做完（${x.note}），但它的提交和其他改动缠在一起，没法单独拿掉` };
    }
    setApart(e, task, x.item, x.note, shas);
  }
  e.setTask(task.id, { candidate_sha: await revParse(dir, 'HEAD', o), base_sha: base });
  return { do: 'next', summary: `${now.length - open.length} 项完成${open.length ? `，${open.length} 项没做完，已单独列出` : ''}` };
}

/** Half-done work must not ride along with the finished requirements. */
async function takeBack(e: FlowEngine, task: Task, shas: string[]): Promise<boolean> {
  const o = e.git(e.project(task.project_id)); const dir = task.worktree_path!;
  const before = await revParse(dir, 'HEAD', o);
  for (const sha of shas) {
    const res = await execGit(dir, ['-c', 'core.hooksPath=/dev/null', 'revert', '--no-edit', sha], o);
    if (res.exitCode === 0) continue;
    await execGit(dir, ['revert', '--abort'], o);
    await execGitOrThrow(dir, ['reset', '--hard', before!], o);
    return false;
  }
  return true;
}

function setApart(e: FlowEngine, task: Task, item: Item, note: string, shas: string[]): void {
  const session = e.db.getSession(task.session_id ?? '');
  if (!session) { e.setItem(item.id, { status: 'blocked', note }); return; }
  const linked = session.task_id;
  const lane = e.createLane(session, {
    key: `${task.lane_key ?? 'A'}-${item.number}`, agent: task.context?.builder, express: task.context?.express, items: [item], files: task.context?.files ?? [], batch: task.batch_id ?? task.id, blocked: note,
    detail: shas.length ? `上次写到一半的提交已从原来的 lane 撤下，需要时可以 cherry-pick：${shas.map((x) => x.slice(0, 10)).join(' ')}` : undefined,
  });
  if (linked) e.db.linkSessionTask(session.id, linked);
  e.stopLane(lane, note);
}

/**
 * One Codex job per requirement, in one thread, each followed by a commit that
 * Relay makes: Codex cannot commit from its sandbox.
 */
async function developWithCodex(e: FlowEngine, step: LaneStep): Promise<Outcome> {
  const { project, task, run } = step;
  if (run.status === 'waiting') {
    e.setRun(run.id, { status: 'running', agent: 'codex' });
    // The chat's own lanes were held back until the whole batch was prepared, and this one was.
    if (task.session_id) void e.flush(task.session_id);
  }
  const cwd = task.worktree_path!;
  const thread = () => codexBuilds(e, task).filter((x) => x.external_id).at(-1)?.external_id ?? undefined;
  const box = e.store.outbox(task.id);
  if (box?.kind === 'text') {
    const out = await runCodex(e, { project, task, cwd, block: run, title: 'Codex 修复', sandbox: 'workspace-write', resumeThread: thread(), prompt: () => box.text });
    if (out.do !== 'done') return out;
    const left = await conflictMarkers(e, task);
    if (left.length) return { do: 'stop', summary: `Codex 没有解决完冲突：${left.join('、')}` };
    const { byItem } = await laneCommits(cwd, await laneBase(e, project, task), e.git(project));
    const items = e.laneItems(task);
    const bare = items.filter((x) => !byItem.has(x.number));
    await commitWork(e.exec(project), cwd, message('修复检查或审查发现的问题', bare));
    record(e, task, out.message, items);
    e.store.setOutbox(task.id, null);
    return settleLane(e, step);
  }
  for (const item of e.laneItems(task)) {
    if (item.verify || item.status === 'blocked') continue;
    const out = await runCodex(e, { project, task, cwd, block: run, title: `Codex 开发 #${item.number}`, sandbox: 'workspace-write', resumeThread: thread(),
      prompt: () => buildLanesPrompt([e.brief(task, [item])]) });
    if (out.do !== 'done') return out;
    if (e.stopped) return { do: 'wait' };
    await commitWork(e.exec(project), cwd, message(item.title, [item]));
    record(e, task, out.message, [item]);
    // No readable report is not a result; settleLane asks for one, once.
    if (!e.store.getItem(item.id)!.verify && e.store.getItem(item.id)!.status !== 'blocked') break;
  }
  return settleLane(e, step);
}

const message = (title: string, items: Item[]) => `${title.slice(0, 120)}${items.length ? `\n\n${items.map((x) => `Relay-Item: ${x.number}`).join('\n')}` : ''}`;

function record(e: FlowEngine, task: Task, text: string, items: Item[]): void {
  const report = parseFlowBlock(text);
  if (report?.kind !== 'report') return;
  for (const r of report.items) {
    const item = items.find((x) => x.number === r.id);
    if (item) e.setItem(item.id, r.status === 'blocked' ? { status: 'blocked', note: r.verify || '没有说明原因', verify: null } : { status: 'doing', verify: r.verify || null, note: null });
  }
}

async function conflictMarkers(e: FlowEngine, task: Task): Promise<string[]> {
  const o = e.git(e.project(task.project_id));
  const open = (await execGit(task.worktree_path!, ['diff', '--name-only', '--diff-filter=U'], o)).stdout.split('\n').filter(Boolean);
  if (!open.length) return [];
  return (await execGit(task.worktree_path!, ['grep', '-l', '-e', '^<<<<<<< ', '--', ...open], o)).stdout.split('\n').filter(Boolean);
}
