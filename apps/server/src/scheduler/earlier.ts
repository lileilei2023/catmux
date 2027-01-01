// Code somebody already wrote for these requirements: on the branch of a lane
// they have left since, and not in the main branch. Building it again costs the
// same tokens twice, so the next lane is told where it lies.

import type { Project, Task } from '@relay/shared';
import { execGit, resolveBaseRef, revParse } from '../git/index.js';
import { mainBranch } from './blocks/prepare.js';
import type { FlowEngine } from './engine.js';
import { LOG_FORMAT, parseLog } from './reconcile.js';

const MAX_LISTED = 40;

export interface Earlier { branch: string; items: number[]; commits: Array<{ sha: string; subject: string; items: number[] }> }

/** For each requirement the branch that has the most of them; commits oldest first. */
export async function earlierWork(e: FlowEngine, project: Project, task: Task): Promise<Earlier[]> {
  const items = new Map(e.laneItems(task).filter((x) => x.status !== 'done' && x.status !== 'ready').map((x) => [x.number, x]));
  if (!items.size || !task.worktree_path) return [];
  const o = e.git(project);
  const main = await resolveBaseRef(project.cwd, await mainBranch(e, project), o);
  const own = await revParse(task.worktree_path, 'HEAD', o);
  // What is on a train is on the branch of its lane too.
  const res = await execGit(project.cwd, ['log', '--no-show-signature', '--topo-order', '--no-merges', '-i', '--grep=Relay-Item:', LOG_FORMAT.replace('=', '=%S%x1d'),
    '--exclude=train/*', '--branches', '--not', main.sha, ...(own ? [own] : []), '--'], { ...o, timeoutMs: 60_000, maxBuffer: 32 * 1024 * 1024 });
  if (res.exitCode !== 0) return [];
  const branches = new Map<string, Earlier>();
  for (const row of res.stdout.split('\x1e').map((x) => x.replace(/^\n/, '')).filter(Boolean)) {
    const cut = row.indexOf('\x1d');
    const branch = row.slice(0, cut).replace(/^refs\/heads\//, '');
    const commit = parseLog(row.slice(cut + 1))[0];
    // An older commit belongs to another requirement that had this number. One named in the task is known already.
    const mine = commit?.items.filter((n) => items.has(n) && commit.at >= items.get(n)!.created_at) ?? [];
    if (!mine.length || task.description.includes(commit.sha.slice(0, 10))) continue;
    const known = branches.get(branch) ?? { branch, items: [], commits: [] };
    known.commits.unshift({ sha: commit.sha, subject: commit.subject, items: mine });
    known.items = [...new Set([...known.items, ...mine])];
    branches.set(branch, known);
  }
  const taken = new Set<number>(); const out: Earlier[] = [];
  for (const x of [...branches.values()].sort((a, b) => b.items.length - a.items.length)) {
    const left = x.items.filter((n) => !taken.has(n));
    if (!left.length) continue;
    left.forEach((n) => taken.add(n));
    out.push({ branch: x.branch, items: left.sort((a, b) => a - b), commits: x.commits.filter((c) => c.items.some((n) => left.includes(n))) });
  }
  return out;
}

const tags = (numbers: number[]) => numbers.map((n) => `#${n}`).join('、');

function wording(found: Earlier[], noCommit: boolean): string {
  return [
    '以前已经有人写过下面这些需求的代码，还没有合进主干：',
    ...found.flatMap((x) => [`分支 ${x.branch}（${tags(x.items)}）：`, ...x.commits.slice(0, MAX_LISTED).map((c) => `- ${c.sha.slice(0, 10)} ${c.subject.slice(0, 120)}（${tags(c.items)}）`),
      ...(x.commits.length > MAX_LISTED ? [`- 还有 ${x.commits.length - MAX_LISTED} 个，用 git log 看`] : [])]),
    noCommit ? '先用 git show 看这些提交，能用就照着改到这个工作树里，'
      : '先看这些提交，能用就按上面的顺序 git cherry-pick 到这个工作树里（提交信息里的 Relay-Item 要留着），',
    '只补缺的部分，再按验收标准验证一遍。不要从头重写；确实不能用才重做，并在 verify 里说明原因。',
  ].join('\n');
}

/** Puts it into what the lane is told. Never a reason for the lane to stop. */
export async function noteEarlier(e: FlowEngine, taskId: string): Promise<Earlier[]> {
  const before = e.db.getTask(taskId);
  if (!before) return [];
  const project = e.project(before.project_id);
  let found: Earlier[] = [];
  try { found = await earlierWork(e, project, before); } catch { /* git could not say */ }
  const task = e.db.getTask(taskId);
  if (!task || (!found.length && !task.context?.earlier)) return found;
  const text = found.length ? wording(found, e.builtByCodex(task)) : undefined;
  const host = project.remote_host_id ? e.db.getRemoteHost(project.remote_host_id) : null;
  e.setTask(taskId, { context: { ...(task.context ?? { remoteHostId: project.remote_host_id ?? null, cwd: project.cwd, agent: host?.default_agent ?? 'claude' }), earlier: text } });
  if (found.length && text !== task.context?.earlier) {
    e.note(task.session_id, `${found.map((x) => `${tags(x.items)} 以前写过，在分支 ${x.branch} 上`).join('；')}。已经告诉 lane ${task.lane_key ?? 'A'} 先拿来用，不从头重写。`);
  }
  return found;
}
