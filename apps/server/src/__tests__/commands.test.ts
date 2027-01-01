import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  claudeCommands, commandAction, commandLine, commandQuery, findCommands, isCommand, isLongPaste, pastedName, splitAttachments,
} from '@relay/shared';
import { CommandLister } from '../runners/commands.js';
import { CommandWatcher, readScreen } from '../runners/command-watch.js';
import { world } from './flow-world.js';

const screen = (name: string) => readFileSync(new URL(`./fixtures/screens/${name}.txt`, import.meta.url), 'utf8').split('\n');
const IDLE = ['────────', '❯\u00a0', '────────', '  ⏵⏵ auto mode on'];

describe('the list of commands', () => {
  const raw = [
    { name: 'pdf', description: 'Work with PDF files (user)', descriptionEnding: ' (user)', source: 'user', argumentHint: '' },
    { name: 'kit:review', description: 'Kit review', argumentHint: '<pr>', aliases: ['kit-review'] },
    { name: 'compact', description: 'x', builtin: true, argumentHint: '<how>' },
    { name: 'clear', description: 'x', builtin: true }, { name: '__remote', description: 'x', builtin: true },
  ];
  it('puts the usual ones first, hides internal ones, and keeps what the device says', () => {
    const list = claudeCommands(raw);
    expect(list.filter((c) => c.name === '/clear')).toEqual([expect.objectContaining({ source: 'saidone', action: 'new' })]);
    expect(list.find((c) => c.name === '/compact')).toMatchObject({ hint: '<how>', description: '压缩上下文，可以写要保留什么' });
    expect(list.find((c) => c.name === '/pdf')).toMatchObject({ description: 'Work with PDF files', source: 'user' });
    expect(list.find((c) => c.name === '/kit:review')).toMatchObject({ source: 'plugin', aliases: ['/kit-review'] });
    expect(list.some((c) => c.name.includes('__'))).toBe(false);
  });
  it('finds by name, by a part of it, and by description', () => {
    const names = (q: string) => findCommands(claudeCommands(raw), q).map((c) => c.name);
    expect(names('/comp')[0]).toBe('/compact');
    expect(names('/rev')).toContain('/kit:review');
    expect(names('/压缩')).toEqual(['/compact']);
    expect(names('/zzz')).toEqual([]);
  });
  it('opens for a command only, not for a path; "$" belongs to Codex', () => {
    expect(commandQuery('/co', 'claude')).toBe('/co');
    for (const no of ['/Users/me', '/compact now', 'a /b', '$pdf']) expect(commandQuery(no, 'claude')).toBeNull();
    expect(commandQuery('$pd', 'codex')).toBe('$pd');
    expect(isCommand('/Users/me is full')).toBe(false);
    expect(commandAction('/new')).toBe('new');
    expect(commandAction('/model opus')).toBeNull();
  });

  const fake = (name: string, body: string) => {
    const dir = mkdtempSync(join(tmpdir(), 'cmd-'));
    mkdirSync(join(dir, 'a b'));
    writeFileSync(join(dir, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(dir, name), 0o755);
    const host = null;
    return { host, cwd: join(dir, 'a b'), dir, lister: new CommandLister(undefined, { SHELL: '/bin/sh', PATH: `${dir}:/usr/bin:/bin` }) };
  };
  it('asks claude in the folder, once, without hooks', async () => {
    const f = fake('claude', `read -r q; echo run >> ../log; case "$q $*" in *initialize*disableAllHooks*) echo '{"type":"system"}'; echo '{"type":"control_response","response":{"response":{"commands":[{"name":"here","description":"'"$(basename "$PWD")"'"}]}}}';; esac`);
    const [one, two] = await Promise.all([f.lister.list(f.host, 'claude', f.cwd), f.lister.list(f.host, 'claude', f.cwd)]);
    expect(one).toMatchObject({ detected: true, note: null });
    expect(one.commands.find((c) => c.name === '/here')?.description).toBe('a b');
    expect(two).toBe(one);
    await f.lister.list(f.host, 'claude', f.cwd);
    expect(readFileSync(join(f.dir, 'log'), 'utf8')).toBe('run\n');
  });
  it('asks codex for its skills', async () => {
    const f = fake('codex', `read -r a; echo '{"id":1,"result":{}}'; read -r b; read -r c; case "$c" in *skills/list*) echo '{"id":2,"result":{"data":[{"skills":[{"name":"pdf","description":"d","enabled":true,"scope":"user"},{"name":"off","enabled":false}]}]}}';; esac; cat >/dev/null`);
    const { commands, detected } = await f.lister.list(f.host, 'codex', f.cwd);
    expect(detected).toBe(true);
    expect(commands.filter((c) => c.name.startsWith('$')).map((c) => c.name)).toEqual(['$pdf']);
  });
  it('falls back to the built-in ones', async () => {
    const f = fake('claude', 'exit 1');
    const list = await f.lister.list(f.host, 'claude', f.cwd);
    expect(list.detected).toBe(false);
    expect(list.note).toContain('没读到');
    expect(list.commands.map((c) => c.name)).toContain('/compact');
  });
});

describe('long texts that were pasted', () => {
  it('are told apart from short ones and recognised in a message', () => {
    expect(isLongPaste('一行\n两行')).toBe(false);
    expect(isLongPaste('x\n'.repeat(30))).toBe(true);
    expect(isLongPaste('x'.repeat(2500))).toBe(true);
    const name = pastedName('x\n'.repeat(30));
    expect(name).toBe('粘贴的文本_30行.txt');
    const { files } = splitAttachments(`看 [附件1]\n\n附件（编号对应正文标记）：\n[附件1] /tmp/relay-upload.abc/${name}`);
    expect(files).toEqual([expect.objectContaining({ label: '附件1', pasted: true, image: false })]);
  });
});

describe('sending a command', () => {
  let w: Awaited<ReturnType<typeof world>> | undefined;
  afterEach(async () => { await w?.close(); w = undefined; });

  it('goes to Claude in one line, with its attachments', async () => {
    w = await world();
    const id = await w.say('你好');
    w.chat.say(id, '好');
    const text = '/code-review [附件1]\n\n附件（编号对应正文标记）：\n[附件1] /tmp/relay-upload.a/b.txt';
    await w.handle.app.inject({ method: 'POST', url: `/api/sessions/${id}/messages`, payload: { text, flow: 'auto' } });
    expect(w.chat.to(id).at(-1)).toBe(commandLine(text));
    expect(w.chat.to(id).at(-1)).not.toContain('\n');
    const own = '看 /tmp\n第二行';
    await w.handle.app.inject({ method: 'POST', url: `/api/sessions/${id}/messages`, payload: { text: own, flow: 'plain' } });
    expect(w.chat.to(id).at(-1)).toContain(own);
  });

  it('keeps a pasted text for the chat to show again', async () => {
    w = await world();
    const name = pastedName('a\n'.repeat(30));
    const up = await w.handle.app.inject({ method: 'POST', url: `/api/attachments?name=${encodeURIComponent(name)}`, payload: Buffer.from('全文'), headers: { 'content-type': 'application/octet-stream' } });
    const { files } = splitAttachments(`[附件1] ${up.json().path}`);
    const got = await w.handle.app.inject(files[0].url);
    expect(got.body).toBe('全文');
    expect(got.headers['content-type']).toContain('text/plain');
  });

  const settle = async (rows: string[], text = '/usage') => {
    w = await world();
    const id = await w.say('你好');
    w.chat.say(id, '好');
    await w.handle.app.inject({ method: 'POST', url: `/api/sessions/${id}/messages`, payload: { text } });
    const { ctx } = w.handle.engine as unknown as { ctx: ConstructorParameters<typeof CommandWatcher>[0] };
    ctx.terminalScreen(id).write(rows.join('\r\n'));
    const watch = new CommandWatcher(ctx, 50, 20);
    watch.sent(id, text);
    await new Promise((r) => setTimeout(r, 400));
    watch.close();
    return { status: w.db.getSession(id)!.status, notices: w.db.listEvents(id).filter((e) => e.payload.code === 'unknown_command') };
  };
  it('ends when only the terminal showed something', async () => {
    expect(await settle(IDLE)).toMatchObject({ status: 'idle', notices: [] });
  });
  it('says when there is no such command', async () => {
    const { status, notices } = await settle(['∷ Unknown command: /nope', ...IDLE], '/nope x');
    expect(status).toBe('idle');
    expect(notices).toHaveLength(1);
  });
  it('leaves a running turn alone', async () => {
    expect((await settle([...IDLE.slice(0, 3), '  auto mode on · esc to interrupt'])).status).toBe('running');
  });
  it('reads the recorded screens', () => {
    expect(readScreen(screen('no-idle'))?.ready).toBe(true);
    expect(readScreen(screen('no-codex-idle'))?.ready).toBe(true);
    for (const busy of ['model-picker', 'codex-command', 'no-settings-panel']) expect(readScreen(screen(busy))?.ready).not.toBe(true);
  });
});
