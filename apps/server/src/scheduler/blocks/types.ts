import type { PipelineBlock, Project, Run, Task, Train } from '@relay/shared';
import type { CodexJob, CodexState } from '../../runners/codex-exec.js';
import type { HostExec } from '../../runners/detached.js';
import type { FlowEngine, StopReason } from '../engine.js';

export type Outcome =
  /** advanced: the block already moved the lane on, together with its result. */
  | { do: 'next'; summary: string; skipped?: boolean; advanced?: boolean }
  /** Something else wakes it up: a report, a person, a timer. */
  | { do: 'wait' }
  /** Look again from the current block. */
  | { do: 'again' }
  /** Hand `text` to whoever built it, once; stop when that was not enough. */
  | { do: 'fix'; summary: string; text: string; /** For the person, should it stop here. */ detail?: string; advanced?: boolean }
  | { do: 'stop'; summary: string; title?: string; reason?: StopReason; payload?: Record<string, unknown>; advanced?: boolean };

export interface LaneStep { project: Project; task: Task; block: PipelineBlock; run: Run }
export interface TrainStep { project: Project; train: Train; block: PipelineBlock; run: Run }
export type LaneBlock = (e: FlowEngine, step: LaneStep) => Promise<Outcome>;
export type TrainBlock = (e: FlowEngine, step: TrainStep) => Promise<Outcome>;

export interface CodexRunner {
  /** Why it cannot be used there; null when it can. */
  problem?(exec: HostExec): Promise<string | null>;
  start(exec: HostExec, job: CodexJob): Promise<void>;
  poll(exec: HostExec, id: string): Promise<CodexState>;
}
