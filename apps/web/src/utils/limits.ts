import type { AgentCli, AgentLimits, LimitWindow, Session } from '@relay/shared';

const STALE_MS = 60 * 60_000;

export interface LimitView {
  pct: number;
  tone: 'ok' | 'warn' | 'full';
  /** Nothing was heard for long, or the window has started over since. */
  stale: boolean;
  reset: boolean;
}

export function limitView(window: LimitWindow, updatedAt: number, now: number): LimitView {
  const reset = window.resets_at <= now;
  const pct = Math.max(0, Math.min(100, Math.round(window.used_pct)));
  return { pct, tone: pct >= 95 ? 'full' : pct >= 80 ? 'warn' : 'ok', stale: reset || now - updatedAt > STALE_MS, reset };
}

export const limitsOf = (limits: AgentLimits[], agent: AgentCli, hostId: string | null) =>
  limits.find(x => x.agent === agent && (x.host_id ?? null) === hostId && (x.five_hour || x.seven_day));

/** null for the window when nobody knows how large it is. */
export function contextUse(session: Session): { tokens: number; window: number | null; pct: number | null } | null {
  const { context_tokens: tokens, context_window: window } = session;
  if (!tokens) return null;
  return { tokens, window: window || null, pct: window ? Math.min(100, Math.round((tokens / window) * 100)) : null };
}
