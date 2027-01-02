// One thing an AI is asked to do before requirements are split: the text it is
// given. Who does it is settled by the step, never by a model.

import type { AgentCli, Batch, PlanGather, PlanStep } from '@relay/shared';
import { cellLabel } from '@relay/shared';

/** claude: a read-only subagent of the person's own chat. codex: a job Saidone starts itself. */
export type Worker = 'claude' | 'codex';
export const workerOf = (step: Pick<PlanStep | PlanGather, 'agent'>): Worker => (step.agent === 'codex' ? 'codex' : 'claude');
export const agentOf = (worker: Worker): AgentCli => worker;

export const labelOf = (step: PlanStep): string => cellLabel(step);

export interface AskInput {
  batch: Pick<Batch, 'id'>;
  label: string;
  /** The person's own words. */
  request: string;
  /** What the chat wrote down of an earlier conversation. */
  brief: string | null;
  /** What the step before this one came to, as a file to read. */
  earlier: string | null;
  prompt?: string;
}

export function askText(x: AskInput): string {
  return [
    `你在做「${x.label}」。只读代码，不要改任何文件，不要提交。`,
    ...(x.brief ? ['任务：', x.brief] : []),
    '用户原话：', x.request,
    ...(x.earlier ? [`上一步的结果在这个文件里，先读它：${x.earlier}`] : []),
    ...(x.prompt?.trim() ? ['要求：', x.prompt.trim()] : []),
    '自己读代码核对，结论要有依据。最后一次回复写完整的结果，不要只给摘要。',
  ].join('\n');
}
