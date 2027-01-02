import { useEffect, useState } from 'react';
import type { Run, SessionEvent, SubagentEventPayload, ToolResultEventPayload, ToolUseEventPayload } from '@relay/shared';
import { getRunLog } from '../api/flowApi';
import { useRelay } from '../store/RelayContext';
import { formatDuration } from '../utils/format';
import { describeTool } from '../utils/steps';
import { isLive } from '../utils/timeline';
import { useNow } from '../utils/useNow';
import { Icon } from './Icon';
import { statusForRun, runLoad, RunLog, runModel, RunTalk } from './RunView';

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
  if (run?.agent === 'codex') return run.title;
  const said = use?.input?.description;
  return (typeof said === 'string' && said) || run?.title || lastOf<SubagentEventPayload>(children, 'subagent')?.description || '子任务';
}

/** Enough of the end of a transcript for its last steps. */
const TAIL_BYTES = 48 * 1024;
const STEP_MS = 2500;

/** The latest step of a running subagent, read from the end of its transcript as it grows. */
function useLatestStep(run: Run | undefined, live: boolean): string | null {
  const [step, setStep] = useState<string | null>(null);
  const runId = run?.id;
  const ready = Boolean(run?.log_ref);
  useEffect(() => {
    setStep(null);
    if (!runId || !live || !ready) return;
    let stopped = false;
    let timer = 0;
    // Starts in the middle of a line, which is then left out.
    let next = Math.max(0, (run?.log_bytes ?? 0) - TAIL_BYTES);
    async function read() {
      try {
        const res = await getRunLog(runId!, next);
        if (stopped) return;
        next = res.next;
        const last = [...res.entries].reverse().find(e => e.kind === 'tool' || (e.kind === 'text' && e.text.trim()));
        if (last) setStep(last.kind === 'tool' ? `${last.name ?? '工具'} ${last.text}` : last.text.trim().split('\n')[0]);
        if (res.done) return;
      } catch {
        // The next round tries again.
      }
      if (!stopped) timer = window.setTimeout(read, document.hidden ? STEP_MS * 4 : STEP_MS);
    }
    void read();
    return () => { stopped = true; window.clearTimeout(timer); };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- where to start is only read once
  }, [runId, live, ready]);
  return live ? step : null;
}

/** The step under way while it runs, the result in one line afterwards. */
function doing({ run, children, result }: SubagentCall): string {
  if (!run) return result?.isError ? result.content.split('\n')[0] : '';
  if (run.agent === 'codex') return run.summary ?? '';
  if (!isLive(run)) return run.summary ?? '';
  const step = lastOf<ToolUseEventPayload>(children, 'tool_use');
  return step?.name ? `${step.name} ${describeTool(step.name, step.input ?? {})}` : run.summary ?? '';
}

function Row({ call, now }: { call: SubagentCall; now: number }) {
  const { showRun, panelRunId } = useRelay();
  const [open, setOpen] = useState(false);
  const { run, result } = call;
  const live = Boolean(run && isLive(run));
  const latest = useLatestStep(run, live && !open && run?.agent !== 'codex');
  // A result alone only says that a background agent was started, never that it is done.
  const status = run ? statusForRun(run) : result?.isError
    ? { label: '没启动成功', icon: 'CircleX' as const, tone: 'red' }
    : { label: '状态未知', icon: 'CircleHelp' as const, tone: 'dim' };
  const title = titleOf(call);
  const line = latest ?? doing(call);
  const raw = !run && result?.content;
  const load = run ? [runModel(run), ...runLoad(run)].filter(Boolean).join(' · ') : '';
  const facts = run ? [status.label, live || run.ended_at !== null ? formatDuration((run.ended_at ?? now) - run.started_at) : null, run.cost_usd ? `$${run.cost_usd.toFixed(2)}` : null] : [status.label];
  return <li>
    <button type="button" className={`agent-row ${run && panelRunId === run.id ? 'sel' : ''}`} disabled={!run && !raw}
      aria-label={`${title}，${status.label}，${open ? '收起' : '展开'}过程`} aria-expanded={open}
      onClick={() => setOpen(v => !v)}>
      <Icon name={status.icon} size={15} className={status.tone} />
      <span className="agent-main"><span className="agent-top"><span className="agent-title" title={title}>{title}</span>
        {line && <span className="agent-line" title={line}>{line}</span>}</span>
        {load && <span className="agent-load">{load}</span>}</span>
      <span className={`agent-facts ${live ? 'blue' : ''}`}>{facts.filter(Boolean).join(' · ')}</span>
      {(run || raw) && <Icon name={open ? 'ChevronDown' : 'ChevronRight'} size={14} className="dim" />}
    </button>
    {open && raw && <pre className="runlog-out">{raw}</pre>}
    {open && run && <div className="agent-log">
      {run.log_ref ? <RunLog runId={run.id} live={live} inline /> : <p className="small">没有可读取的过程记录。</p>}
      <RunTalk run={run} />
      <button type="button" className="textbtn" onClick={() => showRun(run.id)}>在侧栏打开<Icon name="ChevronRight" size={13} /></button>
    </div>}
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
