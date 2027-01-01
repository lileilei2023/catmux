import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { withFlowNote, type NormalizedEvent, type RunnerCallbacks, type SessionStatus } from '@relay/shared';
import { AgyTranscriptParser, agyIdFromPath, agyLocateScript, agyRecords } from '../runners/agy-transcript.js';
import { parseCodexLocate } from '../runners/codex-transcript.js';
import { createNativeCliObserverRunner, type NativeCliObserverRunner } from '../runners/native/index.js';
import { shellExec, type TmuxOptions } from '../runners/tmux.js';
import { parseMenu } from '../runners/terminal-menu.js';

const FAKE_AGY = path.join(path.dirname(fileURLToPath(import.meta.url)), 'helpers', 'fake-agy.mjs');
const temps: string[] = [];
const tempDir = (prefix: string) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  temps.push(dir);
  return dir;
};
afterAll(() => { for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true }); });

async function waitFor(check: () => boolean, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 25));
  }
}

const step = (o: Record<string, unknown>) => JSON.stringify({ status: 'DONE', created_at: '2026-05-24T12:14:37Z', source: 'MODEL', ...o });
const asked = (text: string) => `<USER_REQUEST>\n${text}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-05-24T17:57:18+05:30.\n</ADDITIONAL_METADATA>`;

describe('Antigravity record parser', () => {
  function run(lines: string[]) {
    const events: NormalizedEvent[] = [];
    const turns: string[] = [];
    const parser = new AgyTranscriptParser({ onEvent: (e) => events.push(e), onTurnStart: () => turns.push('start'), onTurnEnd: (end) => turns.push(end.kind) });
    for (const l of lines) parser.parseLine(l);
    return { events, turns, parser };
  }

  it('reads user, tools with their results, and the reply that ends the turn', () => {
    const lines = [
      step({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: asked('列出文件\n第二行') }),
      step({ step_index: 1, source: 'SYSTEM', type: 'CONVERSATION_HISTORY', content: 'x' }),
      step({ step_index: 2, type: 'PLANNER_RESPONSE', content: '先看看。', tool_calls: [
        { name: 'run_command', args: { CommandLine: '"ls"', toolSummary: '"List"' } }, { name: 'search_web', args: { query: '"cloud run"' } }] }),
      // Under way first; it comes again once it is done.
      step({ step_index: 3, type: 'RUN_COMMAND', status: 'RUNNING' }),
      step({ step_index: 3, type: 'RUN_COMMAND', content: 'a.txt' }),
      step({ step_index: 4, type: 'SEARCH_WEB', status: 'ERROR', content: 'no network' }),
      step({ step_index: 5, type: 'PLANNER_RESPONSE', created_at: '2026-05-24T12:14:46Z', content: '只有一个文件。' }),
      step({ step_index: 5, type: 'PLANNER_RESPONSE', created_at: '2026-05-24T12:14:46Z', content: '只有一个文件。' }),
      'not json',
    ];
    const { events, turns, parser } = run(lines);
    expect(events.map((e) => [e.kind, e.payload.text ?? e.payload.name ?? e.payload.content])).toEqual([
      ['user', '列出文件\n第二行'], ['assistant', '先看看。'], ['tool_use', 'Bash'], ['tool_use', 'search_web'],
      ['tool_result', 'a.txt'], ['tool_result', 'no network'], ['assistant', '只有一个文件。'],
    ]);
    expect(events[2].payload.input).toEqual({ command: 'ls', description: 'List' });
    expect(events[3].payload.input).toEqual({ query: 'cloud run' });
    expect(events[4].payload.toolUseId).toBe(events[2].payload.toolUseId);
    expect(events[5].payload).toMatchObject({ toolUseId: events[3].payload.toolUseId, isError: true });
    expect(turns).toEqual(['start', 'complete']);
    expect(parser.turnActive).toBe(false);
    // An answer never comes before what it answers, though the record only knows whole seconds.
    expect(events.map((e) => e.createdAt!)).toEqual([...events.map((e) => e.createdAt!)].sort((a, b) => a - b));
  });

  it('tells a stopped turn and a failed one from an answer', () => {
    expect(run([step({ step_index: 1, type: 'PLANNER_RESPONSE', status: 'CANCELED', content: '做到一' })]).turns).toEqual(['aborted']);
    expect(run([step({ step_index: 1, type: 'PLANNER_RESPONSE', status: 'ERROR' })]).turns).toEqual(['error']);
    expect(run([step({ step_index: 1, type: 'PLANNER_RESPONSE', thinking: '想' })]).turns).toEqual([]);
    expect(run([step({ step_index: 1, type: 'ERROR_MESSAGE', source: 'SYSTEM', content: 'quota' })]).events[0].payload).toMatchObject({ code: 'agy_error', message: expect.stringContaining('quota') });
  });

  it('does not use failed or interrupted planner content as a reply or a tool launch', () => {
    const { events, turns, parser } = run([
      step({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: asked('改颜色') }),
      step({ step_index: 1, type: 'PLANNER_RESPONSE', status: 'CORTEX_STEP_STATUS_ERROR', content: 'unfinished reply',
        error: 'network failure', tool_calls: [{ name: 'run_command' }] }),
      step({ step_index: 2, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: asked('再试') }),
      step({ step_index: 3, type: 'PLANNER_RESPONSE', status: 'INTERRUPTED', content: 'partial reply' }),
    ]);
    expect(events.map(e => e.kind)).toEqual(['user', 'user']);
    expect(turns).toEqual(['start', 'error', 'start', 'aborted']);
    expect(parser.turnActive).toBe(false);
  });

  it('does not infer an approval or a completed turn from a waiting record or an unclassified error notice', () => {
    const { events, turns, parser } = run([
      step({ step_index: 0, type: 'USER_INPUT', content: asked('改颜色') }),
      step({ step_index: 1, type: 'PLANNER_RESPONSE', status: 'WAITING' }),
      step({ step_index: 2, type: 'ERROR_MESSAGE', source: 'SYSTEM', content: 'retrying' }),
      step({ step_index: 3, type: 'PLANNER_RESPONSE', status: 'UNKNOWN', content: 'still working' }),
    ]);
    expect(events.map(e => e.kind)).toEqual(['user', 'system', 'assistant']);
    expect(events[2].payload).not.toHaveProperty('stopReason');
    expect(turns).toEqual(['start']);
    expect(parser.turnActive).toBe(true);
    // A recognizable terminal menu is a separate signal; a printed list isn't it.
    const options = ['Allow command?', '› 1. Allow once', '  2. Deny'];
    expect(parseMenu(options)).toBeNull();
    expect(parseMenu([...options, 'Enter to select'])?.options.map(o => o.label)).toEqual(['Allow once', 'Deny']);
  });
});

