import type { RelayDatabase } from '../db/database.js';

/** What a lane is about, in one line: "#12 Title", with a count when it does more than that. */
export function aboutLane(db: RelayDatabase, taskId: string | null): string | null {
  const task = taskId ? db.getTask(taskId) : null;
  if (!task) return null;
  const items = db.flow.listItems({ taskId: task.id }).filter((x) => x.status !== 'cancelled').sort((a, b) => a.number - b.number);
  return items.length ? `#${items[0].number} ${items[0].title}${items.length > 1 ? ` 等 ${items.length} 项` : ''}` : task.title;
}
