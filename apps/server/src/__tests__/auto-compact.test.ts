import { afterEach, expect, it } from 'vitest';
import { CACHE_TTL_1H_SEC, CACHE_TTL_5M_SEC, type Session } from '@relay/shared';
import { AUTO_COMPACT_CODE, compactReason, type CompactFacts } from '../runners/auto-compact.js';
import { TerminalScreen } from '../routes/terminal-screen.js';
import { done, plan, report, world, type World } from './flow-world.js';

const NOW = 1_800_000_000_000;
const MIN = 60_000;

function facts(session: Partial<Session> = {}, more: Partial<CompactFacts> = {}): CompactFacts {
  return {
    session: {
      status: 'idle', agent_cli: 'claude', archived: false, context_tokens: 250_000, cache_ttl_sec: CACHE_TTL_1H_SEC,
      last_active_at: NOW - 55 * MIN, ...session,
    } as Session,
    now: NOW, enabled: true, active: true, lanesBusy: false, asking: false, unsent: false, typing: false,
    lastCompactAt: null, batchDoneAt: null, ...more,
  };
}

it('compacts an idle chat with a 1-hour cache and 200k tokens or more at about 90% of the cache, and not when it is too late', () => {
  expect(compactReason(facts())).toEqual({ kind: 'idle', tokens: 250_000 });
  // 54 minutes is 90%; up to 3 minutes before the end there is time for the summary.
  expect(compactReason(facts({ last_active_at: NOW - 54 * MIN }))).toMatchObject({ kind: 'idle' });
  expect(compactReason(facts({ last_active_at: NOW - 57 * MIN }))).toMatchObject({ kind: 'idle' });
  expect(compactReason(facts({ last_active_at: NOW - 53 * MIN }))).toBeNull();
  expect(compactReason(facts({ last_active_at: NOW - 58 * MIN }))).toBeNull();
  expect(compactReason(facts({ last_active_at: NOW - 70 * MIN }))).toBeNull();
  // Only a 1-hour cache, only from 200k tokens on.
  expect(compactReason(facts({ cache_ttl_sec: CACHE_TTL_5M_SEC, last_active_at: NOW - 4.6 * MIN }))).toBeNull();
  expect(compactReason(facts({ context_tokens: 199_000 }))).toBeNull();
});

it('compacts a large chat once its batch is finished, and never while anything is open', () => {
  const batch = facts({ last_active_at: NOW - 2 * MIN, context_tokens: 120_000 }, { batchDoneAt: NOW - MIN });
  expect(compactReason(batch)).toEqual({ kind: 'batch', tokens: 120_000 });
  expect(compactReason({ ...batch, session: { ...batch.session, context_tokens: 90_000 } })).toBeNull();
  for (const open of [{ lanesBusy: true }, { asking: true }, { unsent: true }, { typing: true }, { enabled: false }, { active: false }]) {
    expect(compactReason({ ...batch, ...open })).toBeNull();
    expect(compactReason({ ...facts(), ...open })).toBeNull();
  }
  for (const session of [{ status: 'running' as const }, { status: 'needs_you' as const }, { archived: true }, { agent_cli: 'codex' as const }]) {
    expect(compactReason({ ...batch, session: { ...batch.session, ...session } })).toBeNull();
  }
});

it('shares one record of the last compaction between both reasons, so nothing is compacted twice', () => {
  const batch = facts({ last_active_at: NOW - 55 * MIN }, { batchDoneAt: NOW - 56 * MIN });
  expect(compactReason(batch)).toMatchObject({ kind: 'batch' });
  // Compacted after the last turn, by Relay or by Claude Code itself: neither reason holds again.
  expect(compactReason({ ...batch, lastCompactAt: NOW - 50 * MIN })).toBeNull();
  // A batch compacted before is not a reason again, but the idle rule still sees the new turn.
  expect(compactReason({ ...batch, lastCompactAt: NOW - 55.5 * MIN })).toMatchObject({ kind: 'idle' });
});

