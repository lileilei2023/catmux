import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { withFlowNote, type RollbackSessionResponse, type RunnerAdapter, type SessionEvent } from '@relay/shared';
import { createRelayApp, type RelayAppHandle } from '../app.js';
import { shellExec } from '../runners/tmux.js';
import { cutPoint, cutTranscript } from '../runners/transcript-cut.js';
import { replied, row, said, transcriptFile, writeTranscript } from './helpers/transcript.js';

const id = '11111111-2222-4333-8444-555555555555';
const cwd = '/srv/我的 repo';
const T = Date.parse('2026-12-30T10:00:00Z');
let root = '';
let handle: RelayAppHandle | null = null;

beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-cut-')); });
afterEach(async () => {
  await handle?.close();
  handle = null;
  fs.rmSync(root, { recursive: true, force: true });
});

const tags = (name: string, args = '') =>
  `<command-name>${name}</command-name>\n            <command-message>${name.slice(1)}</command-message>\n            <command-args>${args}</command-args>`;
const SUMMARY = 'This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion of the conversation.\n\n1. The plan';

let nextId = 0;
const event = (kind: string, text: string, at: number, extra: Record<string, unknown> = {}): SessionEvent => ({
  id: (nextId += 1), session_id: 's', kind, parent_tool_use_id: null, payload: { text, ...extra }, created_at: at,
} as SessionEvent);
const cut = (events: SessionEvent[], target: SessionEvent | null) =>
  cutTranscript(shellExec(null), { cwd, claudeSessionId: id, projectsRoot: root }, { events, at: target && cutPoint(events, target) });
const files = () => fs.readdirSync(path.dirname(transcriptFile(root, cwd, id))).sort();
const result = (at: number, tool = 'toolu_1') => row('user', id, {
  message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: tool, content: '继续' }] }, timestamp: new Date(at).toISOString(),
});

