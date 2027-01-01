// Before a new AI step begins: how much of the agent's 5 hour and weekly quota
// is used. The numbers are what the CLIs report anyway, so this asks nobody.
// Without numbers (an API key, or an agent that reports none) nothing waits.

import { DEFAULT_QUOTA_FIVE_HOUR_PCT, DEFAULT_QUOTA_WEEK_PCT, type AgentCli, type LimitWindow, type Project, type QuotaHold } from '@relay/shared';
import type { FlowEngine } from './engine.js';

const KEY = 'quota_waived';
const NAME: Partial<Record<AgentCli, string>> = { claude: 'Claude', codex: 'Codex', agy: 'Antigravity' };
/** The same window may be reported with an end a little off. */
const SAME_WINDOW_MS = 10 * 60_000;
const LOOK_AGAIN_MS = 60_000;

type Waived = Record<string, number>;

function windows(e: FlowEngine, project: Project, agent: AgentCli): Array<[QuotaHold['window'], LimitWindow, number]> {
  const limits = e.ctx.limits.list().find((x) => x.agent === agent && (x.host_id ?? null) === (project.remote_host_id ?? null));
  const own: Array<[QuotaHold['window'], LimitWindow | null | undefined, number]> = [
    ['seven_day', limits?.seven_day, project.config.quotaWeekPct ?? DEFAULT_QUOTA_WEEK_PCT],
    ['five_hour', limits?.five_hour, project.config.quotaFiveHourPct ?? DEFAULT_QUOTA_FIVE_HOUR_PCT],
  ];
  return own.flatMap(([name, w, limit]) => (w && limit > 0 && w.resets_at > Date.now() && w.used_pct >= limit ? [[name, w, limit] as [QuotaHold['window'], LimitWindow, number]] : []));
}

const clock = (at: number): string => {
  const d = new Date(at); const today = new Date().toDateString() === d.toDateString();
  return `${today ? '' : `${d.getMonth() + 1} 月 ${d.getDate()} 日 `}${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
};

/** Why nothing new is given to this agent right now; null when it may go on. */
export function quotaHold(e: FlowEngine, project: Project, agent: AgentCli): QuotaHold | null {
  const over = windows(e, project, agent);
  if (!over.length) return null;
  const waived = e.store.getState<Waived>(project.id, KEY) ?? {};
  const hit = over.find(([name, w]) => Math.abs((waived[`${agent} ${name}`] ?? 0) - w.resets_at) > SAME_WINDOW_MS);
  if (!hit) return null;
  const [window, w, limit_pct] = hit;
  const used = Math.round(w.used_pct);
  return {
    agent, window, used_pct: used, limit_pct, resets_at: w.resets_at,
    text: window === 'five_hour' ? `${NAME[agent] ?? agent} 的 5 小时额度用了 ${used}%，${clock(w.resets_at)} 重置后自动继续`
      : `${NAME[agent] ?? agent} 的周额度用了 ${used}%，${clock(w.resets_at)} 才重置`,
  };
}

/** Go on all the same, until the windows that are used up now have ended. */
export function waiveQuota(e: FlowEngine, project: Project): void {
  const waived: Waived = { ...e.store.getState<Waived>(project.id, KEY) };
  for (const agent of Object.keys(NAME) as AgentCli[]) for (const [name, w] of windows(e, project, agent)) waived[`${agent} ${name}`] = w.resets_at;
  e.store.setState(project.id, KEY, waived);
}

const armed = new WeakMap<FlowEngine, Set<string>>();

/** Looks again every minute while something waits: the window may end, or the limit be changed. */
export function kickAfterQuota(e: FlowEngine, projectId: string): void {
  const set = armed.get(e) ?? new Set<string>();
  armed.set(e, set);
  if (set.has(projectId)) return;
  set.add(projectId);
  e.later(LOOK_AGAIN_MS, () => { set.delete(projectId); if (e.db.getProject(projectId)) e.resumeHeld(projectId); });
}
