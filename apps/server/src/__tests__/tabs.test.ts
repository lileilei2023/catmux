// Terminals in tabs: real shells in a tmux of their own, here and through an ssh
// that runs its command on this machine.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { ChatTab, Session, SseEnvelope, TabTerminal } from '@relay/shared';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRelayApp, type RelayAppHandle } from '../app.js';

const socket = `relay-tabs-${process.pid}`;
const savedEnv = { ...process.env };
let home = '';
let work = '';
let relay: RelayAppHandle;
let output: Record<string, string>;
let seen: SseEnvelope[];

const run = (cmd: string, ...args: string[]) => {
  try { return execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return ''; }
};
const sessions = () => run('tmux', '-L', socket, 'list-sessions', '-F', '#{session_name}').split('\n').filter(Boolean);
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

async function open(): Promise<void> {
  output = {};
  seen = [];
  relay = await createRelayApp({
    dbPath: path.join(work, 'relay.sqlite'), seedDefaultProject: false, startCron: false, autoRegisterApiSdk: false,
    env: { RELAY_TMUX_SOCKET: socket, RELAY_STATE_DIR: path.join(home, 'state') },
    remoteSshOpts: { sshBinary: path.join(home, 'ssh'), controlDir: path.join(home, 'cm') },
  });
  relay.sse.listen((e) => {
    seen.push(e);
    if (e.type === 'terminal') output[e.data.sessionId] = (output[e.data.sessionId] ?? '') + e.data.data;
  });
}
const call = async (method: 'GET' | 'POST' | 'DELETE' | 'PATCH', url: string, payload?: object, code = 200) => {
  const res = await relay.app.inject({ method, url, payload });
  expect(res.statusCode, res.body).toBe(code);
  return res.json();
};
function chat(remote: boolean): Session {
  const host = remote ? relay.db.createRemoteHost({ name: 'box', host: '127.0.0.1', username: 'me' }) : null;
  const project = relay.db.listProjects()[0] ?? relay.db.createProject({ name: 'p', cwd: work, remote_host_id: host?.id ?? null });
  return relay.db.createSession({ project_id: project.id, runner_mode: 'native', title: 'a', cwd: work, remote_host_id: project.remote_host_id });
}
const add = (s: Session): Promise<ChatTab> => call('POST', `/api/sessions/${s.id}/tabs`, { kind: 'terminal' }, 201);
const connect = (id: string, payload = {}): Promise<TabTerminal> => call('POST', `/api/tabs/${id}/connect`, { cols: 100, rows: 30, ...payload });
const list = async (s: Session): Promise<ChatTab[]> => (await call('GET', `/api/sessions/${s.id}/tabs`)).tabs;
/** What a command prints; the typed line itself does not match. */
async function type(id: string, command: string): Promise<string> {
  const mark = `m${Math.random().toString(36).slice(2, 8)}`;
  await call('POST', `/api/tabs/${id}/input`, { data: `echo "<${mark}"":$(${command}):>"\r` });
  const found = new RegExp(`<${mark}:([^]*?):>`);
  return vi.waitFor(() => { const m = found.exec((output[id] ?? '').replace(/\r?\n/g, '')); expect(m).toBeTruthy(); return m![1]; }, { timeout: 8000, interval: 40 });
}

beforeAll(() => {
  // Short, because a socket path has to fit into 104 bytes.
  home = fs.realpathSync(fs.mkdtempSync('/tmp/relay-b-'));
  fs.writeFileSync(path.join(home, '.profile'), `PATH='${process.env.PATH}'\nexport PATH\n`);
  fs.writeFileSync(path.join(home, 'ssh'), `#!/bin/sh\n[ -f '${home}/offline' ] && exit 255\nfor a do last=$a; done\nexec /bin/sh -c "$last"\n`, { mode: 0o755 });
  Object.assign(process.env, { HOME: home, SHELL: '/bin/sh', TMUX_TMPDIR: home });
  delete process.env.ENV;
});
beforeEach(async () => {
  work = path.join(home, `w${Math.random().toString(36).slice(2, 8)}`);
  fs.mkdirSync(work);
  await open();
});
afterEach(async () => {
  fs.rmSync(path.join(home, 'offline'), { force: true });
  await relay.close();
  for (const name of sessions()) run('tmux', '-L', socket, 'kill-session', '-t', `=${name}`);
});
afterAll(() => {
  run('tmux', '-L', socket, 'kill-server');
  for (const key of ['HOME', 'SHELL', 'TMUX_TMPDIR']) process.env[key] = savedEnv[key];
  fs.rmSync(home, { recursive: true, force: true });
});

