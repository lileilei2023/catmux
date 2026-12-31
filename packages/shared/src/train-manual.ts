// What a person may still do about a train: take a lane off, or call it off.

import type { Item } from './flow-types.js';
import type { Task, Train } from './types.js';

export interface TrainCommit { sha: string; subject: string }

export interface TrainManualLane {
  task_id: string;
  key: string;
  title: string;
  items: Array<Pick<Item, 'id' | 'number' | 'title'>>;
}

/** Shown before anything is done. */
export interface TrainManual {
  /** Why no lane can be taken off and the train cannot be called off; null when both can be done. */
  fixed: string | null;
  /** Lanes that are aboard. */
  lanes: TrainManualLane[];
}

export interface EjectResult { train: Train; task: Task }