describe('finding the record', () => {
  it('goes by the message Saidone sent, prefers the full record, and takes none in doubt', async () => {
    const home = tempDir('relay-agy-home-');
    const make = (id: string, text: string, full = true) => {
      const logs = path.join(home, 'brain', id, '.system_generated', 'logs');
      fs.mkdirSync(logs, { recursive: true });
      const line = `${JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: new Date().toISOString(), content: asked(text) })}\n`;
      fs.writeFileSync(path.join(logs, 'transcript.jsonl'), line);
      if (full) fs.writeFileSync(path.join(logs, 'transcript_full.jsonl'), line);
    };
    // Long enough to be cut, in the middle of a character too.
    const long = withFlowNote(`改颜色${'，再改一处'.repeat(600)}`, 'train', 'agy');
    make('aaaa-1', long);
    make('bbbb-2', '别的对话');
    make('cccc-3', '同一句');
    make('dddd-4', '同一句', false);
    const kind = agyRecords(home);
    const look = async (o: { id?: string }) => parseCodexLocate((await shellExec(null)(kind.locate({ root: null, candidates: true, ...o }))).stdout);
    const found = await look({ id: 'dddd-4' });
    expect(found.byId).toMatch(/dddd-4\/.*\/transcript\.jsonl$/);
    expect(found.candidates).toHaveLength(4);
    const since = found.now! - 10;
    const pick = (sent: string[], taken = (_: string) => false, from = since) => {
      const file = kind.pick(found.candidates, '/anywhere', from, taken, sent);
      return file && agyIdFromPath(file);
    };
    expect(pick([long])).toBe('aaaa-1');
    expect(kind.pick(found.candidates, '/x', since, () => false, [long])).toMatch(/transcript_full\.jsonl$/);
    expect(pick(['别的对话'])).toBe('bbbb-2');
    expect(pick(['同一句'])).toBeNull();
    expect(pick(['同一句'], (p) => p.includes('cccc-3'))).toBe('dddd-4');
    expect(pick([])).toBeNull();
    expect(pick(['别的对话'], () => false, found.now! + 60)).toBeNull();
    expect(() => agyLocateScript({ id: 'a; rm', candidates: false })).toThrow();
  });
});

