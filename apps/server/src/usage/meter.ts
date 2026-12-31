// Turns the usage fields of transcript lines into exact, priced differences.

import type { UsageDelta } from '@relay/shared';
import { requestCostUsd, type TokenCounts } from './pricing.js';

const count = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);

/** The `usage` object of an assistant message. */
export function readUsage(usage: Record<string, unknown>): TokenCounts {
  const split = usage.cache_creation && typeof usage.cache_creation === 'object'
    ? usage.cache_creation as Record<string, unknown> : {};
  const cacheWrite1h = count(split.ephemeral_1h_input_tokens);
  const cacheWrite5m = Math.max(count(split.ephemeral_5m_input_tokens), count(usage.cache_creation_input_tokens) - cacheWrite1h);
  return {
    input: count(usage.input_tokens), output: count(usage.output_tokens),
    cacheRead: count(usage.cache_read_input_tokens), cacheWrite5m, cacheWrite1h,
  };
}

export const promptTokens = (t: TokenCounts) => t.input + t.cacheRead + t.cacheWrite5m + t.cacheWrite1h;
const isEmpty = (t: TokenCounts) => promptTokens(t) + t.output === 0;
export const requestCacheHitRate = (t: TokenCounts): number | null => {
  const prompt = promptTokens(t);
  return prompt > 0 ? t.cacheRead / prompt : null;
};

/** Codex includes cache reads and writes in input. An omitted read counter is not a miss. */
export function readCodexUsage(usage: Record<string, unknown>): TokenCounts | null {
  const { input_tokens: prompt, cached_input_tokens: cacheRead, output_tokens: output, cache_write_input_tokens: cacheWrite5m = 0 } = usage;
  const valid = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
  if (!valid(prompt) || !valid(cacheRead) || !valid(output) || !valid(cacheWrite5m) || cacheRead + cacheWrite5m > prompt) return null;
  return { input: prompt - cacheRead - cacheWrite5m, output, cacheRead, cacheWrite5m, cacheWrite1h: 0 };
}

const toCounts = (d: UsageDelta): TokenCounts => ({
  input: d.inputTokens, output: d.outputTokens, cacheRead: d.cacheReadTokens,
  cacheWrite1h: d.ephemeral1hTokens ?? 0, cacheWrite5m: d.cacheCreateTokens - (d.ephemeral1hTokens ?? 0),
});

/** Cost of a stored delta: what the runner reported, else the model's price. */
export function deltaCostUsd(d: UsageDelta, fallbackModel?: string | null): number | null {
  if (d.costUsd !== undefined) return d.costUsd;
  return requestCostUsd(d.model ?? fallbackModel, toCounts(d));
}

/**
 * Claude writes one request over several lines that repeat its message id, and
 * the last one has the final numbers. Every line yields the difference to the
 * line before, so that the sum always equals each request counted once.
 */
export class UsageMeter {
  private readonly seen = new Map<string, { t: TokenCounts; cost: number | null }>();

  /** `last` is what an earlier process already counted for the newest request. */
  constructor(last?: UsageDelta) {
    if (last?.messageId) this.seen.set(last.messageId, { t: toCounts(last), cost: last.costUsd ?? null });
  }

  /** null when the line adds nothing. */
  add(messageId: string | undefined, model: string | undefined, t: TokenCounts): UsageDelta | null {
    const before = messageId ? this.seen.get(messageId) : undefined;
    if (!before && isEmpty(t)) return null;
    const cost = requestCostUsd(model, t);
    if (messageId) this.seen.set(messageId, { t, cost });
    const p = before?.t ?? { input: 0, output: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0 };
    const d = {
      input: t.input - p.input, output: t.output - p.output, cacheRead: t.cacheRead - p.cacheRead,
      cacheWrite5m: t.cacheWrite5m - p.cacheWrite5m, cacheWrite1h: t.cacheWrite1h - p.cacheWrite1h,
    };
    if (Object.values(d).every((v) => v === 0)) return null;
    return {
      inputTokens: d.input, outputTokens: d.output, cacheReadTokens: d.cacheRead,
      cacheCreateTokens: d.cacheWrite5m + d.cacheWrite1h,
      ephemeral5mTokens: d.cacheWrite5m, ephemeral1hTokens: d.cacheWrite1h,
      costUsd: cost === null ? null : cost - (before?.cost ?? 0),
      contextTokens: promptTokens(t), requestCacheHitRate: requestCacheHitRate(t), model, messageId,
    };
  }
}