describe.each([['local', false], ['ssh', true]])('%s terminal tab', (_name, remote) => {
  it('opens shells in the folder of the chat that do not know of each other', async () => {
    const s = chat(remote);
    const [a, b] = [await add(s), await add(s)];
    expect([a.title, b.title, a.state]).toEqual(['终端 1', '终端 2', 'idle']);
    expect((await connect(a.id)).tab).toMatchObject({ state: 'open', note: null });
    await connect(b.id);
    expect(await type(a.id, 'pwd')).toBe(work);
    expect(await type(a.id, 'stty size')).toBe('30 100');
    await call('POST', `/api/tabs/${a.id}/resize`, { cols: 90, rows: 20 });
    await vi.waitFor(async () => expect(await type(a.id, 'stty size')).toBe('20 90'), { timeout: 4000 });
    await call('POST', `/api/tabs/${a.id}/input`, { data: 'X=one\r' });
    expect(await type(a.id, 'echo $X')).toBe('one');
    expect(await type(b.id, 'echo "none$X"')).toBe('none');
    // The chat's own CLI is not involved.
    expect(relay.db.getSession(s.id)?.status).toBe('idle');
    expect((await call('GET', `/api/sessions/${s.id}/terminal`)).active).toBe(false);
  }, 30_000);

  it('goes on over a reload and a restart of Saidone', async () => {
    const s = chat(remote);
    const tab = await add(s);
    await connect(tab.id);
    const pid = await type(tab.id, 'echo $$');
    await type(tab.id, 'echo kept');
    expect((await connect(tab.id)).data).toContain('kept');   // a reload

    await relay.close();
    expect(alive(Number(pid))).toBe(true);
    await open();
    expect(await list(s)).toMatchObject([{ id: tab.id, title: '终端 1', state: 'idle' }]);
    await connect(tab.id);
    await vi.waitFor(async () => expect((await connect(tab.id)).data).toContain('kept'), { timeout: 4000 });
    expect(await type(tab.id, 'echo $$')).toBe(pid);
  }, 30_000);

  it('ends everything in the shell when the tab is closed, and leaves the others', async () => {
    const s = chat(remote);
    const [a, b] = [await add(s), await add(s)];
    await connect(a.id);
    await connect(b.id);
    const shell = Number(await type(a.id, 'echo $$'));
    const kept = Number(await type(b.id, 'echo $$'));
    await call('POST', `/api/tabs/${a.id}/input`, { data: `nohup sleep 300 >/dev/null 2>&1 & echo $! > '${work}/stubborn'\r` });
    await call('POST', `/api/tabs/${a.id}/input`, { data: `(trap '' HUP TERM; echo $PPID; sleep 301; sleep 302) & echo $! > '${work}/deaf'\r` });
    const pid = (name: string) => vi.waitFor(() => { const n = Number(fs.readFileSync(path.join(work, name), 'utf8')); expect(n).toBeGreaterThan(1); return n; }, { timeout: 4000 });
    const left = [await pid('stubborn'), await pid('deaf')];
    expect(left.every(alive)).toBe(true);

    await call('DELETE', `/api/tabs/${a.id}`);
    await vi.waitFor(() => expect([shell, ...left].filter(alive)).toEqual([]), { timeout: 4000 });
    expect(alive(kept)).toBe(true);
    expect(sessions()).toEqual([`relay-${b.id}`]);
    expect((await list(s)).map((t) => t.id)).toEqual([b.id]);
    expect(seen.filter((e) => e.type === 'tab_closed').map((e) => e.data)).toEqual([{ id: a.id, sessionId: s.id }]);
    await call('POST', `/api/tabs/${a.id}/input`, { data: 'x' }, 404);
  }, 30_000);

  it('says when the shell was left, and starts a new one only when asked', async () => {
    const s = chat(remote);
    const tab = await add(s);
    await connect(tab.id);
    await call('POST', `/api/tabs/${tab.id}/input`, { data: 'exit 3\r' });
    await vi.waitFor(async () => expect((await list(s))[0]).toMatchObject({ state: 'ended', note: null }), { timeout: 8000 });
    await call('POST', `/api/tabs/${tab.id}/input`, { data: 'x' }, 409);
    expect((await connect(tab.id)).tab.state).toBe('ended');
    expect((await connect(tab.id, { anew: true })).tab.state).toBe('open');
    expect(await type(tab.id, 'pwd')).toBe(work);
  }, 30_000);

  it.each(['deleted', 'archived'])('closes the tabs of a chat that is %s', async (how) => {
    const s = chat(remote);
    const tab = await add(s);
    await connect(tab.id);
    const shell = Number(await type(tab.id, 'echo $$'));
    if (how === 'deleted') await call('DELETE', `/api/sessions/${s.id}`);
    else await call('PATCH', `/api/sessions/${s.id}`, { archived: true });
    await vi.waitFor(() => expect(alive(shell)).toBe(false), { timeout: 6000 });
    expect(sessions()).toEqual([]);
    await vi.waitFor(() => expect(relay.db.db.prepare('SELECT * FROM chat_tabs').all()).toEqual([]), { timeout: 4000 });
    if (how === 'archived') await call('POST', `/api/sessions/${s.id}/tabs`, { kind: 'terminal' }, 409);
  }, 30_000);
});

