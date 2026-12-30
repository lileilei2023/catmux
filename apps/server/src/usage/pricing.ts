// USD per million tokens. Source, checked 2026-12-30:
// https://platform.claude.com/docs/en/about-claude/pricing
// Cache writes are 1.25x (5 minutes) and 2x (1 hour) the input price.

interface Price { input: number; output: number; read: number }

const PRICES: Array<[RegExp, Price]> = [
  [/fable-5-2|mythos-5-2/, { input: 8, output: 40, read: 0.2 }],
  [/fable-5-1|mythos-5-1/, { input: 10, output: 50, read: 0.25 }],
  [/fable-5|mythos-5/, { input: 10, output: 50, read: 1 }],
  [/opus-5-[56]/, { input: 4, output: 20, read: 0.2 }],
  [/opus-5|opus-4-[5678]/, { input: 5, output: 25, read: 0.5 }],
  [/sonnet-5-[56]/, { input: 2, output: 10, read: 0.1 }],
  [/sonnet-5/, { input: 2, output: 10, read: 0.2 }],
  [/sonnet-4/, { input: 3, output: 15, read: 0.3 }],
  [/haiku-4-5/, { input: 1, output: 5, read: 0.1 }],
];
const HAIKU_5_5: [Price, Price] = [{ input: 0.1, output: 0.5, read: 0.01 }, { input: 0.5, output: 2.5, read: 0.05 }];

/** Short names the CLI accepts, for records that carry no full model id. */
const ALIASES: Record<string, string> = {
  opus: 'claude-opus-5-6', sonnet: 'claude-sonnet-5-6', haiku: 'claude-haiku-5-5', fable: 'claude-fable-5-2',
};

function modelId(model: string | null | undefined): string {
  // "opus[1m]" selects a longer context window of the same model.
  const name = (model ?? '').replace(/\[.*\]$/, '');
  return ALIASES[name] ?? name;
}

/**
 * Context window in tokens, for chats whose CLI did not say; null when not sure.
 * Source, checked 2026-12-30: https://platform.claude.com/docs/en/about-claude/models/overview
 */
export function contextWindow(model: string | null | undefined): number | null {
  if (/\[1m\]$/.test(model ?? '')) return 1_000_000;
  const id = modelId(model);
  if (/(opus|sonnet)-4-[678]|(opus|sonnet|fable|mythos|haiku)-5/.test(id)) return 1_000_000;
  return /(opus|sonnet|haiku)-4-5/.test(id) ? 200_000 : null;
}

export interface TokenCounts {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite5m: number;
  cacheWrite1h: number;
}

/** What one request would cost through the API; null when the model has no known price. */
export function requestCostUsd(model: string | null | undefined, t: TokenCounts): number | null {
  const id = modelId(model);
  const prompt = t.input + t.cacheRead + t.cacheWrite5m + t.cacheWrite1h;
  const price = /haiku-5-5/.test(id) ? HAIKU_5_5[prompt > 100_000 ? 1 : 0] : PRICES.find(([re]) => re.test(id))?.[1];
  if (!price) return null;
  return (t.input * price.input + t.output * price.output + t.cacheRead * price.read +
    t.cacheWrite5m * price.input * 1.25 + t.cacheWrite1h * price.input * 2) / 1_000_000;
}
