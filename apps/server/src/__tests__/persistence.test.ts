// Chats must outlive the connection and Relay itself. Real tmux, a stand-in for
// Claude, and an ssh that runs its command on this machine.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { withOutputNote, type CreateSessionResponse, type NeedsYouItem, type RollbackSessionResponse, type Session, type ToolStatus } from '@relay/shared';
import { createRelayApp, type RelayAppHandle } from '../app.js';
import { HookRoute, loadHookToken } from '../runners/hook-route.js';
import { createNativeCliObserverRunner } from '../runners/native/index.js';
import { attachScript, tmuxSessionName } from '../runners/tmux.js';
import { transcriptFile } from './helpers/transcript.js';


const here = path.dirname(fileURLToPath(import.meta.url));
const socket = `relay-test-${process.pid}`;
const savedEnv = { ...process.env };
let home = '';
let work = '';
let port = 0;
let app: RelayAppHandle | null = null;

const tmux = (...args: string[]) => {
  try {
    return execFileSync('tmux', ['-L', socket, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return '';
  }
};
const sessions = () => tmux('list-sessions', '-F', '#{session_name}').split('\n').filter(Boolean);
const clients = () => tmux('list-clients', '-F', '#{client_pid}').split('\n').filter(Boolean).map(Number);

interface Entry { id: string; got?: string; wireText?: string; relayOut?: string; toAgent?: string; stopped?: string; interrupted?: boolean; start?: string[]; tmux?: string | null; hook?: string; ms?: number; allowed?: boolean; chose?: number | null; keys?: string }
const journal = (): Entry[] => {
  try {
    return fs.readFileSync(path.join(home, 'fake.log'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as Entry);
  } catch {
    return [];
  }
};
const got = () => journal().flatMap((e) => (e.got === undefined ? [] : [e.got]));
const starts = () => journal().flatMap((e) => (e.start ? [e.start] : []));

async function until<T>(what: string, read: () => T | Promise<T>, ms = 12_000): Promise<NonNullable<T>> {
  const end = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (value) return value as NonNullable<T>;
    if (Date.now() > end) throw new Error(`Timed out: ${what}\n${JSON.stringify(journal().slice(-12), null, 1)}`);
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
}

async function open(): Promise<RelayAppHandle> {
  const dbPath = path.join(home, 'data', 'relay.sqlite');
  const hookToken = loadHookToken(dbPath, {});
  const stateDir = path.join(home, 'state');
  app = await createRelayApp({
    dbPath, port, hookToken, seedDefaultProject: false, startCron: false, claudeProjectsRoot: path.join(home, '.claude/projects'),
    env: { RELAY_TMUX_SOCKET: socket, RELAY_STATE_DIR: stateDir },
    remoteSshOpts: { sshBinary: path.join(home, 'ssh'), controlDir: path.join(home, 'cm') },
    runners: {
      native: createNativeCliObserverRunner({
        claudeProjectsRoot: path.join(home, '.claude/projects'), jsonlPollIntervalMs: 50,
        tmux: { socket, stateDir }, hooks: new HookRoute({ token: hookToken, port, stateDir }),
      }),
    },
  });
  await app.app.listen({ host: '127.0.0.1', port });
  return app;
}
async function close(): Promise<void> {
  await app?.close();
  app = null;
}

async function call<T>(method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: Record<string, unknown>, code = 200): Promise<T> {
  const res = await app!.app.inject({ method, url, payload });
  expect(res.statusCode, res.body).toBe(code);
  return res.json() as T;
}
const chat = (id: string): Session => app!.db.getSession(id)!;
const texts = (id: string, kind: string) => app!.db.listEvents(id, { limit: 1000 }).filter((e) => e.kind === kind).map((e) => String(e.payload.text));
const codes = (id: string) => app!.db.listEvents(id, { limit: 1000 }).filter((e) => e.kind === 'system').map((e) => e.payload.code);

async function newChat(prompt: string | undefined, remote = false): Promise<Session> {
  const host = remote && !app!.db.listProjects().length ? app!.db.createRemoteHost({ name: 'box', host: '127.0.0.1', username: 'me' }) : null;
  const project = app!.db.listProjects()[0] ?? app!.db.createProject({ name: 'p', cwd: work, remote_host_id: host?.id ?? null });
  return (await call<CreateSessionResponse>('POST', '/api/sessions', { project_id: project.id, prompt }, 201)).session!;
}

beforeAll(() => {
  // Short, because a socket path has to fit into 104 bytes.
  home = fs.realpathSync(fs.mkdtempSync('/tmp/relay-t-'));
  const bin = path.join(home, 'bin');
  fs.mkdirSync(bin);
  fs.copyFileSync(path.join(here, 'helpers/fake-claude.mjs'), path.join(home, 'fake-claude.mjs'));
  for (const name of ['claude', 'codex', 'agy']) {
    fs.writeFileSync(path.join(bin, name), `#!/bin/sh\nexec '${process.execPath}' '${home}/fake-claude.mjs' "$@"\n`, { mode: 0o755 });
  }
  // The login shell sets PATH anew; the stand-ins have to win there as well.
  fs.writeFileSync(path.join(home, '.profile'), `PATH='${bin}':$PATH\nexport PATH\n`);
  fs.writeFileSync(path.join(home, 'ssh'), `#!/bin/sh
[ -f '${home}/offline' ] && exit 255
for a do
  [ "$a" = forward ] && { echo ${'$'}{RELAY_TEST_PORT}; exit 0; }
  last=$a
done
case "$last" in *@relay_sent*) if [ -f '${home}/lose-reply' ]; then rm '${home}/lose-reply'; /bin/sh -c "$last"; exit 255; fi;; esac
exec /bin/sh -c "$last"
`, { mode: 0o755 });
  Object.assign(process.env, { HOME: home, SHELL: '/bin/sh', TMUX_TMPDIR: home, PATH: `${bin}:${process.env.PATH}` });
  delete process.env.ENV;
  delete process.env.CLAUDE_CONFIG_DIR;
  for (const name of ['claude', 'codex', 'agy']) {
    expect(execFileSync('/bin/sh', ['-lc', `command -v ${name}`], { encoding: 'utf8' }).trim()).toBe(path.join(bin, name));
  }
});

beforeEach(async () => {
  work = path.join(home, `work-${Math.random().toString(36).slice(2, 8)}`);
  fs.mkdirSync(work);
  fs.rmSync(path.join(home, 'fake.log'), { force: true });
  port = await new Promise<number>((resolve) => {
    const probe = net.createServer().listen(0, '127.0.0.1', () => {
      const at = (probe.address() as net.AddressInfo).port;
      probe.close(() => resolve(at));
    });
  });
  process.env.RELAY_TEST_PORT = String(port);
});

afterEach(async () => {
  fs.rmSync(path.join(home, 'offline'), { force: true });
  await close();
  for (const name of sessions()) tmux('kill-session', '-t', `=${name}`);
  fs.rmSync(path.join(home, 'data'), { recursive: true, force: true });
});

afterAll(() => {
  tmux('kill-server');
  for (const key of ['HOME', 'SHELL', 'TMUX_TMPDIR', 'PATH']) process.env[key] = savedEnv[key];
  fs.rmSync(home, { recursive: true, force: true });
});

describe.each([['local', false], ['ssh', true]])('%s chat in tmux', (_name, remote) => {
  it('goes on when the connection is killed, and sends every message exactly once', async () => {
    await open();
    const long = `第一行 $HOME \`x\` "q" 'q'\n${Array.from({ length: 80 }, (_, i) => `line ${i} \\n`).join('\n')}`;
    const s = await newChat(long, remote);
    await until('first answer', () => chat(s.id).status === 'idle' && texts(s.id, 'assistant').length === 1);
    expect(got()).toEqual([long]);
    expect(journal().find(e => e.got === long)?.wireText).toBe(withOutputNote(long));
    const started = journal().find(e => e.start)!;
    expect(started.relayOut).toMatch(new RegExp(`/out/${s.id}$`));
    // As an added directory Claude would ask about it in every new chat; only its files are let through.
    expect(started.start).not.toContain('--add-dir');
    expect(JSON.parse(started.start![started.start!.indexOf('--settings') + 1]).permissions.allow).toEqual([`Read(/${started.relayOut}/**)`, `Edit(/${started.relayOut}/**)`]);
    expect(journal().find((e) => e.start)?.tmux).toBeNull();

    await call('POST', `/api/sessions/${s.id}/messages`, { text: 'slow 1500 a' });
    await until('turn running', () => got().length === 2);
    for (const pid of clients()) process.kill(pid, 'SIGKILL');
    await call('POST', `/api/sessions/${s.id}/messages`, { text: 'b' });
    await until('both answers', () => texts(s.id, 'assistant').length === 3);
    await until('idle', () => chat(s.id).status === 'idle');

    expect(got()).toEqual([long, 'slow 1500 a', 'b']);
    expect(texts(s.id, 'user')).toEqual([long, 'slow 1500 a', 'b']);
    expect(texts(s.id, 'assistant')).toEqual([long, 'slow 1500 a', 'b'].map((t) => `answer to ${t}`));
    expect(starts()).toHaveLength(1);
    expect(app!.db.outbox(s.id).list()).toEqual([]);
  }, 40_000);

  it('keeps running while Saidone restarts, and reads on without gaps or repeats', async () => {
    await open();
    const s = await newChat('hello', remote);
    await until('first answer', () => chat(s.id).status === 'idle' && texts(s.id, 'assistant').length === 1);
    await call('POST', `/api/sessions/${s.id}/messages`, { text: 'slow 2500 work' });
    await until('turn running', () => got().length === 2 && texts(s.id, 'user').length === 2);
    await close();
    expect(sessions()).toEqual([tmuxSessionName(s.id)]);

    await open();
    expect(chat(s.id).status).toBe('running');
    await until('answer', () => texts(s.id, 'assistant').length === 2);
    await until('idle', () => chat(s.id).status === 'idle');
    expect(texts(s.id, 'user')).toEqual(['hello', 'slow 2500 work']);
    expect(got()).toEqual(['hello', 'slow 2500 work']);
    expect(starts()).toHaveLength(1);
    expect(codes(s.id)).not.toContain('DAEMON_RESTART_INTERRUPTED');

    await call('POST', `/api/sessions/${s.id}/messages`, { text: 'after' });
    await until('third answer', () => texts(s.id, 'assistant').length === 3);
    expect(starts()).toHaveLength(1);
  }, 40_000);

  it('is only called interrupted once its tmux session is gone, and resumes from there', async () => {
    await open();
    const s = await newChat('slow 60000 never', remote);
    await until('turn running', () => got().length === 1);
    await close();
    tmux('kill-session', '-t', `=${tmuxSessionName(s.id)}`);

    await open();
    await until('interrupted', () => chat(s.id).status === 'interrupted');
    expect(starts()).toHaveLength(1);
    await call('POST', `/api/sessions/${s.id}/messages`, { text: 'again' });
    await until('answer', () => texts(s.id, 'assistant').includes('answer to again'));
    expect(starts()).toHaveLength(2);
    expect(starts()[1].slice(0, 2)).toEqual(['--resume', s.claude_session_id]);
  }, 40_000);

  it('holds messages back while a menu is open, also across a restart', async () => {
    await open();
    const s = await newChat('ask first', remote);
    const item = await until('request', () => app!.db.listNeedsYou({ sessionId: s.id, status: 'pending' })[0]);
    expect(item.kind).toBe('permission');
    await call('POST', `/api/sessions/${s.id}/messages`, { text: '1 later' });
    await new Promise((resolve) => setTimeout(resolve, 1200));
    expect(got()).toEqual(['ask first']);
    expect(journal().some((e) => e.allowed !== undefined)).toBe(false);
    await close();
    await open();
    await new Promise((resolve) => setTimeout(resolve, 1800));
    expect(got()).toEqual(['ask first']);
    // The same menu after a restart is the same entry.
    expect(app!.db.listNeedsYou({ sessionId: s.id, status: 'pending' }).map((x) => x.id)).toEqual([item.id]);

    await call<NeedsYouItem>('POST', `/api/needs-you/${item.id}/resolve`, { resolution: { decision: 'deny' } });
    await until('both answers', () => texts(s.id, 'assistant').length === 2);
    expect(journal().filter((e) => e.allowed !== undefined).map((e) => e.allowed)).toEqual([false]);
    expect(got()).toEqual(['ask first', '1 later']);
  }, 40_000);

  it('stops the turn and drops what was not sent yet', async () => {
    await open();
    const s = await newChat('ask first', remote);
    await until('request', () => app!.db.listNeedsYou({ sessionId: s.id, status: 'pending' })[0]);
    await call('POST', `/api/sessions/${s.id}/messages`, { text: 'never' });
    await call('POST', `/api/sessions/${s.id}/abort`);
    await until('stopped', () => journal().some((e) => e.chose === null));
    await call('POST', `/api/sessions/${s.id}/messages`, { text: 'next' });
    await until('answer', () => texts(s.id, 'assistant').includes('answer to next'));
    expect(got()).toEqual(['ask first', 'next']);
    await until('idle', () => chat(s.id).status === 'idle');
    await until('closed', () => app!.db.listNeedsYou({ sessionId: s.id, status: 'pending' }).length === 0);
  }, 40_000);

  it('still reports permission requests after a restart, and notices an answer given in the terminal', async () => {
    await open();
    const token = app!.hookToken;
    const s = await newChat('hi', remote);
    await until('first answer', () => chat(s.id).status === 'idle' && texts(s.id, 'assistant').length === 1);
    await close();
    await open();
    expect(app!.hookToken).toBe(token);

    // Not attached yet: the chat was idle. The message joins the same CLI.
    await call('POST', `/api/sessions/${s.id}/messages`, { text: 'ask' });
    await until('request', () => app!.db.listNeedsYou({ sessionId: s.id, status: 'pending' }).length === 1);
    expect(starts()).toHaveLength(1);
    expect(starts()[0].join(' ')).not.toContain(token);
    expect(fs.existsSync(path.join(work, '.claude'))).toBe(false);
    await call('POST', `/api/sessions/${s.id}/terminal/input`, { data: '1' });
    await until('answer', () => texts(s.id, 'assistant').at(-1) === 'answer to ask');
    await until('request closed', () => app!.db.listNeedsYou({ sessionId: s.id, status: 'pending' }).length === 0);
    await until('idle', () => chat(s.id).status === 'idle');
  }, 40_000);

  it('finds a menu no hook announces, picks the chosen option, and notices when the user picks', async () => {
    await open();
    const s = await newChat('pick', remote);
    const open1 = () => app!.db.listNeedsYou({ sessionId: s.id, status: 'pending' });
    const item = await until('menu', () => open1()[0]);
    expect(item.payload).toMatchObject({ reason: 'terminal_menu', prompt: 'Which one?', options: [{ index: 1, label: 'Red' }, { index: 2, label: 'Green' }, { index: 3, label: 'Blue' }] });
    expect(chat(s.id).status).toBe('needs_you');
    await call('POST', `/api/needs-you/${item.id}/resolve`, { answer: '9' }, 409);
    expect(open1()).toHaveLength(1);
    // Right after a restart nothing is on Relay's screen yet; the answer still arrives.
    await close();
    await open();
    await call('POST', `/api/needs-you/${item.id}/resolve`, { answer: '3' });
    await until('answer', () => texts(s.id, 'assistant').length === 1 && chat(s.id).status === 'idle');
    expect(journal().flatMap((e) => (e.chose === undefined ? [] : [e.chose]))).toEqual([2]);
    expect(open1()).toEqual([]);

    await call('POST', `/api/sessions/${s.id}/messages`, { text: 'pick again' });
    const second = await until('second menu', () => open1()[0]);
    await call('POST', `/api/sessions/${s.id}/terminal/input`, { data: '2' });
    await until('gone', () => open1().length === 0);
    expect(app!.db.getNeedsYou(second.id)?.status).toBe('dismissed');
    // An answer that comes too late types nothing.
    const keys = journal().flatMap((e) => (e.keys === undefined ? [] : [e.keys]));
    await until('idle', () => chat(s.id).status === 'idle');
    await call('POST', `/api/needs-you/${second.id}/resolve`, { answer: '1' });
    expect(journal().flatMap((e) => (e.keys === undefined ? [] : [e.keys]))).toEqual(keys);
  }, 40_000);

  it('says what a background subagent wants, while the chat itself is idle', async () => {
    await open();
    const s = await newChat('sub', remote);
    await until('turn over', () => texts(s.id, 'assistant').length === 1);
    const item = await until('request with options', () => app!.db.listNeedsYou({ sessionId: s.id, status: 'pending' }).find((x) => x.payload.options));
    expect(item.title).toBe('请求权限：Bash（子代理 general-purpose）');
    expect(item.payload.prompt).toMatch(/^来自子代理 general-purpose\nClean up\nrm -rf \.\/build\/x+…（完整内容见终端）\nDo you want to proceed\?$/);
    await new Promise((resolve) => setTimeout(resolve, 3500));
    expect(chat(s.id).status).toBe('needs_you');
    expect(app!.db.listNeedsYou({ sessionId: s.id, status: 'pending' })).toHaveLength(1);
    await call('POST', `/api/needs-you/${item.id}/resolve`, { answer: '3' });
    expect(chat(s.id).status).toBe('idle');
    expect(journal().filter((e) => e.chose !== undefined).map((e) => e.chose)).toEqual([2]);
  }, 40_000);

  // As the user would in the terminal: ↓ into the list, ↓ to the subagent, Enter shows it.
  async function showSubagent(s: Session): Promise<void> {
    const target = `=${tmuxSessionName(s.id)}:`;
    for (const key of ['Down', 'Down', 'Enter']) {
      tmux('send-keys', '-t', target, key);
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    await until('subagent on screen', () => tmux('capture-pane', '-p', '-t', target).includes('napper ─'));
  }

  it('sends to the chat while the terminal shows a subagent, and stops no subagent', async () => {
    await open();
    const s = await newChat('bg', remote);
    await until('idle', () => texts(s.id, 'assistant').length === 1 && chat(s.id).status === 'idle');
    await showSubagent(s);
    await call('POST', `/api/sessions/${s.id}/messages`, { text: 'for the chat' });
    await until('answer', () => texts(s.id, 'assistant').includes('answer to for the chat'));
    expect(got()).toEqual(['bg', 'for the chat']);

    // Stopping the chat's turn while the user looks at the subagent: Esc must not reach it.
    await call('POST', `/api/sessions/${s.id}/messages`, { text: 'slow 4000 long' });
    await until('working', () => got().length === 3);
    await showSubagent(s);
    await call('POST', `/api/sessions/${s.id}/abort`);
    await until('turn stopped', () => journal().some((e) => e.interrupted));
    expect(journal().filter((e) => e.toAgent !== undefined || e.stopped !== undefined)).toEqual([]);
    expect(codes(s.id)).not.toContain('cli_in_subagent_view');
  }, 40_000);

  it('keeps the message and says why while text is typed on the subagent screen', async () => {
    await open();
    const s = await newChat('bg', remote);
    await until('idle', () => texts(s.id, 'assistant').length === 1 && chat(s.id).status === 'idle');
    await showSubagent(s);
    const target = `=${tmuxSessionName(s.id)}:`;
    tmux('send-keys', '-t', target, '-l', 'half a thought');
    await call('POST', `/api/sessions/${s.id}/messages`, { text: 'wait for me' });
    await until('told', () => codes(s.id).includes('cli_in_subagent_view'));
    const told = app!.db.listEvents(s.id, { limit: 1000 }).find((e) => e.payload.code === 'cli_in_subagent_view')!;
    expect(String(told.payload.message)).toMatch(/子代理「napper」.*输入框里有还没发出的字.*不要按 Esc/);
    await new Promise((resolve) => setTimeout(resolve, 1000));
    expect(got()).toEqual(['bg']);
    expect(tmux('capture-pane', '-p', '-t', target)).toContain('half a thought');

    tmux('send-keys', '-t', target, 'C-u');
    await until('answer', () => texts(s.id, 'assistant').includes('answer to wait for me'), 15_000);
    expect(got()).toEqual(['bg', 'wait for me']);
    expect(codes(s.id).filter((c) => c === 'cli_in_subagent_view')).toHaveLength(1);
    expect(codes(s.id)).toContain('cli_back_in_main');
    expect(journal().filter((e) => e.toAgent !== undefined || e.stopped !== undefined)).toEqual([]);
  }, 40_000);

  it('rolls back and forks into a shorter conversation, leaving the original file alone', async () => {
    await open();
    const s = await newChat('one', remote);
    const say = async (text: string, answers: number) => {
      await call('POST', `/api/sessions/${s.id}/messages`, { text });
      await until(`answer ${answers}`, () => texts(s.id, 'assistant').length === answers && chat(s.id).status === 'idle');
    };
    await until('answer 1', () => texts(s.id, 'assistant').length === 1 && chat(s.id).status === 'idle');
    await say('again', 2);
    await say('again', 3);
    await say('last', 4);
    const old = s.claude_session_id!;
    const original = transcriptFile(path.join(home, '.claude/projects'), work, old);
    const before = fs.readFileSync(original, 'utf8');
    const second = app!.db.listEvents(s.id).filter((e) => e.payload.text === 'again')[1];
    const cost = chat(s.id).total_output_tokens;

    const res = await call<RollbackSessionResponse>('POST', `/api/sessions/${s.id}/rollback`, { to_event_id: second.id });
    expect(res.restoredPrompt).toBe('again');
    expect(sessions()).toEqual([]);
    expect(texts(s.id, 'user')).toEqual(['one', 'again']);
    const id = res.session.claude_session_id!;
    expect(id).not.toBe(old);
    const copy = fs.readFileSync(transcriptFile(path.join(home, '.claude/projects'), work, id), 'utf8');
    expect(copy).toBe(before.split('\n').slice(0, 4).join('\n').replaceAll(old, id) + '\n');
    expect(app!.db.transcriptCursor(s.id).offset).toBe(Buffer.byteLength(copy));

    await say('next', 3);
    expect(starts().at(-1)!.slice(0, 2)).toEqual(['--resume', id]);
    expect(texts(s.id, 'user')).toEqual(['one', 'again', 'next']);
    // Nothing that was read before is counted a second time.
    expect(chat(s.id).total_output_tokens).toBe(cost + 5);
    expect(fs.readFileSync(original, 'utf8')).toBe(before);

    const reply = app!.db.listEvents(s.id).find((e) => e.kind === 'assistant')!;
    const fork = await call<CreateSessionResponse>('POST', `/api/sessions/${s.id}/fork`, { from_event_id: reply.id, confirmColdFork: true }, 201);
    const child = fork.session!;
    expect(texts(child.id, 'user')).toEqual(['one']);
    await call('POST', `/api/sessions/${child.id}/messages`, { text: 'other way' });
    await until('fork answer', () => texts(child.id, 'assistant').length === 2);
    expect(texts(child.id, 'user')).toEqual(['one', 'other way']);
    expect(chat(child.id).total_output_tokens).toBe(5);
    const forked = fs.readFileSync(transcriptFile(path.join(home, '.claude/projects'), work, child.claude_session_id!), 'utf8');
    expect(forked).not.toContain('again');
    expect(forked).not.toContain('next');
  }, 40_000);

  it('ends the CLI when the chat is archived or deleted, and gives a new model to a new one', async () => {
    await open();
    const s = await newChat('hi', remote);
    await until('answer', () => texts(s.id, 'assistant').length === 1 && chat(s.id).status === 'idle');
    await call('PATCH', `/api/sessions/${s.id}`, { title: 'renamed' });
    expect(sessions()).toHaveLength(1);
    await call('PATCH', `/api/sessions/${s.id}`, { model: 'haiku' });
    expect(sessions()).toEqual([]);
    await call('POST', `/api/sessions/${s.id}/messages`, { text: 'more' });
    await until('answer', () => texts(s.id, 'assistant').length === 2);
    expect(starts()[1]).toEqual(expect.arrayContaining(['--resume', s.claude_session_id, '--model', 'haiku']));
    await call('PATCH', `/api/sessions/${s.id}`, { archived: true });
    expect(sessions()).toEqual([]);
    const other = await newChat('hi', remote);
    await until('second chat', () => sessions().length === 1);
    await call('DELETE', `/api/sessions/${other.id}`);
    expect(sessions()).toEqual([]);
  }, 40_000);
});

it('says that tmux is attached even when nobody read the terminal until then', () => {
  // On a busy machine the reader comes late, and tmux drops unread output when it takes the terminal over.
  const o = { socket, stateDir: path.join(home, 'state') };
  fs.mkdirSync(o.stateDir, { recursive: true });
  fs.writeFileSync(path.join(o.stateDir, 'tmux.conf'), '');
  tmux('-f', '/dev/null', 'new-session', '-d', '-s', tmuxSessionName('late'), 'sleep 60');
  const late = `import os, pty, select, subprocess, sys, time
pid, fd = pty.fork()
if pid == 0: os.execv('/bin/sh', ['/bin/sh', '-c', sys.argv[2]])
while not subprocess.run(['tmux', '-L', sys.argv[1], 'list-clients'], capture_output=True).stdout.strip(): time.sleep(0.05)
time.sleep(0.3)
out = b''
while b'\\x1b[H' not in out and select.select([fd], [], [], 10)[0]: out += os.read(fd, 65536)
sys.stdout.buffer.write(out)`;
  const out = execFileSync('python3', ['-c', late, socket, attachScript(o, 'late')], { encoding: 'utf8' });
  expect(out).toContain('\x1b]7717;tmux\x07');
}, 40_000);

it('goes on with a lane whose chat kept building while Saidone was away', async () => {
  const git = (...args: string[]) => execFileSync('git', ['-C', work, ...args], { encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'T');
  git('config', 'user.email', 't@example.invalid');
  fs.writeFileSync(path.join(work, 'a.txt'), 'one\n');
  git('add', '.');
  git('commit', '-qm', 'init');
  const replies = path.join(home, 'replies');
  fs.mkdirSync(replies);
  const block = (kind: string, body: object) => `cat <<'END'\n好了。\n\n\`\`\`relay-${kind}\n${JSON.stringify(body)}\n\`\`\`\nEND\n`;
  fs.writeFileSync(path.join(replies, '1.sh'), block('plan', { items: [{ title: '甲', accept: ['有 b.txt'], lane: 'A' }] }));
  fs.writeFileSync(path.join(replies, '2.sh'), `D=$(grep -o '/[^ ]*/.relay/worktrees/[A-Za-z0-9_-]*' | head -n 1)
sleep 4
cd "$D" && echo two > b.txt && git add b.txt && git commit -qm '加 b.txt

Relay-Item: 1'
${block('report', { lane: 'A', items: [{ id: 1, status: 'done', verify: '看过文件' }] })}`);
  try {
    await open();
    const project = app!.db.createProject({ name: 'p', cwd: work });
    const { session } = await call<CreateSessionResponse>('POST', '/api/sessions', { project_id: project.id, prompt: '加一个文件', flow: 'train' }, 201);
    await until('building', () => got().length === 2);
    await close();
    await open();
    expect(chat(session!.id).status).toBe('running');
    const lanes = () => app!.db.listTasks({ projectId: project.id }).map((x) => x.status);
    expect(lanes()).toEqual(['running']);
    await until('lane aboard', () => lanes()[0] === 'boarded', 25_000);
    // The brief went out once, and nobody was asked to look after the restart.
    expect(got()).toHaveLength(2);
    expect(starts()).toHaveLength(1);
    expect(app!.db.listNeedsYou({ status: 'pending' }).filter((x) => x.payload.reason === 'lane_blocked')).toEqual([]);
  } finally {
    fs.rmSync(replies, { recursive: true, force: true });
  }
}, 60_000);

it('settles the subagents of a conversation that was rolled back, and keeps what they cost', async () => {
  await open();
  const s = await newChat('one');
  await until('answer', () => texts(s.id, 'assistant').length === 1 && chat(s.id).status === 'idle');
  await call('POST', `/api/sessions/${s.id}/messages`, { text: 'two' });
  await until('answer', () => texts(s.id, 'assistant').length === 2 && chat(s.id).status === 'idle');
  const agents = path.join(path.dirname(transcriptFile(path.join(home, '.claude/projects'), work, s.claude_session_id!)), s.claude_session_id!, 'subagents');
  fs.mkdirSync(agents, { recursive: true });
  const line = (id: string) => `${JSON.stringify({ type: 'assistant', timestamp: new Date().toISOString(), message: { id, role: 'assistant', model: 'claude-haiku-5-5', stop_reason: 'tool_use', usage: { input_tokens: 100, output_tokens: 7 }, content: [{ type: 'text', text: 'x' }] } })}\n`;
  fs.writeFileSync(path.join(agents, 'agent-a1.meta.json'), JSON.stringify({ toolUseId: 'toolu_a1', description: 'Look around' }));
  fs.writeFileSync(path.join(agents, 'agent-a1.jsonl'), line('m1'));
  const hook = await app!.app.inject({
    method: 'POST', url: '/api/hooks/claude', headers: { 'x-relay-hook-token': app!.hookToken },
    payload: { hook_event_name: 'SubagentStart', session_id: s.claude_session_id, agent_id: 'a1' },
  });
  expect(hook.statusCode).toBe(200);
  const runs = () => app!.db.flow.listRuns({ sessionId: s.id });
  await until('run', () => runs()[0]?.output_tokens === 7);
  expect(chat(s.id).active_subagents).toBe(1);
  // Written after the last look and before the rollback: still counted.
  fs.appendFileSync(path.join(agents, 'agent-a1.jsonl'), line('m2'));
  const before = chat(s.id).total_output_tokens;
  await call('POST', `/api/sessions/${s.id}/rollback`, { steps: 1 });
  expect(runs()).toHaveLength(1);
  expect(runs()[0]).toMatchObject({ status: 'interrupted', external_id: 'a1' });
  expect(fs.existsSync(runs()[0].log_ref!)).toBe(true);
  expect(chat(s.id).active_subagents).toBe(0);
  expect(runs()[0].output_tokens).toBe(14);
  const after = chat(s.id).total_output_tokens;
  expect(after - before).toBe(7);
  await call('POST', `/api/sessions/${s.id}/messages`, { text: 'three' });
  await until('answer', () => texts(s.id, 'assistant').length === 2 && chat(s.id).status === 'idle');
  await new Promise((resolve) => setTimeout(resolve, 1500));
  expect(runs()).toHaveLength(1);
  expect(chat(s.id).total_output_tokens).toBe(after + 5);
}, 40_000);

describe('what an executor has', () => {
  it('reports the tools, their versions and sign-in, and refuses a chat without its CLI', async () => {
    await open();
    const { tools, checked_at } = await call<{ tools: ToolStatus[]; checked_at: number }>('GET', '/api/tools');
    const claude = tools.find((x) => x.name === 'claude')!;
    expect(claude).toMatchObject({ found: true, version: '2.1.354', signed_in: true });
    expect(claude.note).toContain('3 天');
    expect(tools.map((x) => x.name)).toEqual(['claude', 'codex', 'git', 'gh', 'tmux', 'node']);
    expect(tools.find((x) => x.name === 'tmux')).toMatchObject({ found: true, signed_in: null, note: null });
    expect((await call<{ checked_at: number }>('GET', '/api/tools')).checked_at).toBe(checked_at);
    await call('GET', '/api/tools?hostId=nope', undefined, 404);
    const health = await call<{ runners: Array<{ mode: string; available: boolean }> }>('GET', '/api/health');
    expect(health.runners.find((x) => x.mode === 'native')?.available).toBe(true);

    const host = app!.db.createRemoteHost({ name: 'box', host: '127.0.0.1', username: 'me', claude_bin: '/nowhere/claude' });
    const project = app!.db.createProject({ name: 'p', cwd: work, remote_host_id: host.id });
    expect((await call<{ tools: ToolStatus[] }>('GET', `/api/tools?hostId=${host.id}`)).tools[0].found).toBe(false);
    const refused = await call<{ error: string; code: string }>('POST', '/api/sessions', { project_id: project.id, prompt: 'hi' }, 409);
    expect(refused.code).toBe('CLI_MISSING');
    expect(refused.error).toContain('/nowhere/claude');
    expect(app!.db.listSessions()).toEqual([]);
  }, 40_000);

  it('does not call native available when claude is missing here', async () => {
    await open();
    const bare = app!.registry.getRunnerInfos([{ name: 'claude', found: false, version: null, signed_in: null, note: null }]);
    expect(bare[0]).toMatchObject({ mode: 'native', available: false });
    expect(app!.registry.getRunnerInfos(null)[0].available).toBe(false);
  });
});

describe('hook token', () => {
  it('is kept beside the database, readable by the owner only, and an environment token wins', () => {
    const db = path.join(home, 'tok', 'relay.sqlite');
    const first = loadHookToken(db, {});
    expect(loadHookToken(db, {})).toBe(first);
    expect(fs.statSync(path.join(home, 'tok/hook-token')).mode & 0o777).toBe(0o600);
    expect(loadHookToken(db, { RELAY_HOOK_TOKEN: 'mine' })).toBe('mine');
    expect(loadHookToken(':memory:', {})).not.toBe(first);
  });
});

describe('ssh', () => {
  it('waits out a lost network and does not repeat a message whose confirmation was lost', async () => {
    await open();
    const s = await newChat('hi', true);
    await until('answer', () => texts(s.id, 'assistant').length === 1 && chat(s.id).status === 'idle');

    fs.writeFileSync(path.join(home, 'lose-reply'), '');
    await call('POST', `/api/sessions/${s.id}/messages`, { text: 'once' });
    await until('answer', () => texts(s.id, 'assistant').length === 2);
    await until('confirmed', () => app!.db.outbox(s.id).list().length === 0);
    expect(got()).toEqual(['hi', 'once']);

    fs.writeFileSync(path.join(home, 'offline'), '');
    for (const pid of clients()) process.kill(pid, 'SIGKILL');
    await until('disconnected', () => clients().length === 0);
    await call('POST', `/api/sessions/${s.id}/messages`, { text: 'while offline' });
    // Relay goes away with the message still unsent, and comes back without a network.
    await close();
    await open();
    expect(chat(s.id).status).toBe('running');
    expect(got()).toEqual(['hi', 'once']);
    fs.rmSync(path.join(home, 'offline'));
    await until('answer', () => texts(s.id, 'assistant').length === 3, 25_000);
    expect(got()).toEqual(['hi', 'once', 'while offline']);
    expect(texts(s.id, 'user')).toEqual(['hi', 'once', 'while offline']);
    expect(starts()).toHaveLength(1);
  }, 60_000);

  it('delivers a request made while the way back was cut, without slowing Claude', async () => {
    await open();
    const s = await newChat('hi', true);
    await until('answer', () => texts(s.id, 'assistant').length === 1 && chat(s.id).status === 'idle');
    await call('POST', `/api/sessions/${s.id}/messages`, { text: 'slow 1500 x' });
    await until('running', () => got().length === 2);
    await close();
    await until('turn over', () => journal().filter((e) => e.hook === 'Stop').length === 2);
    tmux('send-keys', '-t', `=${tmuxSessionName(s.id)}:`, 'ask');
    await new Promise((resolve) => setTimeout(resolve, 200));
    tmux('send-keys', '-t', `=${tmuxSessionName(s.id)}:`, 'Enter');
    await until('menu', () => journal().some((e) => e.hook === 'PermissionRequest'));
    expect(Math.max(...journal().flatMap((e) => (e.ms === undefined ? [] : [e.ms])))).toBeLessThan(1000);
    await new Promise((resolve) => setTimeout(resolve, 1500));
    await open();
    await until('request', () => app!.db.listNeedsYou({ sessionId: s.id, status: 'pending' }).length === 1);
  }, 40_000);

  it('says so once when the executor has no tmux', async () => {
    const bin = path.join(home, 'no-tmux');
    fs.mkdirSync(bin, { recursive: true });
    // Everything the scripts use except tmux, and nothing else on the PATH.
    for (const name of ['sh', 'cat', 'mkdir', 'mv', 'rm', 'sed', 'head', 'grep', 'awk', 'wc', 'dirname', 'find', 'printf', 'tail', 'od', 'tr', 'curl', 'sleep', 'mktemp', 'touch', 'env']) {
      const real = execFileSync('/bin/sh', ['-c', `PATH=/bin:/usr/bin; command -v ${name}`], { encoding: 'utf8' }).trim();
      if (real.startsWith('/')) fs.symlinkSync(real, path.join(bin, name));
    }
    fs.symlinkSync(path.join(home, 'bin/claude'), path.join(bin, 'claude'));
    const profile = fs.readFileSync(path.join(home, '.profile'), 'utf8');
    fs.writeFileSync(path.join(home, '.profile'), `PATH='${bin}'\nexport PATH\n`);
    try {
      await open();
      const s = await newChat('hi', true);
      await until('answer', () => texts(s.id, 'assistant').length === 1 && chat(s.id).status === 'idle');
      expect(sessions()).toEqual([]);
      await close();
      await open();
      await call('POST', `/api/sessions/${s.id}/messages`, { text: 'again' });
      await until('answer', () => texts(s.id, 'assistant').length === 2);
      expect(codes(s.id).filter((c) => c === 'cli_not_persistent')).toHaveLength(1);
      expect(starts()[1][0]).toBe('--resume');
    } finally {
      fs.writeFileSync(path.join(home, '.profile'), profile);
    }
  }, 40_000);
});
