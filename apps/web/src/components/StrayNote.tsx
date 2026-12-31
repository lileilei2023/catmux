import { useEffect, useMemo, useState } from 'react';
import type { Session, SessionEvent, StrayMessage, UserEventPayload } from '@relay/shared';
import { getStrays } from '../api/flowApi';
import { useRelay } from '../store/RelayContext';
import { matchStrays, type StrayPart } from '../utils/strays';
import { isLive } from '../utils/timeline';
import { Icon } from './Icon';
import { RunLog, runTitle } from './RunView';

/**
 * The chat's messages that went to one of its subagents, because the terminal
 * showed that subagent. Asked again whenever one of its subagents changes.
 */
export function useStrays(session: Session, events: SessionEvent[]): Map<number, StrayPart> {
  const { runs } = useRelay();
  const [strays, setStrays] = useState<StrayMessage[]>([]);
  const native = session.runner_mode === 'native' && (session.agent_cli ?? 'claude') === 'claude';
  const key = useMemo(() => Object.values(runs)
    .filter(r => r.session_id === session.id && r.kind === 'subagent' && r.log_ref)
    .map(r => `${r.id}:${r.status}:${r.ended_at ?? ''}`).sort().join(','), [runs, session.id]);
  useEffect(() => {
    if (!native || !key) { setStrays([]); return; }
    let stopped = false;
    getStrays(session.id).then(found => { if (!stopped) setStrays(found); }).catch(() => {});
    return () => { stopped = true; };
  }, [session.id, native, key]);
  return useMemo(() => {
    if (!strays.length) return new Map();
    const sent = events.filter(e => e.kind === 'user' && !e.parent_tool_use_id)
      .map(e => ({ id: e.id, text: String((e.payload as Partial<UserEventPayload>).text ?? ''), created_at: e.created_at }));
    return matchStrays(sent, strays);
  }, [events, strays]);
}

/** Under a message that a subagent got: which one, and what it did with it. Closed at first. */
export function StrayNote({ part }: { part: StrayPart }) {
  const run = useRelay().runs[part.runId];
  const [open, setOpen] = useState(false);
  const name = run ? runTitle(run) : '子代理';
  return <div className="stray-note">
    <button type="button" className="stray-head" aria-expanded={open} onClick={() => setOpen(v => !v)}>
      <Icon name="Workflow" size={14} className="orange" />
      <span className="grow">这条消息进了子代理「{name}」，主对话没有收到</span>
      <span className="dim">{open ? '收起' : '看子代理的处理'}</span>
      <Icon name={open ? 'ChevronDown' : 'ChevronRight'} size={13} className="dim" />
    </button>
    {open && <RunLog runId={part.runId} live={Boolean(run && isLive(run) && part.until === null)} from={part.offset} until={part.until} inline />}
  </div>;
}
