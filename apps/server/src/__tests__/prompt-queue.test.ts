import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { RunnerCallbacks } from '@relay/shared';
import { PromptQueue } from '../runners/prompt-queue.js';
import type { PtyProcess } from '../runners/native/pty-process.js';
import { CliLink, memoryOutbox } from '../runners/tmux.js';

const INPUT_LINE = '────────\r\n❯\u00a0Try "fix lint errors"';

function setup(first?: string) {
  const writes: string[] = [];
  const events: Array<Record<string, unknown>> = [];
  const pty = { exited: false, write: (data: string) => { writes.push(data); } } as unknown as PtyProcess;
  const cb = { onEvent: (e: { payload: Record<string, unknown> }) => events.push(e.payload) } as unknown as RunnerCallbacks;
  return { writes, events, queue: new PromptQueue(pty, 'claude', cb, { first }) };
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

it('holds the first message through a trust menu and says why it is waiting', () => {
  const t = setup('line one\nline two');
  t.queue.feed('────\r\n Trust this folder?\r\n ❯ No, exit\r\n   Yes, I trust this folder');
  vi.advanceTimersByTime(21_000);
  expect(t.writes).toEqual([]);
  expect(t.events.map((e) => e.code)).toEqual(['cli_waiting_for_confirmation']);

  t.queue.feed(INPUT_LINE.slice(0, 10));
  t.queue.feed(INPUT_LINE.slice(10));
  expect(t.writes).toEqual(['\x1b[200~line one\nline two\x1b[201~']);
  vi.advanceTimersByTime(150);
  expect(t.writes.at(-1)).toBe('\r');
});

it('submits queued messages one at a time and drops them on abort', () => {
  const t = setup();
  t.queue.feed(INPUT_LINE);
  t.queue.send('a');
  t.queue.send('b');
  expect(t.writes).toEqual(['a']);
  vi.advanceTimersByTime(150);
  expect(t.writes).toEqual(['a', '\r', 'b']);
  t.queue.send('c');
  t.queue.clear();
  vi.advanceTimersByTime(1000);
  expect(t.writes).toEqual(['a', '\r', 'b']);
  expect(t.events).toEqual([]);
});

it('stays closed when tmux says it is attached only after Saidone let go', async () => {
  vi.useRealTimers();
  let data = (_chunk: string) => {};
  const pty = { exited: false, onData: (f: typeof data) => { data = f; }, onExit: () => {}, resize: () => {}, kill: async () => {} } as unknown as PtyProcess;
  let closed = false;
  const reads: boolean[] = [];
  const box = memoryOutbox();
  const connected = vi.fn();
  const exec = vi.fn(async () => ({ exitCode: 0, stdout: '', stderr: '' }));
  const link = new CliLink({
    sessionId: 's', agentCli: 'claude', tmux: { socket: 'none', stateDir: '/nowhere' }, exec, open: () => pty,
    // The database behind it is closed by then.
    callbacks: { outbox: { ...box, list: () => { reads.push(closed); return box.list(); } } } as unknown as RunnerCallbacks,
    interruptDirect: () => {}, onConnected: connected, onEnd: () => {},
  });
  link.start({ cwd: '/', command: 'x' }, 'hi');
  await link.detach();
  closed = true;
  data('\x1b]7717;tmux\x07');
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(reads).not.toContain(true);
  expect(exec).not.toHaveBeenCalled();
  expect(connected).not.toHaveBeenCalled();
});