it('ends a shell on a machine that was out of reach once Saidone gets there again', async () => {
  const s = chat(true);
  const tab = await add(s);
  await connect(tab.id);
  const shell = Number(await type(tab.id, 'echo $$'));
  fs.writeFileSync(path.join(home, 'offline'), '');
  await call('DELETE', `/api/tabs/${tab.id}`);
  expect(await list(s)).toEqual([]);
  expect(alive(shell)).toBe(true);
  await relay.close();
  fs.rmSync(path.join(home, 'offline'));
  await open();
  await vi.waitFor(() => expect(alive(shell)).toBe(false), { timeout: 6000 });
}, 30_000);

it('says why a terminal does not open', async () => {
  const s = chat(true);
  const tab = await add(s);
  fs.writeFileSync(path.join(home, 'offline'), '');
  expect((await connect(tab.id)).tab).toMatchObject({ state: 'ended', note: '连不上执行机' });
  fs.rmSync(path.join(home, 'offline'));
  fs.rmSync(work, { recursive: true });
  const { tab: missing } = await connect(tab.id, { anew: true });
  expect(missing.state).toBe('ended');
  expect(missing.note).toMatch(/No such file|not found|can't cd/i);
  await call('POST', `/api/sessions/${s.id}/tabs`, { kind: 'other' }, 400);
}, 30_000);

it('opens a file of the workspace once, and nothing outside it', async () => {
  const s = chat(false);
  const show = (file: unknown, code = 201): Promise<ChatTab> => call('POST', `/api/sessions/${s.id}/tabs`, { kind: 'file', path: file }, code);
  const first = await show('docs/a.md');
  expect(first).toMatchObject({ kind: 'file', title: 'a.md', path: 'docs/a.md', url: null, state: 'open', note: null });
  expect((await show('docs/b.md')).id).not.toBe(first.id);
  // The same file, however it was written down.
  for (const same of ['docs/a.md', './docs/x/../a.md', `${work}/docs/a.md`]) expect((await show(same, 200)).id).toBe(first.id);
  expect((await list(s)).map((t) => t.path)).toEqual(['docs/a.md', 'docs/b.md']);
  for (const bad of ['../secret', 'docs/../../secret', '/etc/passwd', `${work}-other/a`, work, '.git/config', 'a\\b', '', '.', 'docs/', undefined, 7]) await show(bad, 403);
  expect(await list(s)).toHaveLength(2);

  await call('POST', `/api/tabs/${first.id}/connect`, {}, 404);
  await call('PATCH', `/api/tabs/${first.id}`, { title: 'x' }, 400);
  await call('PATCH', `/api/tabs/${first.id}`, { url: '3000' }, 400);
  await relay.close();
  await open();
  expect((await list(s))[0]).toEqual(first);
  await call('DELETE', `/api/tabs/${first.id}`);
  expect((await show('docs/a.md')).id).not.toBe(first.id);
});

it('counts files apart from terminals and web pages', async () => {
  const s = chat(false);
  for (let n = 0; n < 30; n += 1) await call('POST', `/api/sessions/${s.id}/tabs`, { kind: 'file', path: `f${n}` }, 201);
  await call('POST', `/api/sessions/${s.id}/tabs`, { kind: 'file', path: 'one-more' }, 409);
  await call('POST', `/api/sessions/${s.id}/tabs`, { kind: 'file', path: 'f3' }, 200);
  for (let n = 0; n < 12; n += 1) await call('POST', `/api/sessions/${s.id}/tabs`, { kind: 'browser' }, 201);
  await call('POST', `/api/sessions/${s.id}/tabs`, { kind: 'browser' }, 409);
});

it('keeps the name the user gave a tab until it is taken away', async () => {
  const s = chat(false);
  const shell = await add(s);
  const page: ChatTab = await call('POST', `/api/sessions/${s.id}/tabs`, { kind: 'browser' }, 201);
  const rename = (id: string, title: string): Promise<ChatTab> => call('PATCH', `/api/tabs/${id}`, { title });
  expect((await rename(shell.id, '  构建\n 日志 ')).title).toBe('构建 日志');
  expect(seen.at(-1)).toMatchObject({ type: 'tab', data: { id: shell.id, title: '构建 日志' } });
  await rename(page.id, '后台');
  // Another address changes the title below the name.
  expect(await call('PATCH', `/api/tabs/${page.id}`, { url: '5173/a' })).toMatchObject({ title: '后台', url: 'http://localhost:5173/a' });
  await relay.close();
  await open();
  expect((await list(s)).map((t) => t.title)).toEqual(['构建 日志', '后台']);
  expect((await rename(shell.id, ' ')).title).toBe('终端 1');
  expect((await rename(page.id, '')).title).toBe('localhost:5173');
  expect((await rename(page.id, 'x'.repeat(200))).title).toHaveLength(60);
  expect((await add(s)).title).toBe('终端 2');
});

it('goes on with the tabs of a database from before files and names', async () => {
  const s = chat(false);
  const { db } = relay.db;
  db.exec(`DROP TABLE chat_tabs;
    CREATE TABLE chat_tabs (
      id TEXT PRIMARY KEY, session_id TEXT NOT NULL, kind TEXT NOT NULL, title TEXT NOT NULL, url TEXT,
      remote_host_id TEXT, cwd TEXT NOT NULL, closing INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL)`);
  const old = db.prepare('INSERT INTO chat_tabs (id, session_id, kind, title, url, remote_host_id, cwd, created_at) VALUES (?, ?, ?, ?, ?, NULL, ?, ?)');
  old.run('tab_a', s.id, 'browser', 'localhost:3000', 'http://localhost:3000/', work, 1);
  await relay.close();
  await open();
  expect(await list(s)).toEqual([{ id: 'tab_a', session_id: s.id, kind: 'browser', title: 'localhost:3000', url: 'http://localhost:3000/', path: null, created_at: 1, state: 'open', note: null }]);
  await call('POST', `/api/sessions/${s.id}/tabs`, { kind: 'file', path: 'a.md' }, 201);
  expect((await call('PATCH', '/api/tabs/tab_a', { title: '前台' })).title).toBe('前台');
  // An earlier Saidone writes without the new columns, and opening it once more changes nothing.
  relay.db.db.prepare('INSERT INTO chat_tabs (id, session_id, kind, title, cwd, created_at) VALUES (?, ?, ?, ?, ?, ?)').run('tab_b', s.id, 'browser', '浏览器', work, 2);
  await relay.close();
  await open();
  expect((await list(s)).map((t) => [t.title, t.path])).toEqual([['前台', null], ['浏览器', null], ['a.md', 'a.md']]);
});
