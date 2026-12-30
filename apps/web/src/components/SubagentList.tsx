import { useState } from 'react';
import type { Run, SessionEvent, SubagentEventPayload, ToolResultEventPayload, ToolUseEventPayload } from '@relay/shared';
import { useRelay } from '../store/RelayContext';
import { formatDuration } from '../utils/format';
import { describeTool } from '../utils/steps';
import { isLive } from '../utils/timeline';
import { useNow } from '../utils/useNow';
import { Icon } from './Icon';
import { RUN_STATUS } from './RunView';

export interface SubagentCall {
  id: string;
  use?: Partial<ToolUseEventPayload>;
  result?: ToolResultEventPayload;
  children: SessionEvent[];
  run?: Run;
}

const lastOf = <T,>(events: SessionEvent[], kind: SessionEvent['kind']) =>
  [...events].reverse().find(e => e.kind === kind)?.payload as Partial<T> | undefined;

function titleOf({ use, run, children }: SubagentCall): string {
  const said = use?.input?.description;
  return (typeof said === 'string' && said) || run?.title || lastOf<SubagentEventPayload>(children, 'subagent')?.description || '子任务';
}

/** The step under way while it runs, the result in one line afterwards. */
function doing({ run, children, result }: SubagentCall): string {
  if (!run) return result?.isError ? result.content.split('\n')[0] : '';
  if (!isLive(run)) return run.summary ?? '';
  const step = lastOf<ToolUseEventPayload>(children, 'tool_use');
  return step?.name ? `${step.name} ${describeTool(step.name, step.input ?? {})}` : run.summary ?? '';
}

function Row({ call, now }: { call: SubagentCall; now: number }) {
  const { showRun, panelRunId } = useRelay();
  const [open, setOpen] = useState(false);
  const { run, result } = call;
  // A result alone only says that a background agent was started, never that it is done.
  const status = run ? RUN_STATUS[run.status] : result?.isError
    ? { label: '没启动成功', icon: 'CircleX' as const, tone: 'red' }
    : { label: '状态未知', icon: 'CircleHelp' as const, tone: 'dim' };
  const title = titleOf(call);
  const line = doing(call);
  const raw = !run && result?.content;
  const facts = run ? [status.label, formatDuration((run.ended_at ?? now) - run.started_at), run.cost_usd ? `$${run.cost_usd.toFixed(2)}` : null] : [status.label];
  return <li>
    <button type="button" className={`agent-row ${run && panelRunId === run.id ? 'sel' : ''}`} disabled={!run && !raw}
      aria-label={`${title}，${status.label}${run ? '，看过程' : ''}`} aria-expanded={run ? undefined : open}
      onClick={() => (run ? showRun(run.id) : setOpen(v => !v))}>
      <Icon name={status.icon} size={15} className={status.tone} />
      <span className="agent-main"><span className="agent-title" title={title}>{title}</span>
        {line && <span className="agent-line" title={line}>{line}</span>}</span>
      <span className={`agent-facts ${run && isLive(run) ? 'blue' : ''}`}>{facts.filter(Boolean).join(' · ')}</span>
      {(run || raw) && <Icon name={open ? 'ChevronDown' : 'ChevronRight'} size={14} className="dim" />}
    </button>
    {open && raw && <pre className="runlog-out">{raw}</pre>}
  </li>;
}

/** Subtasks of a chat with what the executor knows about each. */
export function SubagentList({ calls }: { calls: SubagentCall[] }) {
  const live = calls.filter(c => c.run && isLive(c.run)).length;
  const now = useNow(1000, live > 0);
  return <section className="agents" aria-label="子任务">
    {calls.length > 1 && <header className="row"><Icon name="Workflow" size={14} className="blue" />
      <b>{calls.length} 个子任务</b>{live > 0 && <span className="small">{live} 个在跑</span>}</header>}
    <ul>{calls.map(call => <Row key={call.id} call={call} now={now} />)}</ul>
  </section>;
}