it('tells text typed on the input line from a grey suggestion', async () => {
  const screen = new TerminalScreen();
  const draw = (input: string) => { screen.write(`\x1b[2J\x1b[H${'─'.repeat(40)}\r\n❯\u00a0${input}\r\n${'─'.repeat(40)}\r\n`); return screen.typedInput(); };
  expect(await draw('')).toBe(false);
  expect(await draw('\x1b[2m修好它\x1b[22m')).toBe(false);
  expect(await draw('还没发出去')).toBe(true);
  screen.dispose();
});

let w: World;
afterEach(async () => { await w?.close(); });

it('sends /compact once a batch is finished, with a line saying why, and the next batch goes on as before', async () => {
  w = await world();
  const chat = await w.begin([{ title: '甲', accept: ['甲能用'], lane: 'A' }]);
  const compactor = w.handle.compactor;
  const large = () => {
    w.db.updateSession(chat, { last_active_at: Date.now() });
    w.db.saveContext(chat, { tokens: 150_000, window: 200_000 });
  };
  large();
  // The lane is still being built.
  expect(await compactor.check()).toEqual([]);

  w.commit(w.lane('A'), 'a1.txt', '1\n', 1);
  w.chat.say(chat, report(done(1), 'A'));
  await w.wait(() => w.lane('A').status === 'boarded');
  // Whether the train may leave is asked of the user, not of the chat: it does not hold the compaction back.
  expect((await w.confirmed()).session_id).toBe(chat);
  large();
  await new Promise((r) => setTimeout(r, 5));
  expect(await compactor.check()).toEqual([chat]);
  expect(w.chat.to(chat).at(-1)).toBe('/compact');
  const notes = w.db.listEvents(chat).filter((x) => x.payload.code === AUTO_COMPACT_CODE);
  expect(notes.map((x) => x.payload.message)).toEqual(['这批需求都做完了，上下文有 15 万 token，自动压缩，之后每轮少读一些']);
  // /compact ends without a Stop hook: its output says the chat is free again.
  expect(w.db.getSession(chat)?.status).toBe('running');
  w.chat.notice(chat, { level: 'info', code: 'claude_context_compacted', message: '上下文已压缩', detail: '摘要' });
  expect(w.db.getSession(chat)?.status).toBe('running');
  w.chat.notice(chat, { level: 'info', code: 'claude_command_output', message: '压缩完成' });
  expect(w.db.getSession(chat)?.status).toBe('idle');
  // The same state is no reason to compact again.
  expect(await compactor.check()).toEqual([]);

  // Switched off in the settings: nothing.
  expect((await w.handle.app.inject({ method: 'PATCH', url: '/api/settings', payload: { auto_compact: false } })).json())
    .toEqual({ prompt_suggestions: true, auto_compact: false });
  large();
  expect(await compactor.check()).toEqual([]);
  await w.handle.app.inject({ method: 'PATCH', url: '/api/settings', payload: { auto_compact: true } });

  // After the compaction the next batch is registered, briefed and reported as usual.
  const sent = w.chat.to(chat).length;
  await w.post(`/api/sessions/${chat}/messages`, { text: '再做一个乙', flow: 'train' });
  w.chat.say(chat, plan([{ title: '乙', accept: ['乙能用'], lane: 'B' }]));
  await w.wait(() => w.chat.to(chat).length === sent + 2);
  expect(w.chat.to(chat).at(-1)).toContain('#2 乙');
  large();
  expect(await compactor.check()).toEqual([]);
  w.commit(w.lane('B'), 'b1.txt', '1\n', 2);
  w.chat.say(chat, report(done(2), 'B'));
  await w.wait(() => w.lane('B').status === 'boarded');
  expect(w.items().map((x) => [x.number, x.status])).toEqual([[1, 'ready'], [2, 'ready']]);
}, 30_000);
