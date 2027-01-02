// A project whose pipeline has steps before the split, and a Codex that hands in
// what the test tells it to.

import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Pipeline, PlanCell, PlanStep } from '@relay/shared';
import type { CodexJob, CodexState } from '../runners/codex-exec.js';
import type { CodexRunner } from '../scheduler/blocks/types.js';
import { world, type World, type WorldOptions } from './flow-world.js';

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
  const w = await world({ ...options, app: { ...options.app, engine: { codex, typeNoticeMs: 0, ...options.app?.engine } } });
  /** A pipeline with steps before the split, put to use in the project. */
  const define = (plan: PlanCell[], name = '调研'): Pipeline => {
    const made = w.flow.createPipeline(w.projectId, {
      name, description: '', plan, lane: [{ kind: 'prepare', on: true }, { kind: 'develop', on: true }, { kind: 'check', on: true }], train: [],
    });
    w.db.updateProject(w.projectId, { pipeline_id: made.id });
    return made;
  };
  return { w, codex, define };
}

/** What Claude Code would write about a chat, in the home the tests give it. */
export function records(w: World, chat: string) {
  const id = w.db.getSession(chat)!.claude_session_id!;
  const dir = join(w.home, '.claude/projects/-p');
  const file = join(dir, `${id}.jsonl`);
  mkdirSync(join(dir, id, 'subagents'), { recursive: true });
  const line = (x: object) => appendFileSync(file, `${JSON.stringify(x)}\n`);
  /** The messages Saidone sent that dispatch subagents, with what each was asked. */
  const dispatched = () => w.chat.to(chat).filter((x) => x.includes('[saidone-send:')).flatMap((text) =>
    [...text.matchAll(/subagent_type 写 "([^"]+)".*?prompt：(读 (\S+) ，.*?\[saidone-run:(att_\w+)\])/g)]
      .map((m) => ({ text, type: m[1], prompt: m[2], task: m[3], attempt: m[4], call: `toolu_${m[4]}`, agent: `a${m[4].slice(4)}` })));
  type Sent = ReturnType<typeof dispatched>[number];
  return {
    file, line, dispatched,
    /** As an entry of its own, the way an idle chat takes a message in. */
    took: (text: string) => line({ type: 'user', message: { role: 'user', content: text } }),
    call: (x: Sent, type = x.type) => line({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: x.call, name: 'Agent', input: { subagent_type: type, prompt: x.prompt } }] } }),
    refuse: (x: Sent, why: string) => line({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: x.call, is_error: true, content: why }] } }),
    /** The subagent's own record, and the notice that it ended. */
    finish(x: Sent, result: string, meta: object = {}) {
      writeFileSync(join(dir, id, 'subagents', `agent-${x.agent}.meta.json`), JSON.stringify({ agentType: x.type, toolUseId: x.call, ...meta }));
      writeFileSync(join(dir, id, 'subagents', `agent-${x.agent}.jsonl`), `${JSON.stringify({ type: 'assistant', message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: result }] } })}\n`);
      line({ type: 'queue-operation', operation: 'enqueue', content: `<task-notification>\n<tool-use-id>${x.call}</tool-use-id>\n<status>completed</status>\n</task-notification>` });
    },
  };
}
