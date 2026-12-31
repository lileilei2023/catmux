// What a person may still do about a train: take a lane off, call it off, or
// take back what it merged.

import type { Item } from './flow-types.js';
import type { Task, Train } from './types.js';

export interface TrainCommit { sha: string; subject: string }

export interface TrainManualLane {
  task_id: string;
  key: string;
  title: string;
  items: Array<Pick<Item, 'id' | 'number' | 'title'>>;
  /** Its own commits; only read for a train that has merged. */
  commits: TrainCommit[];
  /** The requirement that already takes it back. */
  reverted: Pick<Item, 'id' | 'number' | 'status'> | null;
}

/** Shown before anything is done. */
export interface TrainManual {
  /** Why no lane can be taken off and the train cannot be called off; null when both can be done. */
  fixed: string | null;
  /** Why nothing of it can be taken back; null when it can. */
  kept: string | null;
  /** Lanes that are aboard. */
  lanes: TrainManualLane[];
}

export interface EjectResult { train: Train; task: Task }

export interface RevertResult {
  task: Task;
  item: Item;
  /** It was asked for before: nothing new was made. */
  existing: boolean;
}
