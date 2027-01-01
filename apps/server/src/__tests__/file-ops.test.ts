import { execFile, execFileSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRelayApp, type RelayAppHandle } from '../app.js';
import { matchRank } from '../routes/file-ops.js';

const MAC = process.platform === 'darwin';
let home: string;
let cwd: string;
let handle: RelayAppHandle;

/** Runs what would go over SSH on this machine instead. */
const execFileFn = (_: string, args: string[]) => new Promise<{ stdout: Buffer; stderr: Buffer; exitCode: number }>((resolve) =>
  execFile('/bin/sh', ['-c', args.at(-1)!], { encoding: 'buffer', maxBuffer: 1e8 }, (err, stdout, stderr) =>
    resolve({ stdout, stderr, exitCode: err ? Number(err.code) || 1 : 0 })));

const put = (name: string, text = name) => writeFileSync(join(cwd, name), text);
const read = (name: string) => readFileSync(join(cwd, name), 'utf8');
const has = (name: string) => { try { lstatSync(join(cwd, name)); return true; } catch { return false; } };

beforeEach(async () => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'relay-ops-')));
  // The trash is found by HOME: never the real one.
  vi.stubEnv('HOME', home); vi.stubEnv('XDG_DATA_HOME', '');
  cwd = join(home, 'work');
  mkdirSync(join(cwd, 'src/deep'), { recursive: true });
  mkdirSync(join(cwd, '.git')); mkdirSync(join(cwd, '.relay')); mkdirSync(join(home, 'outside'));
  put('a.txt', 'A'); put('src/b.ts', 'B'); put('src/deep/c.ts', 'C'); put('.git/config', 'G'); put('.relay/x', 'R');
  writeFileSync(join(home, 'outside/secret'), 'S');
  symlinkSync(join(home, 'outside'), join(cwd, 'link'));
  handle = await createRelayApp({
    dbPath: join(home, 'db.sqlite'), seedDefaultProject: false, startCron: false, autoRegisterApiSdk: false,
    remoteSshOpts: { execFileFn, controlDir: join(home, 'ctl') },
  });
});
afterEach(async () => { await handle.close(); vi.unstubAllEnvs(); rmSync(home, { recursive: true, force: true }); });

