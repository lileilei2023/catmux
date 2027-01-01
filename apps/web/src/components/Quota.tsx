import { useState } from 'react';
import type { AgentLimits, LimitWindow } from '@relay/shared';
import { useHereName } from '../store/place';
import { useRelay } from '../store/RelayContext';
import { formatAgo, formatWhen } from '../utils/format';
import { limitView } from '../utils/limits';
import { useNow } from '../utils/useNow';
import { AGENT_META, AgentIcon } from './ModelEffortPicker';
import { Icon } from './Icon';

/** How much of one window is used. Old numbers are greyed out rather than passed off as current. */
export function QuotaBar({ label, window: w, updatedAt, now }: { label: string; window: LimitWindow; updatedAt: number; now: number }) {
  const { pct, tone, stale, reset } = limitView(w, updatedAt, now);
  const name = label === '5h' ? '5 小时额度' : '每周额度';
  const detail = `${name}：${reset ? `已经在 ${formatWhen(w.resets_at, now)} 重置，还没有新数据` : `用了 ${pct}%，${formatWhen(w.resets_at, now)} 重置`}`
    + (stale && !reset ? `（${formatAgo(updatedAt, now)}前的数据）` : '');
  return <span className={`quota is-${tone} ${stale ? 'is-stale' : ''}`} title={detail} role="img" aria-label={detail}>
    <span>{label}</span><i><b style={{ width: `${reset ? 0 : pct}%` }} /></i><span className="quota-pct">{reset ? '—' : `${pct}%`}</span>
  </span>;
}

export function QuotaPair({ limits, now }: { limits: AgentLimits; now: number }) {
  return <>
    {limits.five_hour && <QuotaBar label="5h" window={limits.five_hour} updatedAt={limits.updated_at} now={now} />}
    {limits.seven_day && <QuotaBar label="周" window={limits.seven_day} updatedAt={limits.updated_at} now={now} />}
  </>;
}

const FOLD_KEY = 'relay_quota_folded';

/** Every machine and agent with a quota, at the foot of the side bar. */
export function QuotaOverview() {
  const { limits, remoteHosts } = useRelay();
  const hereName = useHereName();
  const now = useNow(60_000);
  const [folded, setFolded] = useState(() => { try { return localStorage.getItem(FOLD_KEY) === '1'; } catch { return false; } });
  const list = limits.filter(x => x.five_hour || x.seven_day)
    .map(x => ({ x, host: x.host_id ? remoteHosts.find(h => h.id === x.host_id)?.name ?? '远程' : hereName }))
    .sort((a, b) => a.host.localeCompare(b.host, 'zh-CN') || a.x.agent.localeCompare(b.x.agent));
  if (!list.length) return null;
  const worst = Math.max(...list.flatMap(({ x }) => [x.five_hour, x.seven_day]).map(w => (w && w.resets_at > now ? w.used_pct : 0)));
  const toggle = () => { setFolded(!folded); try { localStorage.setItem(FOLD_KEY, folded ? '0' : '1'); } catch { /* not kept */ } };
  return <section className="quotas" aria-label="额度">
    <button type="button" className="quotas-head" aria-expanded={!folded} onClick={toggle}>
      <Icon name={folded ? 'ChevronRight' : 'ChevronDown'} size={12} className="dim" />额度
      {folded && <span className={`push ${worst >= 95 ? 'red' : worst >= 80 ? 'orange' : ''}`}>最高 {Math.round(worst)}%</span>}
    </button>
    {!folded && <ul>{list.map(({ x, host }) => <li key={host + x.agent} title={`${host} · ${AGENT_META[x.agent].label}${x.plan ? ` · ${x.plan}` : ''}`}>
      <AgentIcon agent={x.agent} size={13} /><span className="cut">{host}</span><QuotaPair limits={x} now={now} />
    </li>)}</ul>}
  </section>;
}