describe('the native runner with Antigravity', () => {
  const runners: NativeCliObserverRunner[] = [];
  afterEach(async () => { for (const r of runners.splice(0)) await r.disposeAll().catch(() => {}); });

  function chat() {
    const statuses: SessionStatus[] = [];
    const events: NormalizedEvent[] = [];
    const ids: string[] = [];
    const cb: RunnerCallbacks = {
      onEvent: (e) => events.push(e), onUsage: () => {}, onNeedsYou: async () => ({ decision: 'dismiss' }),
      onStatus: (s) => statuses.push(s), onCliSessionId: (id) => ids.push(id),
    };
    const said = (kind: string) => events.filter((e) => e.kind === kind).map((e) => e.payload.text);
    return { cb, statuses, events, ids, said };
  }
  const runner = (home: string, tmux?: TmuxOptions, args?: string) => {
    const r = createNativeCliObserverRunner({
      agyBinary: FAKE_AGY, agyHome: home, initialPromptDelayMs: 400, jsonlPollIntervalMs: 50, tmux, env: { FAKE_AGY_HOME: home, ...(args ? { FAKE_AGY_ARGS: args } : {}) },
    });
    runners.push(r);
    return r;
  };

  it('without tmux: a message of several lines arrives whole, the reply is read and the chat goes idle', async () => {
    const home = tempDir('relay-agy-home-');
    const cwd = tempDir('relay-agy-work-');
    const args = path.join(home, 'args.txt');
    const r = runner(home, undefined, args);
    const a = chat();
    const text = withFlowNote('改颜色', 'train', 'agy');
    await r.start({ sessionId: 'ga', cwd, agentCli: 'agy', prompt: text }, a.cb);
    await waitFor(() => a.statuses.at(-1) === 'idle' && a.ids.length > 0);
    expect(a.said('user')).toEqual([text]);
    expect(a.said('assistant')).toEqual([`done: ${text}`]);
    expect(a.events.find((e) => e.kind === 'tool_result')?.payload.content).toBe('hi\n');
    await r.sendMessage('ga', '再来');
    await waitFor(() => a.said('assistant').length === 2 && a.statuses.at(-1) === 'idle');
    expect(a.said('assistant')[1]).toBe('done: 再来');
    await r.dispose('ga');

    // The next start goes on with the same conversation, from where it had read to.
    const b = chat();
    const offset = fs.statSync(path.join(home, 'brain', a.ids[0], '.system_generated', 'logs', 'transcript_full.jsonl')).size;
    b.cb.transcriptCursor = { offset, through: 0 };
    await r.start({ sessionId: 'ga', cwd, agentCli: 'agy', claudeSessionId: a.ids[0], prompt: '第三句' }, b.cb);
    await waitFor(() => b.said('assistant').length === 1 && b.statuses.at(-1) === 'idle');
    expect(b.said('user')).toEqual(['第三句']);
    expect(fs.readFileSync(args, 'utf8').trim().split('\n').at(-1)).toContain(a.ids[0]);
  }, 30_000);

  it('with tmux: the same, and a Saidone that comes back finds the record by what was said', async () => {
    try { execFileSync('tmux', ['-V'], { stdio: 'ignore' }); } catch { return; }
    const home = tempDir('relay-agy-home-');
    const cwd = tempDir('relay-agy-work-');
    const tmux: TmuxOptions = { socket: `relay-agy-test-${process.pid}`, stateDir: tempDir('relay-agy-state-') };
    try {
      const first = runner(home, tmux);
      const a = chat();
      const text = withFlowNote('改颜色', 'auto', 'agy');
      await first.start({ sessionId: 'gt', cwd, agentCli: 'agy', prompt: text, cols: 100, rows: 30 }, a.cb);
      await waitFor(() => a.ids.length > 0 && a.statuses.at(-1) === 'idle', 20_000);
      expect(a.said('assistant')).toEqual([`done: ${text}`]);
      await first.detach('gt');
      const second = runner(home, tmux);
      const b = chat();
      expect(await second.reattach({ sessionId: 'gt', cwd, agentCli: 'agy', earlierMessages: [text] }, b.cb)).toBe('alive');
      await waitFor(() => b.ids.length > 0 && b.statuses.at(-1) === 'idle', 20_000);
      expect(b.ids).toEqual(a.ids);
      expect(b.said('assistant')).toEqual([]);
      await second.dispose('gt');
    } finally {
      try { execFileSync('tmux', ['-L', tmux.socket, 'kill-server'], { stdio: 'ignore' }); } catch { /* gone already */ }
    }
  }, 60_000);

  it('shows recorded failure and interruption without treating them as final answers or a lost CLI', async () => {
    const home = tempDir('relay-agy-home-');
    const r = runner(home);
    const a = chat();
    await r.start({ sessionId: 'ga', cwd: home, agentCli: 'agy', prompt: 'hello' }, a.cb);
    await waitFor(() => a.ids.length > 0 && a.statuses.at(-1) === 'idle');
    const log = path.join(home, 'brain', a.ids[0], '.system_generated', 'logs', 'transcript_full.jsonl');
    const append = (index: number, status: string) => fs.appendFileSync(log, [
      step({ step_index: index, type: 'USER_INPUT', content: asked(`turn ${index}`) }),
      step({ step_index: index + 1, type: 'PLANNER_RESPONSE', status, content: `status ${status}`, tool_calls: [{ name: 'run_command' }] }),
      '',
    ].join('\n'));
    append(20, 'ERROR');
    await waitFor(() => a.events.some(e => e.payload.code === 'agy_turn_error'));
    expect(a.statuses.at(-1)).toBe('idle');
    append(30, 'INTERRUPTED');
    await waitFor(() => a.events.some(e => e.payload.code === 'agy_turn_aborted'));
    expect(a.statuses.at(-1)).toBe('idle');
    expect(a.said('assistant')).toEqual(['done: hello']);
    await r.sendMessage('ga', 'continue');
    await waitFor(() => a.said('assistant').includes('done: continue'));
  }, 30_000);
});
