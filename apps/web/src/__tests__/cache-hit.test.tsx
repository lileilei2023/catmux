import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { formatHitRate, type Session } from '@relay/shared';
import { hitRateLines, StatusBar } from '../components/StatusBar';

vi.mock('../store/RelayContext', () => ({
  useRelay: () => ({ openSettings: () => {}, limits: [], projects: [], gitBySession: {}, refreshGit: async () => {}, showToast: () => {} }),
}));

const NOW = Date.now();
const chat = (extra: Partial<Session>): Session => ({
  id: 's', project_id: 'p', task_id: null, runner_mode: 'native', model: 'claude-opus-5-6', claude_session_id: null, parent_session_id: null,
  title: 't', cwd: '/w', status: 'idle', active_subagents: 0, context_pct: 0, cache_ttl_sec: 3600, last_active_at: NOW - 60_000,
  last_cache_hit_rate: 0.98, total_input_tokens: 0, total_cache_read: 0, total_cache_create: 0, total_output_tokens: 0, total_cost_usd: 0,
  created_at: NOW, updated_at: NOW, ...extra,
} as Session);
const lamp = (session: Session) => {
  const html = renderToStaticMarkup(<StatusBar session={session} />);
  const tag = html.match(/<span class="cache-lamp[^>]*>/)![0];
  return { html, title: tag.match(/title="([^"]*)"/)![1].replace(/&#x27;/g, "'").split('\n') };
};

describe('cache hit rate in the status bar', () => {
  it('keeps one decimal and never rounds a miss up to 100%', () => {
    expect(formatHitRate(0.9714)).toBe('97.1%');
    expect(formatHitRate(0.997)).toBe('99.7%');
    expect(formatHitRate(0.99996)).toBe('99.9%');
    expect(formatHitRate(1)).toBe('100%');
    expect(formatHitRate(0)).toBe('0.0%');
  });
  it('lists the main chat and the latest request, and lanes only when there are some', () => {
    expect(hitRateLines({ total: 0.9, main: 0.9, lane: null, last: 0.95 })).toEqual([
      '整个对话累计缓存命中 90.0%，含所有 lane', '主对话 90.0%', '最近一次请求 95.0%',
    ]);
    expect(hitRateLines({ total: 0.997, main: 0.998, lane: 0.5, last: 1 })).toEqual([
      '整个对话累计缓存命中 99.7%，含所有 lane', '主对话 99.8%', 'lane 50.0%', '最近一次请求 100%',
    ]);
  });
  it('shows the whole-chat rate next to the main chat countdown', () => {
    const none = lamp(chat({}));
    expect(none.html).not.toContain('cache-hit-total');
    expect(none.html).toContain('命中未上报');
    expect(none.title).toEqual(['主对话在这段时间内继续，上下文按缓存价算']);

    const main = lamp(chat({ total_input_tokens: 3, total_cache_read: 997, total_cost_usd: 1.2 }));
    expect(main.html).toContain('· 99.7%');
    expect(main.html).toContain('缓存 59:');
    expect(main.title.slice(1)).toEqual(['整个对话累计缓存命中 99.7%，含所有 lane', '主对话 99.7%', '最近一次请求 98.0%']);

    const lanes = lamp(chat({ total_input_tokens: 0, total_cache_read: 1500, total_cache_create: 500, lane_usage: { input: 0, cache_read: 500, cache_create: 500 } }));
    expect(lanes.html).toContain('· 75.0%');
    expect(lanes.title.slice(1)).toEqual(['整个对话累计缓存命中 75.0%，含所有 lane', '主对话 100%', 'lane 50.0%', '最近一次请求 98.0%']);
  });

  it('distinguishes observed 0% from missing usage and does not show a Claude timer for Codex', () => {
    const codex = chat({ agent_cli: 'codex', last_active_at: null, last_cache_hit_rate: 0 });
    const none = lamp(codex);
    expect(none.html).toContain('交互式 PTY');
    expect(none.html).toContain('缓存命中未上报');
    expect(none.html).not.toContain('0.0%');
    expect(none.title.join()).toContain('尚未上报可用于计算缓存命中率的用量');

    const miss = lamp({ ...codex, total_input_tokens: 3, total_cache_create: 97, last_request_cache_hit_rate: 0 });
    expect(miss.html).toContain('缓存命中 0.0%');
    expect(miss.html).not.toContain('未上报');
    expect(miss.html).not.toContain('缓存已过期');
    expect(miss.title).toEqual(['整个对话累计缓存命中 0.0%，含所有 lane', '主对话 0.0%', '最近一次请求 0.0%']);
  });

  it('displays measurable lane usage even if Antigravity reported no main usage', () => {
    const agy = chat({ agent_cli: 'agy', last_active_at: null, last_request_cache_hit_rate: null });
    expect(lamp(agy).html).toContain('缓存命中未上报');
    expect(lamp({ ...agy, total_input_tokens: 10, total_cache_read: 90, lane_usage: { input: 10, cache_read: 90, cache_create: 0 } }).title)
      .toEqual(['整个对话累计缓存命中 90.0%，含所有 lane', 'lane 90.0%']);
  });
});
