// A project whose pipeline has steps before the split, and a Codex that hands in
// what the test tells it to.

import type { Definition, PlanCell, PlanStep } from '@relay/shared';
import type { CodexJob, CodexState } from '../runners/codex-exec.js';
import type { CodexRunner } from '../scheduler/blocks/types.js';
import { world, type WorldOptions } from './flow-world.js';

export class Codex implements CodexRunner {
  /** Every call to start, also for a job that was there already. */
  starts: CodexJob[] = [];
  jobs = new Map<string, { job: CodexJob; done?: { exitCode: number; message: string | null; error?: string } }>();
  trouble: string | null = null;
  problem = async () => this.trouble;
  async start(_exec: unknown, job: CodexJob) { this.starts.push(job); if (!this.jobs.has(job.id)) this.jobs.set(job.id, { job }); }
  async poll(_exec: unknown, id: string): Promise<CodexState> {
    const done = this.jobs.get(id)?.done;
    return { state: !this.jobs.has(id) ? 'unknown' : done ? 'exited' : 'running', exitCode: done?.exitCode ?? null, threadId: 't', message: done?.message ?? null,
      error: done?.error ?? null, usage: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, requests: 0 }, model: null, logRef: '' };
  }
  /** The jobs that were asked to do this, oldest first. */
  doing(text: string) { return [...this.jobs.values()].filter((x) => x.job.prompt.includes(text)); }
  finish(text: string, message: string) { for (const x of this.doing(text)) x.done ??= { exitCode: 0, message }; }
  die(text: string, error: string) { for (const x of this.doing(text)) x.done ??= { exitCode: 1, message: null, error }; }
}

export const ask = (id: string, patch: Partial<PlanStep> = {}): PlanStep => ({ id, kind: 'ask', on: true, name: id, agent: 'codex', prompt: `请做${id}`, ...patch });
export const both = (a: PlanStep, b: PlanStep, agent: 'codex' | 'same' = 'codex'): PlanCell => ({ id: 'g', kind: 'group', on: true, steps: [a, b], gather: { id: 'sum', agent } });

export async function batchWorld(options: WorldOptions = {}) {
  const codex = new Codex();
  const w = await world({ ...options, app: { ...options.app, engine: { codex, ...options.app?.engine } } });
  const define = (plan: PlanCell[], name = '调研'): Definition => {
    const made = w.flow.definitions.create(w.projectId, name, '', {
      plan, lane: [{ kind: 'prepare', on: true }, { kind: 'develop', on: true }, { kind: 'check', on: true }], train: [],
    });
    w.flow.definitions.choose(w.db.getProject(w.projectId)!, made.id);
    return made;
  };
  return { w, codex, define };
}