describe('cutTranscript', () => {
  it('finds the right one among equal messages and rows that only look like messages', async () => {
    const paste = `日志：\n${'x\n'.repeat(50)}结束`;
    const kept = [
      row('mode', id, { mode: 'default' }),
      said(id, `<pasted_content id="9">\n${withFlowNote(paste, 'auto')}\n</pasted_content id="9">`, T),
      replied(id, '好', 'm1', T + 1000),
      said(id, '继续', T + 10_000),
      result(T + 11_000),
      said(id, '继续', T + 11_500, { isMeta: true }),
      said(id, '<task-notification>继续</task-notification>', T + 12_000, { origin: { kind: 'task-notification' } }),
      said(id, '继续', T + 12_500, { isCompactSummary: true }),
      replied(id, `看 /home/me/.claude/projects/x/${id}/tool-results/1.txt`, 'm2', T + 13_000),
    ];
    const dropped = [
      said(id, '继续', T + 60_000), replied(id, '第二次', 'm3', T + 61_000),
      said(id, '继续', T + 120_000), replied(id, '第三次', 'm4', T + 121_000),
    ];
    const file = writeTranscript(root, cwd, id, [...kept, row('queue-operation', id, { operation: 'enqueue', content: '继续' }), ...dropped]);
    const before = fs.readFileSync(file);
    const events = [
      event('user', paste, T - 500), event('assistant', '好', T + 1000, { messageId: 'm1' }),
      event('user', '继续', T + 9500), event('user', '继续', T + 30_000), // the second never reached Claude
      event('user', '继续', T + 59_500), event('user', '[Request interrupted by user]', T + 60_500), event('user', '继续', T + 119_000),
    ];
    const res = await cut(events, events[4]);
    expect(fs.readFileSync(file).equals(before)).toBe(true);
    const copy = fs.readFileSync(transcriptFile(root, cwd, res.claudeSessionId!), 'utf8');
    // Only the id fields change; a path inside the text still leads to the old files.
    expect(copy).toBe(kept.join('').replaceAll(`"sessionId":"${id}"`, `"sessionId":"${res.claudeSessionId}"`));
    expect(copy).toContain(`${id}/tool-results`);
    expect(res.offset).toBe(Buffer.byteLength(copy));

    await expect(cut(events, events[3])).rejects.toThrow('找不到这条消息');
    expect(files()).toHaveLength(2);
  });

  it('cuts at a message Claude picked up in the middle of a turn', async () => {
    const kept = [said(id, 'build', T), row('assistant', id, { message: { id: 'm1', role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1' }] } }), result(T + 2000)];
    writeTranscript(root, cwd, id, [...kept,
      row('attachment', id, { attachment: { type: 'queued_command', prompt: 'also this', commandMode: 'prompt' }, timestamp: new Date(T + 2100).toISOString() }),
      replied(id, 'ok', 'm2', T + 3000)]);
    const events = [event('user', 'build', T), event('user', 'also this', T + 1000)];
    const res = await cut(events, events[1]);
    expect(fs.readFileSync(transcriptFile(root, cwd, res.claudeSessionId!), 'utf8')).toBe(kept.join('').replaceAll(id, res.claudeSessionId!));
  });

  it('keeps a chosen reply without the tool calls that followed it', async () => {
    const at = new Date(T).toISOString();
    const text = row('assistant', id, { message: { id: 'm1', role: 'assistant', content: [{ type: 'text', text: 'plan' }] }, timestamp: at });
    writeTranscript(root, cwd, id, [said(id, 'go', T), text,
      row('assistant', id, { message: { id: 'm1', role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1' }] }, timestamp: at }), result(T)]);
    const events = [event('user', 'go', T), event('assistant', 'plan', T, { messageId: 'm1' }), event('tool_use', '', T)];
    const res = await cut(events, events[1]);
    expect(fs.readFileSync(transcriptFile(root, cwd, res.claudeSessionId!), 'utf8')).toBe((said(id, 'go', T) + text).replaceAll(id, res.claudeSessionId!));
  });

  it('copies a conversation still being written up to its last whole row', async () => {
    const whole = [said(id, 'go', T), replied(id, 'ok', 'm1', T)];
    writeTranscript(root, cwd, id, [...whole, '{"type":"assist']);
    const res = await cut([event('user', 'go', T)], null);
    expect(fs.readFileSync(transcriptFile(root, cwd, res.claudeSessionId!), 'utf8')).toBe(whole.join('').replaceAll(id, res.claudeSessionId!));
  });

  it('takes a /compact back together with the summary Claude wrote in front of it', async () => {
    const boundary = (at: number) => row('system', id, { subtype: 'compact_boundary', content: 'Conversation compacted', timestamp: new Date(at).toISOString() });
    const summary = (at: number) => said(id, SUMMARY, at, { isCompactSummary: true });
    const command = (at: number) => said(id, tags('/compact', 'keep the plan'), at);
    const done = (at: number) => said(id, '<local-command-stdout>\u001b[2mCompacted\u001b[22m</local-command-stdout>', at);
    const start = [said(id, 'go', T), replied(id, 'ok', 'm1', T + 1000)];
    const compacted = [boundary(T + 60_000), summary(T + 59_000), said(id, '<local-command-caveat>x</local-command-caveat>', T + 9000, { isMeta: true }),
      command(T + 9000), done(T + 60_000)];
    const later = [said(id, 'next', T + 70_000), replied(id, 'done', 'm2', T + 71_000)];
    // This one was refused: the boundary before it belongs to the first.
    const refused = [command(T + 80_000), said(id, '<local-command-stderr>Not enough messages</local-command-stderr>', T + 80_000)];
    writeTranscript(root, cwd, id, [...start, ...compacted, ...later, ...refused]);
    const events = [event('user', 'go', T), event('assistant', 'ok', T + 1000, { messageId: 'm1' }), event('user', '/compact keep the plan', T + 8900),
      event('system', '', T + 59_000), event('system', '', T + 60_000), event('user', 'next', T + 70_000),
      event('assistant', 'done', T + 71_000, { messageId: 'm2' }), event('user', '/compact keep the plan', T + 80_000)];
    const kept = async (target: SessionEvent) => {
      const { claudeSessionId } = await cut(events, target);
      return fs.readFileSync(transcriptFile(root, cwd, claudeSessionId!), 'utf8').replaceAll(claudeSessionId!, id);
    };
    expect(await kept(events[2])).toBe(start.join(''));
    // The notices are no messages: the next one is the nearest place to cut.
    expect(cutPoint(events, events[3])).toBe(events[5]);
    expect(await kept(events[5])).toBe([...start, ...compacted].join(''));
    expect(await kept(events[6])).toBe([...start, ...compacted, ...later].join(''));
    expect(await kept(events[7])).toBe([...start, ...compacted, ...later].join(''));
  });

  it('starts empty before the first message, and refuses without a transcript', async () => {
    writeTranscript(root, cwd, id, [row('mode', id, {}), said(id, 'go', T)]);
    const events = [event('user', 'go', T)];
    expect(await cut(events, events[0])).toEqual({ claudeSessionId: null, offset: 0 });
    fs.rmSync(transcriptFile(root, cwd, id));
    await expect(cut(events, events[0])).rejects.toThrow('找不到这段对话的 Claude 记录');
    expect(files()).toEqual([]);
  });
});

it('puts the changes of a lane worktree into a stash before reverting it, and says where', async () => {
  const main = path.join(root, 'main');
  const lane = path.join(root, 'lane');
  const git = (dir: string, ...args: string[]) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' });
  fs.mkdirSync(main);
  git(main, 'init', '-q');
  fs.writeFileSync(path.join(main, 'a.txt'), 'one\n');
  git(main, 'add', '.');
  git(main, 'commit', '-qm', 'one');
  git(main, 'worktree', 'add', '-q', '-b', 'lane', lane);
  fs.writeFileSync(path.join(main, 'a.txt'), 'mine\n');
  fs.writeFileSync(path.join(lane, 'a.txt'), 'lane\n');
  fs.writeFileSync(path.join(lane, 'new.txt'), 'new\n');

  handle = await createRelayApp({ dbPath: ':memory:', seedDefaultProject: false, startCron: false, claudeProjectsRoot: root });
  const project = handle.db.createProject({ name: 'p', cwd: main });
  const task = handle.db.createTask({ project_id: project.id, title: 't', description: 't' });
  handle.db.updateTask(task.id, { worktree_path: lane });
  const session = handle.db.createSession({ project_id: project.id, runner_mode: 'native', title: 'c', cwd: main, task_id: task.id });
  handle.db.updateSession(session.id, { claude_session_id: id });
  handle.db.appendEvent({ session_id: session.id, kind: 'user', payload: { text: 'one' }, created_at: T });
  handle.db.appendEvent({ session_id: session.id, kind: 'user', payload: { text: 'two' }, created_at: T + 5000 });
  writeTranscript(root, main, id, [said(id, 'one', T), replied(id, 'ok', 'm1', T), said(id, 'two', T + 5000)]);

  const rollback = async (payload: object) => {
    const res = await handle!.app.inject({ method: 'POST', url: `/api/sessions/${session.id}/rollback`, payload });
    expect(res.statusCode, res.body).toBe(200);
    return res.json() as RollbackSessionResponse;
  };
  const res = await rollback({ steps: 1, revert_git: true });
  expect(res).toMatchObject({ revertedGit: true, removedEventsCount: 1, restoredPrompt: 'two' });
  expect(res.stash).toMatch(/^[0-9a-f]{40}$/);
  expect(String(res.events.at(-1)!.payload.message)).toContain(`git stash apply ${res.stash!.slice(0, 10)}`);
  expect(git(lane, 'status', '--porcelain')).toBe('');
  expect(fs.readFileSync(path.join(main, 'a.txt'), 'utf8')).toBe('mine\n');
  git(lane, 'stash', 'apply', '-q', res.stash!);
  expect(fs.readFileSync(path.join(lane, 'a.txt'), 'utf8')).toBe('lane\n');
  expect(fs.readFileSync(path.join(lane, 'new.txt'), 'utf8')).toBe('new\n');
});

it('cleans up a stored chat on read, takes back and forks at the right place, and leaves the data alone', async () => {
  const native: RunnerAdapter = {
    mode: 'native', supportsUnattended: false, sendMessage: async () => {}, abort: async () => {}, dispose: async () => {},
    start: async (input) => ({ claudeSessionId: input.claudeSessionId ?? 'new' }),
  };
  handle = await createRelayApp({ dbPath: ':memory:', seedDefaultProject: false, startCron: false, claudeProjectsRoot: root, runners: { native } });
  const { db } = handle;
  const project = db.createProject({ name: 'p', cwd: root });
  const session = db.createSession({ project_id: project.id, runner_mode: 'native', title: 'c', cwd: root });
  db.updateSession(session.id, { claude_session_id: id, last_active_at: T });
  // As older builds stored it.
  const old = (kind: string, payload: Record<string, unknown>, at: number) => Number(db.db.prepare(
    'INSERT INTO events (session_id, kind, payload_json, created_at) VALUES (?, ?, ?, ?)').run(session.id, kind, JSON.stringify(payload), at).lastInsertRowid);
  const stdout = '<local-command-stdout>\u001b[2mCompacted\u001b[22m\nPostCompact [/bin/sh hook.sh] completed successfully: {}</local-command-stdout>';
  old('user', { text: 'go' }, T);
  old('assistant', { text: 'ok', messageId: 'm1' }, T + 1000);
  const compact = old('user', { text: '/compact' }, T + 8900);
  old('user', { text: SUMMARY }, T + 59_000);
  const repeated = old('user', { text: tags('/compact') }, T + 9000);
  old('user', { text: stdout }, T + 60_000);
  const next = old('user', { text: 'next' }, T + 70_000);
  old('assistant', { text: 'done', messageId: 'm2' }, T + 71_000);
  const model = old('user', { text: tags('/model', 'opus') }, T + 80_000); // typed in the terminal
  old('user', { text: '<local-command-stdout>Set model</local-command-stdout>' }, T + 80_000);
  const stored = () => JSON.stringify(db.db.prepare('SELECT * FROM events WHERE session_id = ? ORDER BY id').all(session.id));
  const before = stored();

  const shown = (sid: string, afterId?: number) => db.listEvents(sid, { afterId }).map((e) => `${e.kind}:${String(e.payload.text ?? e.payload.message)}`);
  const all = ['user:go', 'assistant:ok', 'user:/compact', 'system:上下文已压缩', 'system:压缩完成', 'user:next', 'assistant:done', 'user:/model opus', 'system:Set model'];
  expect(shown(session.id)).toEqual(all);
  expect(String(db.listEvents(session.id)[3].payload.detail)).toContain('1. The plan');
  // A partial read knows what came before it.
  expect(shown(session.id, repeated - 1)).toEqual(all.slice(4));
  expect(shown(session.id, model)).toEqual(all.slice(8));
  expect(stored()).toBe(before);

  const at = (ms: number) => new Date(ms).toISOString();
  const start = [said(id, 'go', T), replied(id, 'ok', 'm1', T + 1000)];
  const compacted = [row('system', id, { subtype: 'compact_boundary', timestamp: at(T + 60_000) }), said(id, SUMMARY, T + 59_000, { isCompactSummary: true }),
    said(id, tags('/compact'), T + 9000), said(id, stdout, T + 60_000)];
  writeTranscript(root, root, id, [...start, ...compacted, said(id, 'next', T + 70_000), replied(id, 'done', 'm2', T + 71_000),
    said(id, tags('/model', 'opus'), T + 80_000), said(id, '<local-command-stdout>Set model</local-command-stdout>', T + 80_000)]);
  const copyOf = (sid: string) => {
    const claude = db.getSession(sid)!.claude_session_id!;
    return fs.readFileSync(transcriptFile(root, root, claude), 'utf8').replaceAll(claude, id);
  };
  const post = async (action: string, payload: object) => {
    const res = await handle!.app.inject({ method: 'POST', url: `/api/sessions/${session.id}/${action}`, payload });
    expect(res.statusCode, res.body).toBeLessThan(300);
    return res.json();
  };
  const child = (await post('fork', { from_event_id: next, confirmColdFork: true })).session.id as string;
  expect(copyOf(child)).toBe([...start, ...compacted].join(''));
  expect(shown(child).slice(0, 5)).toEqual(all.slice(0, 5));

  expect(await post('rollback', { steps: 1 })).toMatchObject({ restoredPrompt: '/model opus' });
  expect(shown(session.id).slice(0, 7)).toEqual(all.slice(0, 7));
  expect(await post('rollback', { to_event_id: compact })).toMatchObject({ restoredPrompt: '/compact' });
  expect(copyOf(session.id)).toBe(start.join(''));
  expect(shown(session.id).slice(0, 2)).toEqual(all.slice(0, 2));
});
