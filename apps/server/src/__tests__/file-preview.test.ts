import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createRelayApp, type RelayAppHandle } from '../app.js';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3]);
let home: string;
let handle: RelayAppHandle;

/** Runs what would go over SSH on this machine instead. */
const execFileFn = (_: string, args: string[]) => new Promise<{ stdout: Buffer; stderr: Buffer; exitCode: number }>((resolve) =>
  execFile('/bin/sh', ['-c', args.at(-1)!], { encoding: 'buffer', maxBuffer: 1e8 }, (err, stdout, stderr) =>
    resolve({ stdout, stderr, exitCode: err ? Number(err.code) || 1 : 0 })));

function fill(dir: string, mark: string) {
  mkdirSync(join(dir, 'site/assets'), { recursive: true });
  const put = (name: string, text: string | Buffer) => writeFileSync(join(dir, name), text);
  put('site/index.html', `<h1>${mark}</h1>`);
  put('site/style.css', 'h1{}');
  put('site/app.js', 'export {}');
  put('site/assets/a b#1.png', PNG);
  put('README.md', `# ${mark}`);
  put('icon.svg', '<svg/>');
  put('code.ts', 'let a;');
  put('data.bin', PNG);
  put('.env', 'SECRET');
  put('server.key', 'SECRET');
  put('big.png', Buffer.alloc(10 * 1024 * 1024 + 1));
  symlinkSync(join(home, 'outside.html'), join(dir, 'escape.html'));
}

beforeEach(async () => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'relay-preview-')));
  writeFileSync(join(home, 'outside.html'), 'OUTSIDE');
  fill(join(home, 'main'), 'main');
  fill(join(home, 'lane'), 'lane');
  handle = await createRelayApp({
    dbPath: join(home, 'db.sqlite'), seedDefaultProject: false, startCron: false, autoRegisterApiSdk: false,
    remoteSshOpts: { execFileFn, controlDir: join(home, 'ctl') },
  });
});
afterEach(async () => { await handle.close(); rmSync(home, { recursive: true, force: true }); });

const get = (url: string, headers: Record<string, string> = {}) => handle.app.inject({ url, headers });

describe.each([['on this machine', false], ['over SSH', true]])('raw files %s', (_, remote) => {
  let base: string;
  beforeEach(() => {
    const host = remote ? handle.db.createRemoteHost({ name: 'h', host: 'example.test', username: 'u' }) : null;
    base = `/api/projects/${handle.db.createProject({ name: 'p', cwd: join(home, 'main'), remote_host_id: host?.id }).id}`;
  });
  const file = async (path: string) => (await get(`${base}/file?path=${encodeURIComponent(path)}`));

  it('says where a page, a picture and a text to render are served, and nothing about others', async () => {
    expect((await file('site/index.html')).json()).toEqual({ path: 'site/index.html', content: '<h1>main</h1>', raw_url: `${base}/raw/work/site/index.html` });
    expect((await file('site/assets/a b#1.png')).json()).toEqual({ path: 'site/assets/a b#1.png', content: '', raw_url: `${base}/raw/work/site/assets/a%20b%231.png` });
    expect((await file('README.md')).json().raw_url).toBeTruthy();
    expect((await file('icon.svg')).json()).toMatchObject({ content: '<svg/>', raw_url: expect.any(String) });
    expect((await file('code.ts')).json()).toEqual({ path: 'code.ts', content: 'let a;' });
    expect((await file('data.bin')).statusCode).toBe(400);
    expect((await file('gone.png')).statusCode).toBe(404);
  });

  it('serves a page and what is beside it, in a sandbox by header', async () => {
    const page = await get(`${base}/raw/work/site/index.html`, { host: '127.0.0.1:5555' });
    expect(page.body).toBe('<h1>main</h1>');
    expect(page.headers['content-type']).toBe('text/html; charset=utf-8');
    const policy = String(page.headers['content-security-policy']);
    expect(policy).toMatch(/^sandbox allow-scripts allow-popups;/);
    expect(policy).not.toContain('allow-same-origin');
    expect(policy).toContain(`default-src http://127.0.0.1:5555${base}/raw/work/ https:`);
    expect(page.headers).toMatchObject({ 'x-content-type-options': 'nosniff', 'cache-control': 'no-store' });
    expect((await get(`${base}/raw/work/site/style.css`)).headers['content-type']).toContain('text/css');
    const picture = await get(`${base}/raw/work/site/assets/a%20b%231.png`);
    expect(picture.rawPayload.equals(PNG)).toBe(true);
    expect(picture.headers['content-type']).toBe('image/png');
    expect((await get(`${base}/raw/work/icon.svg`)).headers['content-security-policy']).toContain('sandbox');
    expect((await get(`${base}/raw/work/big.png`)).statusCode).toBe(413);
  });

  it('refuses secrets, links and everything outside', async () => {
    for (const path of ['.env', 'server.key', '%2eenv', '..%2foutside.html', '%2e%2e/outside.html', 'site/..%2f..%2foutside.html', encodeURIComponent(join(home, 'outside.html')), '.git/config', 'site/%00']) {
      const res = await get(`${base}/raw/work/${path}`);
      expect([400, 403, 404], path).toContain(res.statusCode);
      expect(res.body, path).not.toMatch(/SECRET|OUTSIDE/);
    }
    const link = await get(`${base}/raw/work/escape.html`);
    expect(link.statusCode).toBe(remote ? 404 : 403);
    expect((await get(`${base}/raw/work/site`)).statusCode).toBe(remote ? 404 : 400);
    expect((await get(`${base}/raw/other/README.md`)).statusCode).toBe(404);
  });
});