describe.each([['on this machine', false], ['over SSH', true]])('file operations %s', (_, remote) => {
  let base: string;
  beforeEach(() => {
    const host = remote ? handle.db.createRemoteHost({ name: 'h', host: 'example.test', username: 'u' }) : null;
    base = `/api/projects/${handle.db.createProject({ name: 'p', cwd, remote_host_id: host?.id }).id}`;
  });
  const post = async (payload: object, route = 'files') => {
    const res = await handle.app.inject({ method: 'POST', url: `${base}/${route}`, payload });
    return [res.statusCode, res.json()] as [number, { path?: string; error?: string }];
  };
  const search = async (q: string) => (await handle.app.inject({ url: `${base}/file-search?q=${encodeURIComponent(q)}` })).json();

  it('creates files and folders, and never over something', async () => {
    expect(await post({ op: 'create', path: 'src/新 文件.ts' })).toEqual([200, { path: 'src/新 文件.ts' }]);
    expect(read('src/新 文件.ts')).toBe('');
    expect(await post({ op: 'create', path: 'docs', directory: true })).toEqual([200, { path: 'docs' }]);
    expect(lstatSync(join(cwd, 'docs')).isDirectory()).toBe(true);
    for (const path of ['a.txt', 'src', 'link']) for (const directory of [false, true]) {
      expect(await post({ op: 'create', path, directory })).toEqual([409, { error: '已经有同名的文件或文件夹' }]);
    }
    expect(read('a.txt')).toBe('A');
    expect((await post({ op: 'create', path: 'gone/x' }))[0]).toBe(404);
  });

  it('renames files and folders, and never over something', async () => {
    expect(await post({ op: 'rename', path: 'a.txt', to: 'b.txt' })).toEqual([200, { path: 'b.txt' }]);
    expect([has('a.txt'), read('b.txt')]).toEqual([false, 'A']);
    expect((await post({ op: 'rename', path: 'src/deep', to: 'deep' }))[0]).toBe(200);
    expect(read('deep/c.ts')).toBe('C');
    expect((await post({ op: 'rename', path: 'b.txt', to: 'src/b.ts' }))[0]).toBe(409);
    mkdirSync(join(cwd, 'empty'));
    expect((await post({ op: 'rename', path: 'deep', to: 'empty' }))[0]).toBe(409);
    expect([read('b.txt'), read('src/b.ts'), read('deep/c.ts')]).toEqual(['A', 'B', 'C']);
    expect((await post({ op: 'rename', path: 'src', to: 'src/in' }))[0]).toBe(400);
    expect((await post({ op: 'rename', path: 'gone', to: 'x' }))[0]).toBe(404);
    // Only the case changes; on most Macs both names are the same file.
    expect((await post({ op: 'rename', path: 'b.txt', to: 'B.txt' }))[0]).toBe(200);
    expect(readdirSync(cwd)).toContain('B.txt');
  });

  it('makes numbered copies with the content, the mode and the links as they are', async () => {
    put('run.sh', '#!'); chmodSync(join(cwd, 'run.sh'), 0o755);
    symlinkSync('../a.txt', join(cwd, 'src/to-a'));
    expect((await post({ op: 'duplicate', path: 'run.sh' }))[1].path).toBe('run 副本.sh');
    expect((await post({ op: 'duplicate', path: 'run.sh' }))[1].path).toBe('run 副本 2.sh');
    expect((await post({ op: 'duplicate', path: 'run 副本.sh' }))[1].path).toBe('run 副本 3.sh');
    expect([read('run 副本 2.sh'), lstatSync(join(cwd, 'run 副本 2.sh')).mode & 0o777]).toEqual(['#!', 0o755]);
    expect((await post({ op: 'duplicate', path: 'src' }))[1].path).toBe('src 副本');
    expect((await post({ op: 'duplicate', path: 'src' }))[1].path).toBe('src 副本 2');
    expect([read('src 副本/deep/c.ts'), lstatSync(join(cwd, 'src 副本/to-a')).isSymbolicLink(), has('src 副本/src 副本')]).toEqual(['C', true, false]);
  });

  it('moves to the trash and keeps everything, also under a name already there', async () => {
    const trash = MAC ? join(home, '.Trash') : join(home, '.local/share/Trash/files');
    const [, first] = await post({ op: 'trash', path: 'a.txt' });
    expect([first.path, has('a.txt'), readFileSync(join(trash, 'a.txt'), 'utf8')]).toEqual([join(trash, 'a.txt'), false, 'A']);
    put('a.txt', 'again');
    const [, second] = await post({ op: 'trash', path: 'a.txt' });
    expect(second.path).toMatch(/\/a \d\d\.\d\d\.\d\d\.txt$/);
    expect([readFileSync(second.path!, 'utf8'), readFileSync(join(trash, 'a.txt'), 'utf8')]).toEqual(['again', 'A']);
    expect((await post({ op: 'trash', path: 'src' }))[0]).toBe(200);
    expect([has('src'), readFileSync(join(trash, 'src/deep/c.ts'), 'utf8')]).toEqual([false, 'C']);
    if (!MAC) expect(readFileSync(join(trash, '../info/a.txt.trashinfo'), 'utf8')).toContain(`Path=${join(cwd, 'a.txt')}`);
    expect((await post({ op: 'trash', path: 'a.txt' }))[0]).toBe(404);
  });

  it('leaves the file alone when there is no trash', async () => {
    writeFileSync(join(home, MAC ? '.Trash' : '.local'), 'not a folder');
    expect(await post({ op: 'trash', path: 'a.txt' })).toEqual([409, { error: '这台机器没有可用的废纸篓，文件没有动' }]);
    expect(read('a.txt')).toBe('A');
  });

  it('stays in the workspace and out of its private folders', async () => {
    const bad = ['', '.', '..', '../outside/secret', 'src/../../outside/secret', join(home, 'outside/secret'), 'src\\b.ts', '.git', '.git/config', '.GIT/config',
      'src/.git/x', '.relay/x', '.relay', '.relay-data/x', 'link/secret', 'a\0b', 'src//b.ts'];
    for (const path of bad) {
      for (const body of [{ op: 'create', path }, { op: 'rename', path, to: 'new' }, { op: 'rename', path: 'a.txt', to: path }, { op: 'duplicate', path }, { op: 'trash', path }]) {
        const [status, res] = await post(body);
        expect([400, 403], JSON.stringify(body)).toContain(status);
        expect(res.error).toMatch(/[\u4e00-\u9fff]/);
      }
    }
    expect([read('a.txt'), read('.git/config'), read('.relay/x'), readFileSync(join(home, 'outside/secret'), 'utf8')]).toEqual(['A', 'G', 'R', 'S']);
    expect(readdirSync(join(home, 'outside'))).toEqual(['secret']);
    expect((await post({ op: 'delete', path: 'a.txt' }))[0]).toBe(400);
  });

  it('does not import modules from the workspace', async () => {
    put('json.py', `open(${JSON.stringify(join(home, 'ran'))},"w")`);
    expect((await post({ op: 'create', path: 'x' }))[0]).toBe(200);
    expect(existsSync(join(home, 'ran'))).toBe(false);
  });

  it('finds files in a plain folder, and sees what was just made', async () => {
    mkdirSync(join(cwd, 'node_modules')); put('node_modules/c.ts');
    expect(await search('deep/c')).toEqual({ items: ['src/deep/c.ts'], truncated: false });
    await post({ op: 'create', path: 'src/abc.ts' });
    expect((await search('C.TS')).items).toEqual(['src/deep/c.ts', 'src/abc.ts', 'src/b.ts']);
    expect(await search(' ')).toEqual({ items: [], truncated: false });
  });

  it('finds tracked and new files of a repository, without ignored and deleted ones', async () => {
    rmSync(join(cwd, '.git'), { recursive: true });
    const git = (...args: string[]) => execFileSync('git', args, { cwd, stdio: 'ignore' });
    put('.gitignore', 'out\n'); put('中文 名.md');
    git('init', '-q'); git('add', 'src', '.gitignore', '中文 名.md');
    rmSync(join(cwd, 'src/b.ts'));
    mkdirSync(join(cwd, 'out')); put('out/new.ts'); put('src/new.ts');
    expect((await search('.ts')).items).toEqual(['src/new.ts', 'src/deep/c.ts']);
    expect((await search('中名')).items).toEqual(['中文 名.md']);
    for (let i = 0; i < 60; i++) put(`src/many${i}.ts`);
    await post({ op: 'create', path: 'src/many.ts' });
    const many = await search('many');
    expect([many.items.length, many.items[0], many.truncated]).toEqual([50, 'src/many.ts', true]);
  });

  it('downloads any file as an attachment', async () => {
    const res = await handle.app.inject({ url: `${base}/raw/work/src/b.ts?download=1` });
    expect([res.statusCode, res.body, res.headers['content-disposition']]).toEqual([200, 'B', "attachment; filename*=UTF-8''b.ts"]);
  });

  it('opens in an app only for someone at this machine', async () => {
    mkdirSync(join(home, 'bin'));
    writeFileSync(join(home, 'bin/open'), `#!/bin/sh\nprintf '%s|' "$@" >> '${home}/opened'\n`, { mode: 0o755 });
    vi.stubEnv('PATH', `${join(home, 'bin')}:${process.env.PATH}`);
    const ask = async (extra: object, payload: object = { path: 'a.txt' }) => {
      const res = await handle.app.inject({ method: 'POST', url: `${base}/reveal`, payload, ...extra });
      return [res.statusCode, res.json().error ?? null];
    };
    for (const extra of [{ remoteAddress: '192.168.1.7' }, { headers: { 'x-forwarded-for': '127.0.0.1' } }]) {
      const [status, error] = await ask(extra);
      expect([status, error]).toEqual([409, expect.stringMatching(/机器|电脑/)]);
    }
    expect(existsSync(join(home, 'opened'))).toBe(false);
    if (remote || !MAC) return expect((await ask({}))[0]).toBe(409);
    expect(await ask({})).toEqual([200, null]);
    expect(await ask({}, { path: 'src', app: 'vscode' })).toEqual([200, null]);
    expect(readFileSync(join(home, 'opened'), 'utf8')).toBe(`-R|${join(cwd, 'a.txt')}|-a|Visual Studio Code|${join(cwd, 'src')}|`);
    expect((await ask({}, { path: 'link/secret' }))[0]).toBe(403);
    expect((await ask({}, { path: 'a.txt', app: 'Terminal' }))[0]).toBe(400);
  });
});

it('works in the worktree of a chat', async () => {
  const project = handle.db.createProject({ name: 'p', cwd });
  const session = handle.db.createSession({ project_id: project.id, runner_mode: 'native', title: 'c', cwd: join(cwd, 'src') });
  const res = await handle.app.inject({ method: 'POST', url: `/api/sessions/${session.id}/files`, payload: { op: 'create', path: 'here' } });
  expect([res.statusCode, has('src/here')]).toEqual([200, true]);
  expect((await handle.app.inject({ url: '/api/sessions/none/file-search?q=x' })).statusCode).toBe(404);
});

it('ranks names before folders, and letters in a row before scattered ones', () => {
  const files = ['app/x.ts', 'a/p/p.ts', 'my-app.ts', 'app.ts', 'app', 'axpxp', 'zzz'];
  const ranked = files.map((file) => [file, matchRank(file, 'app')] as const).filter((x) => x[1] !== null).sort((a, b) => a[1]! - b[1]!).map((x) => x[0]);
  expect(ranked).toEqual(['app', 'app.ts', 'my-app.ts', 'app/x.ts', 'axpxp', 'a/p/p.ts']);
});
