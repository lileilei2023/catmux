import type { Session } from './types.js';

export interface CacheHitRates {
  /** Whole chat, lanes included: the same tokens the cost is made of. */
  total: number;
  /** null when no request of the main chat is counted yet. */
  main: number | null;
  /** null when the chat has no lane usage. */
  lane: number | null;
  /** The main chat's latest request. */
  last: number;
}

const rate = (read: number, prompt: number) => (prompt > 0 ? read / prompt : null);

/** Hit rates of a chat from its stored totals; null while it has no usage yet. */
export function cacheHitRates(session: Session): CacheHitRates | null {
  const read = session.total_cache_read;
  const prompt = session.total_input_tokens + read + session.total_cache_create;
  const total = rate(read, prompt);
  if (total === null) return null;
  const lane = session.lane_usage;
  const lanePrompt = lane ? lane.input + lane.cache_read + lane.cache_create : 0;
  return {
    total,
    main: rate(read - (lane?.cache_read ?? 0), prompt - lanePrompt),
    lane: lane ? rate(lane.cache_read, lanePrompt) : null,
    last: session.last_cache_hit_rate,
  };
}

/** "97.1%"; anything short of all is never shown as 100%. */
export function formatHitRate(value: number): string {
  const share = value > 1 ? value / 100 : value;
  let pct = Math.round(share * 1000) / 10;
  if (pct >= 100 && share < 1) pct = 99.9;
  return `${pct >= 100 ? 100 : pct.toFixed(1)}%`;
}