it('keeps a page away from the API, and lets it load module scripts, styles and fonts', async () => {
  const { id } = handle.db.createProject({ name: 'p', cwd: join(home, 'main') });
  const raw = `/api/projects/${id}/raw/work/site/app.js`;
  const from = (dest: string) => ({ origin: 'null', 'sec-fetch-dest': dest });
  const script = await get(raw, from('script'));
  expect([script.statusCode, script.headers['access-control-allow-origin']]).toEqual([200, 'null']);
  for (const [url, dest] of [[raw, 'empty'], [raw, 'document'], ['/api/projects', 'script'], ['/api/projects', 'empty'], [`/api/projects/${id}/file?path=code.ts`, 'script'], [`/api/projects?x=/raw/`, 'script'], ['/api/stream', 'empty']]) {
    const res = await get(url, from(dest));
    expect([res.statusCode, res.headers['access-control-allow-origin']], `${url} ${dest}`).toEqual([403, undefined]);
  }
  for (const method of ['POST', 'PATCH', 'DELETE', 'OPTIONS'] as const) {
    expect((await handle.app.inject({ method, url: raw, headers: from('script') })).statusCode).toBe(403);
  }
  expect((await get(raw, { origin: 'https://evil.example', 'sec-fetch-dest': 'script' })).statusCode).toBe(403);
});

it('stays in the checkout a file was opened from', async () => {
  const project = handle.db.createProject({ name: 'p', cwd: join(home, 'main') });
  const session = handle.db.createSession({ project_id: project.id, runner_mode: 'native', title: 't', cwd: project.cwd });
  const task = handle.db.createTask({ project_id: project.id, title: 'l', description: '' });
  handle.db.updateTask(task.id, { worktree_path: join(home, 'lane'), session_id: session.id });
  handle.db.db.prepare('UPDATE sessions SET task_id = ? WHERE id = ?').run(task.id, session.id);
  const file = async (query: string) => (await get(`/api/sessions/${session.id}/file?${query}`)).json();
  const near = await file('path=README.md');
  const far = await file(`path=${encodeURIComponent(join(home, 'main/README.md'))}`);
  expect([near.content, far.content]).toEqual(['# lane', '# main']);
  expect([near.raw_url, far.raw_url]).toEqual([`/api/sessions/${session.id}/raw/work/README.md`, `/api/sessions/${session.id}/raw/main/README.md`]);
  expect((await get(near.raw_url)).body).toBe('# lane');
  expect((await get(far.raw_url)).body).toBe('# main');
  expect((await file('path=site/index.html&root=main')).content).toBe('<h1>main</h1>');
});

it.each([false, true])('grants an external reply artifact only to its session and serves sandboxed assets (SSH=%s)', async (remote) => {
  const host = remote ? handle.db.createRemoteHost({ name: 'h', host: 'example.test', username: 'u' }) : null;
  const project = handle.db.createProject({ name: 'p', cwd: join(home, 'main'), remote_host_id: host?.id });
  const session = () => handle.db.createSession({ project_id: project.id, runner_mode: 'native', title: 't', cwd: project.cwd, remote_host_id: host?.id });
  const chat = session();
  const other = session();
  const base = '/api/sessions/' + chat.id;
  const external = join(home, 'lane/site/index.html');
  const callbacks = handle.engine.ctx.createRunnerCallbacks(chat);
  callbacks.onEvent({ kind: 'assistant', payload: { text: '[结果](<' + external + '>)\n' + join(home, 'outside.html') + '\n' + join(home, 'nonexistent.pdf') } });
  let items = handle.db.listArtifacts(chat.id);
  for (let i = 0; i < 50 && items.length < 2; i++) {
    await new Promise(resolve => setTimeout(resolve, 20));
    items = handle.db.listArtifacts(chat.id);
  }
  expect(items.map(a => a.path_or_ref).sort()).toEqual([external, join(home, 'outside.html')].sort());
  const artifact = items.find(a => a.path_or_ref === external)!;
  const raw = base + '/raw/artifact-' + artifact.id + '/';
  expect((await get(base + '/artifact-file/' + artifact.id)).json()).toMatchObject({ raw_url: raw + 'index.html' });
  expect((await get(raw + 'index.html')).headers['content-security-policy']).toContain('sandbox allow-scripts');
  expect((await get(raw + 'style.css')).headers['content-type']).toContain('text/css');
  expect((await get(raw + 'app.js', { origin: 'null', 'sec-fetch-dest': 'script' })).statusCode).toBe(200);
  expect((await get(raw + 'assets/a%20b%231.png')).rawPayload).toEqual(PNG);
  expect((await get(raw + '..%2f..%2foutside.html')).statusCode).toBe(404);
  expect((await get('/api/sessions/' + other.id + '/artifact-file/' + artifact.id)).statusCode).toBe(404);
  expect((await get(base + '/file?path=' + encodeURIComponent(external))).statusCode).toBe(403);
  const manual = await handle.app.inject({ method: 'POST', url: base + '/artifacts', payload: { kind: 'doc', path_or_ref: external, meta: { preview_ref: external } } });
  expect((await get(base + '/artifact-file/' + manual.json().id)).statusCode).toBe(404);
  await handle.app.inject({ method: 'PATCH', url: '/api/artifacts/' + artifact.id, payload: { path_or_ref: join(home, 'private.html') } });
  expect((await get(raw + 'index.html')).statusCode).toBe(404);
});
