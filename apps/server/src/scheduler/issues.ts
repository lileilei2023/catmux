// Keeps the pool in step with GitHub's issues. Reads only, and asks no model.

import { DEFAULT_PRIORITY, priorityFromLabels, type IssueSync, type Item, type Project, type Task } from '@relay/shared';
import { listOpenIssues, readIssue, type OpenIssue } from '../git/index.js';
import { errorText, type FlowEngine } from './engine.js';

const CLOSED_NOTE = 'Issue 已在 GitHub 上关闭';
const SYNC_KEY = 'issue_sync';

/** Still in the pool: written down, no lane was made for it, and no rule has taken it to start it. */
export function inPool(e: FlowEngine, item: Item): boolean {
  if (item.status !== 'todo') return false;
  const task = item.task_id ? e.db.getTask(item.task_id) : null;
  return !task || (task.block_index == null && !task.context?.auto);
}

/** Issues that are known already, also those that live on in a lane that will close them. */
export function knownIssues(e: FlowEngine, projectId: string): Set<number> {
  return new Set([
    ...e.db.listTasks({ projectId }).flatMap((x) => [x.github_issue_num, ...x.context?.issueNumbers ?? []]),
    ...e.store.listItems({ projectId }).map((x) => x.issue_number),
  ].filter((x): x is number => typeof x === 'number'));
}

type NewIssue = Pick<OpenIssue, 'number' | 'title' | 'body' | 'labels' | 'acceptance' | 'author' | 'member' | 'url'>;

const priorityOf = (labels: string[]): Pick<Item, 'priority' | 'priority_by'> => {
  const priority = priorityFromLabels(labels);
  return priority ? { priority, priority_by: 'label' } : { priority: DEFAULT_PRIORITY, priority_by: 'default' };
};

/** The task keeps the issue's text and number for the lane that will build it. */
export function recordIssue(e: FlowEngine, project: Project, issue: NewIssue, more: { priority?: 1 | 2 | 3; trainId?: string | null } = {}): Task {
  const task = e.db.createTask({
    project_id: project.id, train_id: more.trainId ?? null, github_issue_num: issue.number, title: issue.title, description: issue.body || issue.title,
    acceptance: issue.acceptance, ...(more.priority ? { priority: more.priority } : {}), status: 'ready',
  });
  e.ctx.sse.broadcast({ type: 'task', data: task });
  e.ensureItems(task);
  for (const x of e.laneItems(task)) {
    e.setItem(x.id, { source: 'issue', issue_number: issue.number, issue_url: issue.url, issue_author: issue.author, labels: issue.labels, external: !issue.member, ...priorityOf(issue.labels) });
    e.store.markSeen(x.id);
  }
  return task;
}

function refresh(e: FlowEngine, item: Item, issue: OpenIssue): void {
  const patch: Partial<Item> = { labels: issue.labels, external: !issue.member, issue_author: issue.author, issue_url: issue.url,
    ...(item.priority_by === 'user' ? {} : priorityOf(issue.labels)) };
  const task = item.task_id ? e.db.getTask(item.task_id) : null;
  const body = issue.body || issue.title;
  // Several issues put together have a text of their own.
  if (task && !task.context?.issueNumbers && (task.title !== issue.title || task.description !== body)) {
    // A title the user has changed stays; what the issue says is always the newest.
    if (item.title === task.title) Object.assign(patch, { title: issue.title, accept: issue.acceptance });
    // The user confirmed another text than this one.
    if (!issue.member) patch.confirmed_at = null;
    e.setTask(task.id, { title: issue.title, description: body, acceptance: issue.acceptance });
  }
  e.setItem(item.id, patch);
}

export async function syncIssues(e: FlowEngine, project: Project): Promise<IssueSync> {
  return e.serial(`${project.id}:issues`, async () => {
    const result: IssueSync = { at: Date.now(), error: null, added: 0, closed: 0 };
    try {
      const access = await e.access(project);
      if (access.state !== 'github') throw new Error(access.reason ?? '这个项目没有 GitHub 仓库');
      const gh = e.gh(project);
      const open = await listOpenIssues(project.cwd, gh);
      if (e.stopped) return result;
      const known = knownIssues(e, project.id);
      const items = e.store.listItems({ projectId: project.id }).filter((x) => x.issue_number !== null);
      for (const issue of open) {
        const item = items.find((x) => x.issue_number === issue.number);
        if (!item) {
          if (known.has(issue.number)) continue;
          recordIssue(e, project, issue);
          result.added += 1;
        } else if (item.status === 'cancelled' && item.note === CLOSED_NOTE) {
          refresh(e, e.setItem(item.id, { status: 'todo', note: null }), issue);
          if (item.task_id && e.db.getTask(item.task_id)) e.setTask(item.task_id, { status: 'ready' });
        } else if (inPool(e, item)) refresh(e, item, issue);
      }
      const listed = new Set(open.map((x) => x.number));
      for (const item of items) {
        if (listed.has(item.issue_number!) || !inPool(e, item)) continue;
        // Not on the list is not yet closed: it may have been moved, or the list may have been cut short.
        const state = await readIssue(project.cwd, item.issue_number!, gh).catch(() => null);
        const now = e.store.getItem(item.id);
        if (e.stopped || !state || state.open || !now || !inPool(e, now)) continue;
        e.setItem(item.id, { status: 'cancelled', note: CLOSED_NOTE });
        if (item.task_id && !e.laneItems(e.db.getTask(item.task_id)!).length) e.setTask(item.task_id, { status: 'interrupted' });
        result.closed += 1;
      }
    } catch (err) { result.error = errorText(err).slice(0, 300); }
    if (!e.stopped) e.store.setState(project.id, SYNC_KEY, result);
    return result;
  });
}

export const lastSync = (e: FlowEngine, projectId: string): IssueSync | null => e.store.getState<IssueSync>(projectId, SYNC_KEY);
