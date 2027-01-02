// A step with no result: which one, why, and the ways on that can really be
// taken now.

import type { NeedsYouItem, BatchChoice } from '@relay/shared';
import { apiClient } from '../../api/client';
import { useRelay } from '../../store/RelayContext';
import { batchOpen, choiceLabel, CHOICE_DONE, useAct, useBatch } from './BatchProgress';

export function StuckStep({ need, inChat }: { need: NeedsYouItem; inChat: boolean }) {
  const { sessions, selectSession } = useRelay();
  const { busy, act } = useAct();
  const { payload } = need;
  const batch = useBatch(String(payload.batchId));
  const step = batch?.steps.find(s => s.id === payload.stepId);
  const last = step?.attempts.at(-1);
  // As things are now, not as they were when the card was made.
  const choices = batch && step && batchOpen(batch) && last?.attempt === payload.attempt ? step.choices : [];
  const why = typeof payload.detail === 'string' ? payload.detail : null;
  const pick = (choice: BatchChoice) => void act(() => apiClient.resolveNeedsYou(need.id, {
    resolution: choice === 'retry' ? { decision: 'retry' } : { decision: 'answer', answer: choice }, status: 'resolved',
  }), CHOICE_DONE[choice]);
  return <div className="need">
    {inChat && <b>{need.title}</b>}
    {why && <p className="need-detail">{why}</p>}
    <div className="row wrap">
      {choices.map((choice, i) => <button key={choice} type="button" className={`btn ${i === 0 ? 'primary' : ''}`} disabled={busy} onClick={() => pick(choice)}>{choiceLabel(choice, last?.agent)}</button>)}
      {batch && !choices.length && <span className="small">现在没有可选的，看上面的调研进度</span>}
      {!inChat && sessions.some(s => s.id === need.session_id) && <button type="button" className="btn" onClick={() => selectSession(need.session_id, true)}>打开对话</button>}
    </div>
  </div>;
}
