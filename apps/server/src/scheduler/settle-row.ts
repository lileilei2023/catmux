// Where one step of a batch stands, from its tries alone. Nothing is kept in
// memory, so the answer is the same before and after a restart.

import type { Attempt, Batch, Receipt, RunStatus } from '@relay/shared';

export interface Row {
  /** The newest try; null when there is none yet. */
  last: Attempt | null;
  state: RunStatus | 'todo';
}

export function settleRow(attempts: Attempt[], stepId: string, receipts: (attemptId: string) => Receipt[] = () => []): Row {
  const last = attempts.filter((x) => x.step_id === stepId).sort((a, b) => a.attempt - b.attempt).at(-1) ?? null;
  if (!last) return { last, state: 'todo' };
  const skipped = last.status !== 'passed' && receipts(last.id).some((x) => x.handoff === 'choice' && x.detail === 'skip');
  return { last, state: skipped ? 'skipped' : last.status };
}

/** A group is gathered once every step has a result or was given up by a person, and at least one has a result. */
export const readyToGather = (rows: Row[]): boolean => rows.every((x) => x.state === 'passed' || x.state === 'skipped') && rows.some((x) => x.state === 'passed');

export const batchOver = (batch: Pick<Batch, 'status'>): boolean => batch.status === 'done' || batch.status === 'cancelled';
