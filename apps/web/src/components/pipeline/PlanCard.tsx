// The plan a person nods at before requirements are split: all of it, what the
// two sides differ on, what is missing, and what each button will do.

import { useState } from 'react';
import type { NeedsYouItem } from '@relay/shared';
import { apiClient } from '../../api/client';
import { useRelay } from '../../store/RelayContext';
import { MarkdownBlock } from '../MarkdownBlock';
import { Sure, useAct } from './BatchProgress';

const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null);

export function PlanCard({ need, inChat }: { need: NeedsYouItem; inChat: boolean }) {
  const { showToast } = useRelay();
  const { busy, act } = useAct();
  const [sent, setSent] = useState(false);
  const { payload } = need;
  const plan = str(payload.plan) ?? str(payload.detail);
  const prompt = str(payload.prompt);
  const missing = str(payload.missing);
  const listed = str(payload.differences);
  const differences = listed && !/^(无|没有)[。.]?$/.test(listed) ? listed : null;
  const answer = (decision: 'accept' | 'dismiss', done: string) => void act(async () => {
    setSent(true);
    try { await apiClient.resolveNeedsYou(need.id, { resolution: { decision }, status: decision === 'accept' ? 'resolved' : 'dismissed' }); }
    finally { setSent(false); }
  }, done);
  return <div className="need plan-card">
    {inChat && <b>{need.title}</b>}
    {prompt && <p>{prompt}</p>}
    {missing && <p className="notice err">{missing}</p>}
    {plan && <div className="plan-text" tabIndex={0} role="region" aria-label="完整计划"><MarkdownBlock text={missing ? plan.replace(/^> 缺少：.*\n+/, '') : plan} onCopy={showToast} /></div>}
    {differences && <div className="plan-differs"><b>两边的分歧</b><MarkdownBlock text={differences} onCopy={showToast} /></div>}
    <p className="small">确认后，对话按这份计划登记需求并开始做。忽略会取消这一批，不拆需求。</p>
    <div className="row wrap">
      <button type="button" className="btn primary" disabled={busy || sent} onClick={() => answer('accept', '已确认，开始拆需求')}>确认计划，开始拆需求</button>
      <Sure label="忽略并取消这一批" sure="确定取消这一批" className="btn" disabled={busy || sent} onSure={() => answer('dismiss', '这一批已取消')} />
    </div>
  </div>;
}
