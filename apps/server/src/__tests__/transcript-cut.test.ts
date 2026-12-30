import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { withFlowNote, type RollbackSessionResponse, type SessionEvent } from '@relay/shared';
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
