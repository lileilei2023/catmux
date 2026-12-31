// ============================================================================
// The pool: requirements nobody has started yet. Where they came from, how
// urgent they are, and whether their author may set anything in motion. All of
// it is decided by code; no model is asked.
// ============================================================================

import type { Item } from './flow-types.js';
import type { ProjectConfig } from './types.js';

/** P00: now, on a train of its own. P0: now. P1: once enough have come together. P2: only collected. */
export type Priority = 'P00' | 'P0' | 'P1' | 'P2';
export const PRIORITIES: readonly Priority[] = ['P00', 'P0', 'P1', 'P2'];
export const DEFAULT_PRIORITY: Priority = 'P2';

export const PRIORITY_HINT: Record<Priority, string> = {
  P00: '立即开始，单独一趟班车，检查通过就直接上线', P0: '立即开始，上下一班车', P1: '攒够一批再开始', P2: '只积累，不自动开始',
};

export type ItemSource = 'manual' | 'chat' | 'issue';
export const SOURCE_LABEL: Record<ItemSource, string> = { manual: '手动登记', chat: '对话', issue: 'GitHub Issue' };

/** What its labels say: "P1", "priority: p1", "priority/P1". The most urgent one counts; null when there is none. */
export function priorityFromLabels(labels: string[]): Priority | null {
  const found = labels.flatMap((x) => /^(?:priority\s*[:：/-]?\s*)?(p00|p0|p1|p2)$/i.exec(x.trim())?.[1].toUpperCase() ?? []);
  return PRIORITIES.find((x) => found.includes(x)) ?? null;
}

const handle = (x: string) => x.replace(/^@/, '').trim().toLowerCase();

/**
 * Whether rules may act on it. What you wrote yourself always counts. An issue counts when its author belongs to the
 * repository or is on the list, or once you have confirmed it. Labels do not make an author trusted.
 */
export function isTrustedItem(item: Pick<Item, 'external' | 'confirmed_at' | 'issue_author'>, config: Pick<ProjectConfig, 'trustedIssueAuthors'>): boolean {
  if (!item.external || item.confirmed_at) return true;
  const author = item.issue_author && handle(item.issue_author);
  return Boolean(author) && (config.trustedIssueAuthors ?? []).some((x) => handle(x) === author);
}

/** The last look at a project's issues. */
export interface IssueSync {
  at: number;
  error: string | null;
  added: number;
  closed: number;
}

export interface PoolState {
  sync: IssueSync | null;
  /** The mode in force; "auto" falls back to "remind" while it is not allowed. */
  mode: RuleMode;
  /** Why this project cannot start work by itself; null when it can. */
  auto_blocked: string | null;
}

// ---- When something starts ----

/** remind: one card per batch, one click starts it. auto: starts by itself, only with an API key. */
export type RuleMode = 'off' | 'remind' | 'auto';
export const DEFAULT_P1_BATCH = 5;
export const DEFAULT_P2_BATCH = 10;

/** How many of a priority have to come together before anything happens. */
export function batchSize(priority: Priority, config: Pick<ProjectConfig, 'p1Batch' | 'p2Batch'>): number {
  if (priority === 'P1') return Math.max(1, Math.floor(config.p1Batch ?? DEFAULT_P1_BATCH));
  if (priority === 'P2') return Math.max(2, Math.floor(config.p2Batch ?? DEFAULT_P2_BATCH));
  return 1;
}
