// What has really reached the main branch, asked of git. A lane may have been
// stopped, its chat deleted, or its commits carried over by somebody else, so
// each requirement is looked up by the number in its commits, not by its lane.

import type { Item, Project, Task } from '@relay/shared';
import { execGit, execGitOrThrow, isAncestor, isContentMerged } from '../git/index.js';
import { ABOARD, LIVE, change, isOpen, lanesOfCard } from './change.js';
import type { FlowEngine } from './engine.js';
import { mainBranch } from './blocks/prepare.js';

const DAY = 86_400_000;
/** Requirements closed here, in case their commits are taken back later. */
const LANDED_KEY = 'landed_items';
const WATCH_MS = 30 * DAY;

export interface Commit {
  sha: string;
  /** The earlier of written and committed, in ms, rounded up to the end of its second. */
  at: number;
  committed: number;
  /** Survives a cherry-pick or rebase, unlike the sha. */
  key: string;
  subject: string;
  items: number[];
  /** `since` is set for the revert of a merge: everything from there up to the merge is undone. */
  reverts: Array<{ sha: string; since?: string }>;
  pickedFrom: string[];
}

export interface Verdict { commit: Commit | null; revertedBy: Commit | null; all: Commit[] }

const NUMBERS = /^\s*Relay-Item:\s*(#?\d+(?:\s*[,，、\s]\s*#?\d+)*)\s*$/gim;
export const LOG_FORMAT = '--format=%H%x1f%ct%x1f%at%x1f%ae%x1f%s%x1f%B%x1e';

export function parseLog(out: string): Commit[] {
  return out.split('\x1e').map((x) => x.replace(/^\n/, '')).filter(Boolean).map((row) => {
    const [sha, ct, at, who, subject, body = ''] = row.split('\x1f');
    return {
      sha, subject, committed: Number(ct) * 1000, at: Math.min(Number(ct), Number(at)) * 1000 + 999, key: `${who}\n${at}\n${subject}`,
      items: [...new Set([...body.matchAll(NUMBERS)].flatMap((m) => m[1].match(/\d+/g)!.map(Number)))],
      reverts: [...body.matchAll(/This reverts commit ([0-9a-f]{7,64})(?:,\s+reversing\s+changes\s+made\s+to\s+([0-9a-f]{7,64}))?/g)].map((m) => ({ sha: m[1], ...(m[2] ? { since: m[2] } : {}) })),
      pickedFrom: [...body.matchAll(/\(cherry picked from commit ([0-9a-f]{7,64})\)/g)].map((m) => m[1]),
    };
  });
}

/** Only commits that name a requirement or take something back, newest first, children before their parents. */
async function readLog(cwd: string, range: string[], o: Parameters<typeof execGit>[2]): Promise<Commit[]> {
  return parseLog(await execGitOrThrow(cwd, ['log', '--no-show-signature', '--topo-order', '-i', '--grep=Relay-Item:', '--grep=This reverts commit', '--grep=^Revert "', LOG_FORMAT, ...range, '--'],
    { ...o, timeoutMs: 120_000, maxBuffer: 64 * 1024 * 1024 }));
}

export class History {
  /** Commits that were taken back and not brought in again by reverting that, with what took them back. */
  readonly undone = new Map<string, Commit>();
  private readonly undoes = new Map<string, Set<number>>();

  private constructor(readonly commits: Commit[]) {}

  static async read(cwd: string, range: string[], o: Parameters<typeof execGit>[2]): Promise<History> {
    const h = new History(await readLog(cwd, range, o));
    for (const [i, c] of h.commits.entries()) {
      // A revert that was itself taken back no longer counts. Newer ones come first, so that is known by now.
      if (h.undone.has(c.sha)) continue;
      const targets = await h.targets(cwd, i, o);
      h.undoes.set(c.sha, new Set(h.commits.filter((x) => targets.has(x.sha)).flatMap((x) => x.items)));
      for (const sha of targets) if (!h.undone.has(sha)) h.undone.set(sha, c);
    }
    return h;
  }

  private async targets(cwd: string, index: number, o: Parameters<typeof execGit>[2]): Promise<Set<string>> {
    const c = this.commits[index]; const older = this.commits.slice(index + 1);
    const out = new Set<string>();
    for (const { sha, since } of c.reverts) {
      if (since) {
        const range = await execGit(cwd, ['rev-list', `${since}..${sha}`], o);
        for (const x of range.stdout.split('\n').filter(Boolean)) out.add(x);
        continue;
      }
      let known = older.find((x) => x.sha.startsWith(sha));
      out.add(known?.sha ?? sha);
      // Reverted under the name it had elsewhere, on the lane's own branch say.
      if (!known) known = parseLog((await execGit(cwd, ['show', '-s', '--no-show-signature', LOG_FORMAT, `${sha}^{commit}`], o)).stdout)[0];
      if (known) out.add(known.sha);
      for (const x of older) {
        if (out.has(x.sha) || !(x.key === known?.key || x.pickedFrom.some((p) => p.startsWith(sha)))) continue;
        // The same change that came in a second time after the revert is there again.
        if (await isAncestor(cwd, x.sha, c.sha, o)) out.add(x.sha);
      }
    }
    if (!c.reverts.length) {
      const title = /^Revert "(.*)"$/.exec(c.subject.replace(/\s*\(#\d+\)$/, ''))?.[1];
      const same = title ? older.find((x) => x.subject === title || x.subject.replace(/\s*\(#\d+\)$/, '') === title) : undefined;
      if (same) out.add(same.sha);
    }
    return out;
  }

  /** Commits older than the requirement belong to another one that had this number. */
  of(number: number, since = 0): Verdict {
    const all = this.commits.filter((x) => x.items.includes(number) && x.at >= since && !this.undoes.get(x.sha)?.has(number));
    const commit = all.find((x) => !this.undone.has(x.sha)) ?? null;
    return { commit, revertedBy: commit ? null : all.map((x) => this.undone.get(x.sha)).find(Boolean) ?? null, all };
  }
}

// ---- Which requirements are looked at ----

/** Nobody is at work on it, and no train is about to close it. */
export function unattended(e: FlowEngine, item: Item): boolean {
  if (!isOpen(item)) return false;
  const task = item.task_id ? e.db.getTask(item.task_id) : null;
  if (!task) return true;
  if (ABOARD.has(task.status)) {
    const train = task.train_id ? e.db.getTrain(task.train_id) : null;
    return !train || e.trainOver(train);
  }
  if (!LIVE.has(task.status) || task.block_index == null) return true;
  if (e.db.listNeedsYou({ status: 'pending' }).some((x) => x.payload.reason === 'lane_blocked' && lanesOfCard(x).includes(task.id))) return true;
  return e.blockOf(task)?.kind === 'develop' && !e.usesCodex(task) && (!e.chatOf(task) || e.quietFor(task.id) >= 60_000);
}

/** Lanes that were left for the user to merge as a whole. GitHub knows about its own pull requests. */
const waitsForUser = (e: FlowEngine, x: Task) => x.status === 'pr_ready' && !x.train_id && Boolean(x.branch_name || x.candidate_sha) && !e.lanePullRequest(x)?.remote_number;

type Watched = Record<string, number>;
const watched = (e: FlowEngine, projectId: string): Watched => e.store.getState<Watched>(projectId, LANDED_KEY) ?? {};

function watch(e: FlowEngine, projectId: string, ids: string[]): void {
  const now = Date.now();
  e.store.setState(projectId, LANDED_KEY, Object.fromEntries([...Object.entries(watched(e, projectId)).filter(([, at]) => now - at < WATCH_MS), ...ids.map((id) => [id, now] as const)]));
}

/** The user has said how it stands; git is not asked about it any more. */
export function unwatch(e: FlowEngine, item: Item): void {
  const { [item.id]: old, ...rest } = watched(e, item.project_id);
  if (old !== undefined) e.store.setState(item.project_id, LANDED_KEY, rest);
}

/**
 * Nobody tells Relay when commits reach the main branch without it, so git is asked. Worktrees stay: the user may
 * still have them open. `seen` remembers what was read last, so that a quiet repository costs one command.
 */
export async function noticeMerged(e: FlowEngine, seen: Map<string, string>): Promise<void> {
  // Side by side: an executor that is out of reach must not hold up the others.
  await Promise.all(e.db.listProjects().map((x) => e.serial(`${x.id}:reconcile`, () => reconcile(e, x.id, seen)).catch(() => {})));
}

/** Whether a commit is in the main branch, and still counts there. */
export async function onMain(e: FlowEngine, project: Project, sha: string): Promise<{ main: string; there: boolean; revertedBy: Commit | null }> {
  const o = e.git(project); const { cwd } = project;
  const main = project.pr_target_branch === 'main' ? await mainBranch(e, project) : project.pr_target_branch;
  const listed = await execGitOrThrow(cwd, ['for-each-ref', '--format=%(objectname)', `refs/heads/${main}`, `refs/remotes/origin/${main}`], o);
  const tips: string[] = [];
  for (const tip of new Set(listed.split('\n').filter(Boolean))) if (await isAncestor(cwd, sha, tip, o)) tips.push(tip);
  const history = tips.length ? await History.read(cwd, [...tips, `^${sha}`], o) : null;
  return { main, there: tips.length > 0, revertedBy: history?.undone.get(sha) ?? null };
}

interface Look { project: Project; main: string; refs: Map<string, string>; tips: string[]; history: History; o: ReturnType<FlowEngine['git']> }

async function reconcile(e: FlowEngine, projectId: string, seen: Map<string, string>): Promise<void> {
  const project = e.db.getProject(projectId);
  if (!project || e.stopped) return;
  const all = e.store.listItems({ projectId });
  const open = all.filter((x) => unattended(e, x));
  const closed = watched(e, projectId);
  const kept = all.filter((x) => x.status === 'done' && Date.now() - (closed[x.id] ?? 0) < WATCH_MS);
  if (!open.length && !kept.length) return;

  const lanes = [...new Set(open.map((x) => x.task_id))].flatMap((id) => (id ? e.db.getTask(id) ?? [] : []));
  const o = e.git(project); const { cwd } = project;
  const main = project.pr_target_branch === 'main' ? await mainBranch(e, project) : project.pr_target_branch;
  const bases = [...new Set([main, ...lanes.filter((x) => waitsForUser(e, x)).map((x) => e.lanePullRequest(x)?.base_branch ?? main)])];
  const listed = await execGit(cwd, ['for-each-ref', '--format=%(refname) %(objectname)', ...bases.flatMap((x) => [`refs/heads/${x}`, `refs/remotes/origin/${x}`]),
    ...lanes.flatMap((x) => (x.branch_name ? [`refs/heads/${x.branch_name}`] : []))], o);
  if (listed.exitCode !== 0) return;
  const lines = listed.stdout.split('\n').filter(Boolean);
  // Which lane it is in matters too: the lane may hold more commits of it.
  const now = [...lines, ...[...open, ...kept].map((x) => `${x.id} ${x.task_id}`)];
  const before = new Set(seen.get(projectId)?.split('\n'));
  if (now.every((x) => before.has(x))) return;

  const refs = new Map(lines.map((x) => x.split(' ') as [string, string]));
  const tips = [...new Set([`refs/heads/${main}`, `refs/remotes/origin/${main}`].flatMap((x) => refs.get(x) ?? []))];
  if (!tips.length) return;
  const since = Math.floor((Math.min(...[...open, ...kept].map((x) => x.created_at)) - DAY) / 1000);
  const look: Look = { project, main, refs, tips, o, history: await History.read(cwd, [`--since=${since}`, ...tips], o) };

  for (const task of lanes) if (waitsForUser(e, task)) await closeWhole(e, look, task);
  await closeEach(e, look, open);
  takenBack(e, look, kept);
  if (!e.stopped) seen.set(projectId, now.join('\n'));
}

// ---- A whole lane ----

async function closeWhole(e: FlowEngine, { project, main, refs, history, o }: Look, task: Task): Promise<void> {
  const { cwd } = project;
  const base = e.lanePullRequest(task)?.base_branch ?? main;
  const branch = task.branch_name ? refs.get(`refs/heads/${task.branch_name}`) : undefined;
  const head = branch ?? task.candidate_sha;
  // Without a commit of its own a lane would count as merged from the start.
  if (!head || !task.base_sha || head === task.base_sha || await isAncestor(cwd, head, task.base_sha, o)) return;
  for (const ref of [`refs/heads/${base}`, `refs/remotes/origin/${base}`]) {
    const at = refs.get(ref);
    if (!at) continue;
    const whole = await isAncestor(cwd, head, at, o);
    // A squash merge leaves no common commit, only the same content.
    if (!whole && !(branch && await isContentMerged(cwd, task.branch_name!, at, o))) continue;
    const merge = whole ? (await execGit(cwd, ['rev-list', '--ancestry-path', '--merges', '--reverse', `${head}..${at}`], o)).stdout.split('\n')[0].trim() || head : null;
    const time = merge ? Number((await execGit(cwd, ['show', '-s', '--format=%ct', merge], o)).stdout.trim()) * 1000 : 0;
    const own = whole ? (await execGit(cwd, ['rev-list', `${task.base_sha}..${head}`], o)).stdout.split('\n').filter(Boolean) : [];
    if (e.stopped || !waitsForUser(e, e.db.getTask(task.id) ?? task)) return;
    const items = e.laneItems(task).filter((x) => x.status !== 'blocked');
    const gone = (x: Item) => {
      const { all, commit } = history.of(x.number, x.created_at);
      return all.length ? !commit : own.some((sha) => history.undone.has(sha));
    };
    const landed = items.filter((x) => !gone(x));
    if (!landed.length) return;
    const closed_at = time > task.created_at && time < Date.now() ? time : Date.now();
    change(e, (c) => {
      for (const x of landed) c.item(x.id, { status: 'done', closed_at, note: `已合进 ${base}（不是 Saidone 合的）` });
      if (landed.length === items.length) {
        const pr = e.lanePullRequest(task);
        if (pr?.state === 'open') c.landedPullRequest(pr.id, merge, closed_at);
        c.task(task.id, { status: 'done', ...(merge ? { candidate_sha: merge } : {}) });
      }
      watch(e, project.id, landed.map((x) => x.id));
    });
    if (landed.length === items.length) e.note(task.session_id, `lane ${task.lane_key ?? 'A'} 的提交已经在 ${base} 里了，记为完成。工作树还留着。`);
    return;
  }
}

// ---- One requirement at a time ----

interface Landing { item: Item; sha: string; note: string; at: number }

async function closeEach(e: FlowEngine, look: Look, items: Item[]): Promise<void> {
  const { project, history, o } = look; const { cwd } = project;
  const own = new Map<string, History | null>();
  const found: Landing[] = [];
  for (const item of items) {
    if (e.stopped) return;
    const task = item.task_id ? e.db.getTask(item.task_id) : null;
    const { commit, all } = history.of(item.number, item.created_at);
    let sha = commit?.sha ?? null;
    if (commit) {
      if (task?.branch_name && task.base_sha && !own.has(task.id)) {
        const tip = look.refs.get(`refs/heads/${task.branch_name}`);
        own.set(task.id, tip ? await History.read(cwd, [`${task.base_sha}..${tip}`], o).catch(() => null) : null);
      }
      const mine = (task && own.get(task.id)?.of(item.number, item.created_at).all.filter((x) => !own.get(task.id)!.undone.has(x.sha))) || [];
      const there = mine.filter((x) => all.some((y) => y.sha === x.sha || y.key === x.key));
      // Part of its commits came over, the rest still waits in the lane.
      if (there.length && there.length < mine.length) continue;
    } else if (!all.length && item.commit_sha && !history.undone.has(item.commit_sha)) {
      // Committed without its number; the lane wrote down which commit it was.
      for (const tip of look.tips) if (await isAncestor(cwd, item.commit_sha, tip, o)) { sha = item.commit_sha; break; }
    }
    if (sha) found.push({ item, sha, ...await describe(e, look, sha) });
  }
  if (e.stopped) return;

  // The answers took a while: what was picked up meanwhile is left alone.
  const landed = found.filter((x) => { const now = e.store.getItem(x.item.id); return now && now.task_id === x.item.task_id && unattended(e, now); });
  if (!landed.length) return;
  const tasks = [...new Set(landed.flatMap((x) => x.item.task_id ?? []))].flatMap((id) => e.db.getTask(id) ?? []);
  change(e, (c) => {
    for (const { item, sha, note, at } of landed) {
      const task = tasks.find((x) => x.id === item.task_id);
      c.item(item.id, { status: 'done', note, commit_sha: sha, closed_at: at > item.created_at && at < Date.now() ? at : Date.now(),
        // It did not come by the train it was meant for.
        ...(task && ABOARD.has(task.status) ? {} : { train_id: null }) });
    }
    for (const task of tasks) {
      c.closeIfEmpty(task.id);
      if (e.db.getTask(task.id)?.status !== 'done') continue;
      const last = landed.filter((x) => x.item.task_id === task.id).at(-1)!;
      c.task(task.id, { candidate_sha: last.sha });
      const pr = e.lanePullRequest(task);
      if (pr?.state === 'open' && !pr.remote_number) c.landedPullRequest(pr.id, last.sha, last.at);
    }
    watch(e, project.id, landed.map((x) => x.item.id));
  });
  for (const task of tasks) {
    e.note(task.session_id, `${landed.filter((x) => x.item.task_id === task.id).map((x) => `#${x.item.number}`).join('、')} 的提交已经在 ${look.main} 里了，记为完成。工作树还留着。`);
  }
}

/** Which pull request or commit brought it into the main branch, and when. */
async function describe(e: FlowEngine, { project, main, tips, o }: Look, sha: string): Promise<{ note: string; at: number }> {
  const { cwd } = project;
  const lines = async (args: string[]) => (await execGit(cwd, args, o)).stdout.split('\n').filter(Boolean);
  let merge = sha;
  for (const tip of tips) {
    if (!await isAncestor(cwd, sha, tip, o)) continue;
    const trunk = await lines(['rev-list', '--first-parent', `${sha}^..${tip}`]);
    if (!trunk.includes(sha)) {
      const after = new Set(await lines(['rev-list', '--ancestry-path', `${sha}..${tip}`]));
      merge = trunk.filter((x) => after.has(x)).at(-1) ?? sha;
    }
    break;
  }
  const info = async (x: string) => { const [time = '', ...subject] = (await lines(['show', '-s', '--format=%ct %s', x]))[0]?.split(' ') ?? []; return { at: Number(time) * 1000, subject: subject.join(' ') }; };
  const [own, into] = [await info(sha), await info(merge)];
  const pr = e.store.listPullRequests({ projectId: project.id }).find((x) => x.merge_sha === merge);
  const number = pr ? pr.remote_number ?? pr.number : /(?:pull request |PR\s*)#?(\d+)/i.exec(into.subject)?.[1] ?? /\(#(\d+)\)$/.exec(into.subject)?.[1];
  const commit = `提交 ${sha.slice(0, 8)}「${own.subject.slice(0, 80)}」`;
  return { at: into.at, note: number ? `已合进 ${main}，由 PR #${number} 带入（${commit}）` : `已合进 ${main}，由${commit}带入` };
}

/** Closed here before, and then its commits were reverted: it is not done after all. */
function takenBack(e: FlowEngine, { project, main, history }: Look, items: Item[]): void {
  if (e.stopped) return;
  for (const { id } of items) {
    const item = e.store.getItem(id);
    const by = item?.status === 'done' && watched(e, project.id)[id] ? history.of(item.number, item.created_at).revertedBy : null;
    if (!item || !by) continue;
    const note = `合进 ${main} 之后又被提交 ${by.sha.slice(0, 8)} 撤回了`;
    const task = item.task_id ? e.db.getTask(item.task_id) : null;
    change(e, (c) => {
      c.item(id, { status: 'blocked', note, verify: null });
      unwatch(e, item);
      // With its worktree still there the lane can simply go on.
      if (task?.status === 'done' && task.worktree_path && task.block_index != null) {
        c.task(task.id, { status: 'frozen', block_index: Math.max(0, e.blocksOf(task).findIndex((x) => x.kind === 'develop')) });
      }
    });
  }
}
