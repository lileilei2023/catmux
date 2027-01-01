import type { RunnerAdapter, RunnerCallbacks, SseEnvelope, StartSessionInput } from '@relay/shared';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createRelayApp, type RelayAppHandle } from '../app.js';
import { TerminalScreen } from '../routes/terminal-screen.js';
import { claudeSettingsArg } from '../runners/claude-settings.js';

const RULE = '─'.repeat(60);
const grey = (text: string) => `\x1b[2m${text}\x1b[0m`;
/** Claude Code's screen as version 2.1.354 draws it. */
const screen = (line: string, footer = '⏵⏵ accept edits on (shift+tab to cycle)') =>
  `\x1b[2J\x1b[H⏺ 说完了。\r\n\r\n\x1b[38;5;244m${RULE}\r\n\x1b[39m❯\u00a0${line}\r\n\x1b[0m\x1b[38;5;244m${RULE}\x1b[0m\r\n\r\n  ${footer}`;

it.each([
  ['a suggestion', screen(grey('修好它，并补一个测试')), '修好它，并补一个测试', false],
  ['with the cursor on its first letter', screen(`\x1b[7mf\x1b[0m${grey('ix it')}`), 'fix it', false],
  ['what the user types', screen('fix it'), null, false],
  ['typed text with a grey hint behind it', screen(`/model ${grey('[name]')}`), null, false],
  ['an empty line', screen(''), null, false],
  ['a hint while a turn runs', screen(grey('Press up to edit queued messages'), 'accept edits on · esc to interrupt'), 'Press up to edit queued messages', true],
  ['a menu', `\x1b[2J\x1b[H${RULE}\r\n Do you want to proceed?\r\n ❯ 1. Yes\r\n   2. No`, null, false],
  ['the conversation above', `\x1b[2J\x1b[H❯ ${grey('fix it')}\r\nesc to interrupt\r\n`, null, false],
])('reads the input line: %s', async (_name, data, text, busy) => {
  const term = new TerminalScreen();
  try {
    term.write(data);
    expect(await term.inputHint()).toEqual({ text, busy });
  } finally { term.dispose(); }
});

class Cli implements RunnerAdapter {
  readonly mode = 'native' as const;
  readonly supportsUnattended = false;
  readonly cbs = new Map<string, RunnerCallbacks>();
  starts: Array<{ input: StartSessionInput; suggestions?: boolean }> = [];
  async start(input: StartSessionInput, cb: RunnerCallbacks) {
    this.cbs.set(input.sessionId, cb);
    this.starts.push({ input, suggestions: cb.promptSuggestions });
    cb.onStatus(input.prompt ? 'running' : 'idle');
    return { claudeSessionId: input.claudeSessionId ?? `cli-${this.cbs.size}` };
  }
  async sendMessage(id: string) { this.cbs.get(id)!.onStatus('running'); }
  async abort() {}
  async dispose() {}
}

let relay: RelayAppHandle;
let cli: Cli;
let sent: Array<Extract<SseEnvelope, { type: 'suggestion' }>['data']>;
beforeEach(async () => {
  cli = new Cli();
  relay = await createRelayApp({ dbPath: ':memory:', defaultProjectCwd: process.cwd(), runners: { native: cli }, startCron: false, autoRegisterApiSdk: false });
  sent = [];
  relay.sse.listen((e) => { if (e.type === 'suggestion') sent.push(e.data); });
});
afterEach(async () => { await relay.close(); });

const call = async (method: 'GET' | 'POST' | 'PATCH', url: string, payload?: object) => (await relay.app.inject({ method, url, payload })).json();
const chat = async (prompt = '看看', extra = {}) =>
  (await call('POST', '/api/sessions', { project_id: relay.db.listProjects()[0].id, prompt, ...extra })).session.id as string;
const list = async () => (await call('GET', '/api/suggestions')).suggestions as Record<string, string>;
const draw = (id: string, data: string) => cli.cbs.get(id)!.onTerminalData!(data);
function answer(id: string) {
  cli.cbs.get(id)!.onEvent({ kind: 'assistant', payload: { text: '好了', stopReason: 'end_turn' } });
  cli.cbs.get(id)!.onStatus('idle');
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 450));

it('offers the suggestion of each chat after its turn, until something is sent', async () => {
  const a = await chat();
  const b = await chat('另一个');
  // The transcript can be behind the screen.
  draw(a, screen(grey('修好它')));
  await settle();
  expect(await list()).toEqual({});
  answer(a);
  answer(b);
  draw(b, screen(''));
  await vi.waitFor(async () => expect(await list()).toEqual({ [a]: '修好它' }));
  expect(sent).toEqual([{ sessionId: a, text: '修好它' }]);

  await call('POST', `/api/sessions/${a}/messages`, { text: '不，先等等' });
  expect(sent.at(-1)).toEqual({ sessionId: a, text: null });
  await settle();
  expect(await list()).toEqual({});
});

it('does not take other grey text for a suggestion', async () => {
  const fresh = await chat('');
  draw(fresh, screen(grey('fix lint errors')));
  const id = await chat();
  // Seen while the turn was running, so it is one of Claude's own hints, known or not.
  draw(id, screen(grey('Some new hint'), 'esc to interrupt'));
  await settle();
  answer(id);
  for (const text of ['Some new hint', 'Try "how does <filepath> work?"', 'Press up to edit queued messages', 'Message @reviewer…', '修好它，再把测试也补…']) {
    draw(id, screen(grey(text)));
    await settle();
    expect(await list()).toEqual({});
  }
  expect(sent).toEqual([]);
}, 10_000);

it('can be switched off, for running chats from their next message on', async () => {
  const id = await chat();
  expect(await call('GET', '/api/settings')).toEqual({ prompt_suggestions: true, auto_compact: true });
  expect(cli.starts[0].suggestions).toBe(true);
  answer(id);
  draw(id, screen(grey('修好它')));
  await vi.waitFor(async () => expect(await list()).toEqual({ [id]: '修好它' }));

  expect((await relay.app.inject({ method: 'PATCH', url: '/api/settings', payload: { prompt_suggestions: 'no' } })).statusCode).toBe(400);
  expect(await call('PATCH', '/api/settings', { prompt_suggestions: false })).toEqual({ prompt_suggestions: false, auto_compact: true });
  expect(sent.at(-1)).toEqual({ sessionId: id, text: null });
  draw(id, screen(grey('修好它吧')));
  await settle();
  expect(await list()).toEqual({});
  await call('POST', `/api/sessions/${id}/messages`, { text: '继续' });
  expect(cli.starts.map((s) => s.suggestions)).toEqual([true, false]);
  expect(cli.starts[1].input.claudeSessionId).toBe(cli.starts[0].input.claudeSessionId ?? 'cli-1');
});

it('tells Claude either way, whatever the user has set', () => {
  const env = (on: boolean) => JSON.parse(claudeSettingsArg({ promptSuggestions: on })!).env;
  expect(env(true)).toEqual({ CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION: '1' });
  expect(env(false)).toEqual({ CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION: '0' });
});
