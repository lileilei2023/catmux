// Chats that Relay did not start record their requirements with relay-items.

import { execFile, execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { HomeEntry } from '@relay/shared';
import { HookRoute } from '../runners/hook-route.js';
import { ITEMS_SH, PROJECT_NOTE, parseCollected, parseNote } from '../runners/intake-command.js';
import { plan, world, type World } from './flow-world.js';

const TOKEN = 'test-token-0123456789';
let w: World;
let state: string;
let command: string;
let port: number;

/** Runs the command as an agent would: in a folder, with JSON on standard input. */
function call(cwd: string, args: string[], input = '', env: NodeJS.ProcessEnv = {}): Promise<{ code: number; out: string; err: string }> {
  return new Promise((resolve) => {
    const { CODEX_THREAD_ID: _, CLAUDE_CODE_SESSION_ID: __, ...rest } = process.env;
    const child = execFile('/bin/sh', [command, ...args], { cwd, env: { ...rest, RELAY_ITEMS_WAIT: '0', ...env } }, (e, out, err) =>
      resolve({ code: e ? Number(e.code) : 0, out: String(out), err: String(err) }));
    child.stdin!.end(input);
  });
}
const json = (...titles: string[]) => JSON.stringify({ items: titles.map((title) => ({ title, accept: ['能用', '带 "引号" 和 $HOME `x`'] })) });

beforeEach(async () => {
  w = await world({ app: { hookToken: TOKEN } });
  await w.handle.app.listen({ host: '127.0.0.1', port: 0 });
  port = (w.handle.app.server.address() as AddressInfo).port;
  state = realpathSync(mkdtempSync(join(tmpdir(), 'relay-state-')));
  expect(await new HookRoute({ token: TOKEN, port, stateDir: state }).prepare(null)).toBe(true);
  command = join(state, 'bin', 'relay-items');
});
afterEach(async () => { await w.close(); rmSync(state, { recursive: true, force: true }); });

it('puts requirements into the pool at once, and only once', async () => {
  const seen: string[] = [];
  w.handle.sse.listen((e) => { if (e.type === 'item') seen.push(e.data.title); });
  const first = await call(w.cwd, ['plan'], json('改颜色', '加文件栏'));
  expect(first).toMatchObject({ code: 0, err: '' });
  expect(first.out).toContain('#1 改颜色\n#2 加文件栏');
  expect(seen).toEqual(['改颜色', '加文件栏']);
  expect(w.items()[0]).toMatchObject({ status: 'todo', source: 'chat', session_id: null, accept: ['能用', '带 "引号" 和 $HOME `x`'] });
  const again = await call(w.cwd, ['plan'], `\`\`\`relay-plan\n${json('改颜色', '第三项')}\n\`\`\`\n`);
  expect(again.out).toContain('登记了 1 项');
  expect(again.out).toContain('#1 改颜色（之前登记过）');
  expect(w.items().map((x) => x.title)).toEqual(['改颜色', '加文件栏', '第三项']);
  const { entries } = await w.get(`/api/home?projectId=${w.projectId}`) as { entries: HomeEntry[] };
  expect(entries).toHaveLength(3);
});

it.each([['CODEX_THREAD_ID', 'codex'], ['CLAUDE_CODE_SESSION_ID', 'claude']] as const)('%s ties them to the chat in Saidone', async (key, agent_cli) => {
  const session = w.db.createSession({ project_id: w.projectId, runner_mode: 'native', agent_cli, title: 't', cwd: w.cwd, status: 'idle', claude_session_id: 'cli-77' });
  await call(w.cwd, ['plan', '--doing'], json('来自外面'), { [key]: 'cli-77' });
  expect(w.items()[0]).toMatchObject({ session_id: session.id, status: 'doing' });
  // Should the chat then put out Relay's own block, that is the same requirement.
  w.handle.engine.register(session, [{ title: '来自外面', accept: [] }]);
  expect(w.items()).toHaveLength(1);
});

it('follows work the chat does itself, from start to result', async () => {
  await call(w.cwd, ['plan'], json('甲', '乙', '丙'));
  await call(w.cwd, ['plan', '--doing'], json('甲', '乙'));
  expect(w.items().map((x) => x.status)).toEqual(['doing', 'doing', 'todo']);
  // Nothing of Relay's starts what somebody else is building.
  expect((await w.post('/api/items/start', { ids: [w.items()[0].id] })).statusCode).toBe(409);
  const res = await call(w.cwd, ['report'], JSON.stringify({ items: [
    { id: 1, status: 'done', verify: '跑过测试' }, { id: 2, status: 'blocked', verify: '缺密钥' }, { id: 3, status: 'done' }, { id: 9, status: 'done', verify: 'x' }] }));
  expect(res.code).toBe(0);
  expect(res.out).toContain('#1 甲：已完成');
  expect(res.out).toContain('#3 没有记下：缺少 verify');
  expect(res.out).toContain('#9 没有记下：没有这个编号');
  expect(w.items().map((x) => [x.status, x.verify, x.note])).toEqual([['done', '跑过测试', null], ['blocked', null, '缺密钥'], ['todo', null, null]]);
  expect(w.items()[0].closed_at).toBeTruthy();
});

it('leaves what a lane of Saidone builds to that lane', async () => {
  await w.begin([{ title: '车上的', lane: 'A' }]);
  const res = await call(w.cwd, ['report'], JSON.stringify({ items: [{ id: 1, status: 'done', verify: 'x' }] }));
  expect(res.code).toBe(1);
  expect(res.err).toContain('由那条 lane 回报');
  expect(w.items()[0].status).toBe('doing');
});

it('finds the project from a folder inside it and from a worktree elsewhere', async () => {
  mkdirSync(join(w.cwd, 'src'));
  await call(join(w.cwd, 'src'), ['plan'], json('子目录'));
  const tree = join(state, 'tree');
  w.git('worktree', 'add', '-q', '-b', 'side', tree);
  await call(tree, ['plan'], json('工作树'));
  expect(w.items().map((x) => x.title)).toEqual(['子目录', '工作树']);
});

it('says what is wrong, and refuses those without the token', async () => {
  const wrong = await call(w.cwd, ['plan'], '{"items":[{"title":""}]}');
  expect(wrong.code).toBe(1);
  expect(wrong.err).toContain('JSON 格式不对');
  expect((await call(w.cwd, ['nonsense'])).code).toBe(2);
  expect((await call(w.cwd, ['--help'])).out).toContain('relay-items report');
  const bare = await w.handle.app.inject({ method: 'POST', url: '/api/hooks/items', headers: { 'content-type': 'text/plain' }, payload: 'x' });
  expect(bare.statusCode).toBe(401);
  expect(w.items()).toEqual([]);
});

it('from a sandbox without network: a note in the folder, collected and answered', async () => {
  // curl that never gets through, as in Codex's sandbox.
  const bin = join(state, 'nonet');
  mkdirSync(bin);
  writeFileSync(join(bin, 'curl'), '#!/bin/sh\nexit 7\n');
  chmodSync(join(bin, 'curl'), 0o755);
  const PATH = `${bin}:${process.env.PATH}`;
  const tree = join(state, 'tree');
  w.git('worktree', 'add', '-q', '-b', 'side', tree);
  for (const dir of [w.cwd, tree]) {
    const title = dir === tree ? '工作树里' : '主目录里';
    const waiting = call(dir, ['plan', '--doing'], json(title), { PATH, RELAY_ITEMS_WAIT: '20' });
    const inbox = join(dir, '.relay', 'inbox');
    await w.wait(() => existsSync(inbox) && readdirSync(inbox).some((x) => x.endsWith('.txt')));
    expect(await w.handle.intake.collect('')).toBe(true);
    const res = await waiting;
    expect(res).toMatchObject({ code: 0, err: '' });
    expect(res.out).toContain(title);
    expect(readdirSync(inbox)).toEqual(['.gitignore']);
    expect(execFileSync('git', ['status', '--porcelain'], { cwd: dir, encoding: 'utf8' })).toBe('');
  }
  expect(w.items().map((x) => [x.title, x.status])).toEqual([['主目录里', 'doing'], ['工作树里', 'doing']]);

  // Nobody there: it says so, and the note is taken later.
  const late = await call(w.cwd, ['plan'], json('以后'), { PATH });
  expect(late.code).toBe(3);
  expect(late.err).toContain('连上后会自动登记');
  await w.handle.intake.collect('');
  expect(w.items().at(-1)!.title).toBe('以后');
}, 30_000);

it('does not take a note that came with the repository', async () => {
  const inbox = join(w.cwd, '.relay', 'inbox');
  mkdirSync(inbox, { recursive: true });
  writeFileSync(join(inbox, 'x.txt'), `relay-items 1\nkind plan\ndir ${w.cwd}\n\n${json('别人塞的')}`);
  w.git('add', '-f', '.relay/inbox/x.txt');
  w.git('commit', '-qm', 'x');
  await w.handle.intake.collect('');
  expect(w.items()).toEqual([]);
});

it('writes the instructions for all three agents, and again without repeating them', async () => {
  writeFileSync(join(w.cwd, 'AGENTS.md'), '# 我的规则\n\n别删\n');
  await call(w.cwd, ['init']);
  const once = readFileSync(join(w.cwd, 'AGENTS.md'), 'utf8');
  expect(once).toBe(`# 我的规则\n\n别删\n\n${PROJECT_NOTE}\n`);
  expect(readFileSync(join(w.cwd, 'CLAUDE.md'), 'utf8')).toBe('@AGENTS.md\n');
  await call(w.cwd, ['init']);
  expect(readFileSync(join(w.cwd, 'AGENTS.md'), 'utf8')).toBe(once);
  expect(readFileSync(join(w.cwd, 'CLAUDE.md'), 'utf8')).toBe('@AGENTS.md\n');
});

it('this project tells its own agents the same', () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), '../../../..');
  expect(readFileSync(join(root, 'AGENTS.md'), 'utf8')).toContain(PROJECT_NOTE);
  expect(readFileSync(join(root, 'CLAUDE.md'), 'utf8')).toMatch(/^@AGENTS\.md$/m);
});

it('a note is read strictly', () => {
  expect(parseNote('kind plan\n\n{}')).toBeNull();
  expect(parseNote('relay-items 1\nkind other\n\n{}')).toBeNull();
  expect(parseNote('relay-items 1\nkind plan doing\ndir /a b\ndir /a b\nchat \nchat x\n\n{"a":\n1}\n')).toEqual({ kind: 'plan', doing: true, dirs: ['/a b'], chats: ['x'], body: '{"a":\n1}' });
  const data = Buffer.from('文字').toString('base64');
  expect(parseCollected(`@note p1\t/a/x.txt\t${data}\n@note p2\t/a/x.txt\t${data}\n@done`)).toEqual([{ projectId: 'p1', file: '/a/x.txt', text: '文字' }]);
  expect(ITEMS_SH).not.toContain('undefined');
  expect(plan([])).toContain('relay-plan');
});
