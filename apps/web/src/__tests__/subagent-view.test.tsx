import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { Run, SessionEvent } from '@relay/shared';
import { orphanAgents } from '../components/ChatFeed';
import { StrayNote } from '../components/StrayNote';
import { SubagentList } from '../components/SubagentList';
import { foldLog } from '../utils/runLog';

const run = {
  id: 'r1', project_id: 'p', session_id: 's', task_id: null, kind: 'subagent', agent: 'claude', model: null, title: 'lane A：对话区',
  status: 'running', summary: null, log_ref: '/x/agent-a1.jsonl', log_bytes: 100, tool_use_id: 't1', external_id: 'a1',
  started_at: Date.now() - 60_000, ended_at: null, cost_usd: null,
} as unknown as Run;

vi.mock('../store/RelayContext', () => ({
  useRelay: () => ({ runs: { r1: run }, showRun: () => {}, panelRunId: null, showToast: () => {} }),
}));

describe('subagents in the chat', () => {
  it('lists a subagent closed, to be opened in place', () => {
    const html = renderToStaticMarkup(<SubagentList calls={[{ id: 't1', children: [], run }]} />);
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('lane A：对话区，进行中，展开过程');
    expect(html).not.toContain('runlog');
  });

  it('says under a message that a subagent got it, closed at first', () => {
    const html = renderToStaticMarkup(<StrayNote part={{ runId: 'r1', text: 'hi', at: 1, offset: 10, until: null }} />);
    expect(html).toContain('这条消息进了子代理「lane A：对话区」，主对话没有收到');
    expect(html).toContain('aria-expanded="false"');
    expect(html).not.toContain('runlog');
  });

  it('shows a Codex agent’s actual progress and result, with no live count for unknown state', () => {
    const codex = { ...run, agent: 'codex', title: 'pass · Planck' } as const;
    const html = renderToStaticMarkup(<SubagentList calls={[
      { id: 't1', use: { input: { description: 'pass' } }, children: [], run: { ...codex, summary: 'Bash npm test' } },
      { id: 't2', children: [], run: { ...codex, id: 'r2', status: 'waiting', summary: '没有足够的 Codex 记录确认当前状态' } },
      { id: 't3', children: [], run: { ...codex, id: 'r3', status: 'failed', summary: 'provider unavailable', ended_at: Date.now() } },
    ]} />);
    expect(html).toContain('pass · Planck，进行中，展开过程');
    expect(html).toContain('Bash npm test');
    expect(html).toContain('1 个在跑');
    expect(html).toContain('状态未知，展开过程');
    expect(html).toContain('失败，展开过程');
    expect(html).toContain('provider unavailable');
  });

  it('includes a transcript-only run exactly once and then groups it under its parent call', () => {
    const codex: Run = { ...run, agent: 'codex', tool_use_id: 'codex-sub' };
    expect(orphanAgents([], ['codex-sub'], [codex])).toEqual(['codex-sub']);
    expect(orphanAgents([], [], [codex])).toEqual(['codex-sub']);
    const event: SessionEvent = { id: 1, session_id: 's', created_at: 1, parent_tool_use_id: null, kind: 'tool_use', payload: { toolUseId: 'call_real' } };
    expect(orphanAgents([event], ['call_real'], [{ ...codex, tool_use_id: 'call_real' }])).toEqual([]);
  });

  it('keeps the mark on a message that was meant for the chat', () => {
    expect(foldLog([{ kind: 'task', text: 'build' }, { kind: 'task', text: 'hi', stray: true }])).toEqual([
      { kind: 'task', text: 'build', more: false, stray: undefined },
      { kind: 'task', text: 'hi', more: true, stray: true },
    ]);
  });

  it('keeps image results and media paths in the progress log', () => {
    const image = { format: 'png', url: '/api/sessions/s/transcript-media/a.png' };
    expect(foldLog([
      { kind: 'tool', name: 'Read', text: '/tmp/p.png', files: ['/tmp/p.png'] },
      { kind: 'result', text: '', images: [image] },
      { kind: 'result', text: '', images: [image] },
    ])).toEqual([
      { kind: 'tool', name: 'Read', text: '/tmp/p.png', files: ['/tmp/p.png'], result: '', images: [image] },
      { kind: 'media', images: [image] },
    ]);
  });
});
