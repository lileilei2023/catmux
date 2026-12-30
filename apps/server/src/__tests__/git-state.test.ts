import { execFile, execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import type { ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { GitState, SessionDiffResponse, SseEnvelope } from '@relay/shared';
import { createRelayApp, type RelayAppHandle } from '../app.js';

let dir: string;
let repo: string;
let handle: RelayAppHandle;
let ssh: string[];
let sent: Array<Extract<SseEnvelope, { type: 'git' }>['data']>;

const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'init.defaultBranch=main', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
const commit = (cwd: string, file: string, text = file) => { writeFileSync(join(cwd, file), text); git(cwd, 'add', '-A'); git(cwd, 'commit', '-qm', file); return git(cwd, 'rev-parse', 'HEAD'); };

const execFileFn = (_: string, args: string[]) => {
  ssh.push(args.at(-1)!);
  return new Promise<{ stdout: Buffer; stderr: Buffer; exitCode: number }>((resolve) =>
    execFile('/bin/sh', ['-c', args.at(-1)!], { encoding: 'buffer' }, (err, stdout, stderr) =>
      resolve({ stdout, stderr, exitCode: err ? Number(err.code) || 1 : 0 })));
};

beforeEach(async () => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'relay-git-')));
  repo = join(dir, 'repo');
  mkdirSync(repo);
  ssh = [];
  handle = await createRelayApp({
    dbPath: ':memory:', useMockNative: true, seedDefaultProject: false, startCron: false, autoRegisterApiSdk: false,
    remoteSshOpts: { execFileFn, controlDir: join(dir, 'ctl') },
  });
  sent = [];
  handle.sse.listen((e) => { if (e.type === 'git') sent.push(structuredClone(e.data)); });
});
afterEach(async () => { vi.restoreAllMocks(); await handle.close(); rmSync(dir, { recursive: true, force: true }); });

const project = (cwd = repo, host?: string) => handle.db.createProject({ name: 'p', cwd, remote_host_id: host });
const chat = (p: { id: string; cwd: string; remote_host_id?: string | null }, task?: string) => handle.db.createSession({
  project_id: p.id, runner_mode: 'native', title: 't', cwd: p.cwd, task_id: task, remote_host_id: p.remote_host_id ?? null });
const get = async <T = GitState>(url: string) => (await handle.app.inject({ url })).json<T>();
const later = (ms = 5_000) => { const now = Date.now() + ms; vi.spyOn(Date, 'now').mockReturnValue(now); };
const browser = () => handle.sse.attachRawClient({ on: () => {}, write: () => true, end: () => {}, writableLength: 0 } as unknown as ServerResponse);

it('reads every shape a checkout can have', async () => {
  const p = project();
  const read = () => { later(); return get(`/api/projects/${p.id}/git`); };
  expect(await read()).toMatchObject({ error: '不是 git 仓库', branch: null, path: repo, lane_worktree: false });

  git(repo, 'init', '-q');
  writeFileSync(join(repo, 'a b.txt'), '1');
  expect(await read()).toMatchObject({ error: null, branch: 'main', sha: null, detached: false, upstream: null, untracked: 1, changed: 0 });

  const first = commit(repo, 'a b.txt', '1\n');
  expect(await read()).toMatchObject({ branch: 'main', sha: first, upstream: null, ahead: 0, behind: 0, untracked: 0, changed: 0 });

  // Two ahead, one behind, as last fetched.
  const origin = join(dir, 'origin.git');
  git(dir, 'init', '-q', '--bare', origin);
  git(repo, 'remote', 'add', 'origin', origin);
  commit(repo, 'theirs');
  git(repo, 'push', '-qu', 'origin', 'main');
  git(repo, 'reset', '-q', '--hard', first);
  commit(repo, 'b'); commit(repo, 'c');
  expect(await read()).toMatchObject({ upstream: 'origin/main', ahead: 2, behind: 1 });

  // Changed, staged, renamed, deleted; new files are counted one by one.
  writeFileSync(join(repo, 'a b.txt'), '2\n');
  git(repo, 'mv', 'b', 'B2');
  rmSync(join(repo, 'c'));
  mkdirSync(join(repo, 'new'));
  writeFileSync(join(repo, 'new/x\ny'), ''); writeFileSync(join(repo, 'new/z'), '');
  expect(await read()).toMatchObject({ changed: 3, untracked: 2, conflicted: 0 });
  git(repo, 'reset', '-q', '--hard'); git(repo, 'clean', '-qfd');

  git(repo, 'checkout', '-qb', 'feature/中文', first);
  commit(repo, 'a b.txt', 'ours\n');
  git(repo, 'checkout', '-q', 'main');
  commit(repo, 'a b.txt', 'main\n');
  expect(() => git(repo, 'merge', 'feature/中文')).toThrow();
  expect(await read()).toMatchObject({ branch: 'main', conflicted: 1, changed: 0 });
  git(repo, 'merge', '--abort');
  git(repo, 'checkout', '-q', 'feature/中文');
  expect(await read()).toMatchObject({ branch: 'feature/中文', upstream: null });

  git(repo, 'checkout', '-q', 'main');
  git(repo, 'update-ref', '-d', 'refs/remotes/origin/main');
  expect(await read()).toMatchObject({ upstream: 'origin/main', upstream_gone: true, ahead: 0, behind: 0 });

  git(repo, 'checkout', '-q', '--detach', first);
  expect(await read()).toMatchObject({ branch: null, detached: true, sha: first, upstream: null });

  rmSync(repo, { recursive: true });
  expect(await read()).toMatchObject({ error: '目录不存在', branch: null, sha: null });
  expect((await handle.app.inject({ url: '/api/sessions/none/git' })).statusCode).toBe(404);
});

it('shows the lane\'s worktree for a chat that has one, and the diff names the same branch', async () => {
  git(repo, 'init', '-q');
  commit(repo, 'a');
  const wt = join(dir, 'wt');
  git(repo, 'worktree', 'add', '-qb', 'lane-1', wt);
  writeFileSync(join(wt, 'new'), 'x');
  const p = project();
  const task = handle.db.createTask({ project_id: p.id, title: 't', description: '', acceptance: [] });
  handle.db.updateTask(task.id, { worktree_path: wt });
  const s = chat(p, task.id);
  expect(await get(`/api/sessions/${s.id}/git`)).toMatchObject({ branch: 'lane-1', lane_worktree: true, path: wt, untracked: 1 });
  expect(await get(`/api/projects/${p.id}/git`)).toMatchObject({ branch: 'main', lane_worktree: false, path: repo, untracked: 0 });
  expect((await get<SessionDiffResponse>(`/api/sessions/${s.id}/diff`)).branch).toBe('lane-1');
  // The change of a lane is not reported as one of the project.
  expect(sent.map((e) => [e.sessionId, e.projectId, e.state.path])).toEqual([[s.id, p.id, wt], [null, p.id, repo]]);

  const reverted = await handle.app.inject({ method: 'POST', url: `/api/sessions/${s.id}/git/revert-file`, payload: { path: 'new' } });
  expect(reverted.statusCode).toBe(200);
  expect(await get(`/api/sessions/${s.id}/git`)).toMatchObject({ untracked: 0, lane_worktree: true });
});

it('asks an executor once for many requests, and says what went wrong there', async () => {
  git(repo, 'init', '-q');
  commit(repo, 'a');
  const host = handle.db.createRemoteHost({ name: 'h', host: 'example.test', username: 'u' });
  const p = project(repo, host.id);
  const s = chat(p);
  const states = await Promise.all([get(`/api/sessions/${s.id}/git`), get(`/api/projects/${p.id}/git`), get(`/api/sessions/${s.id}/git`)]);
  expect(ssh).toHaveLength(1);
  expect(ssh[0]).not.toContain('fetch');
  expect(states.map((x) => x.branch)).toEqual(['main', 'main', 'main']);
  expect(sent).toHaveLength(2);
  later();
  await get(`/api/projects/${p.id}/git`);
  expect(ssh).toHaveLength(2);
  expect(sent).toHaveLength(2); // Nothing changed, nothing sent.

  const gone = project(join(dir, 'gone'), host.id);
  expect((await get(`/api/projects/${gone.id}/git`)).error).toBe('目录不存在');
});

it('looks again when a turn or a block ends, even right after a look', async () => {
  git(repo, 'init', '-q');
  commit(repo, 'a');
  const close = browser();
  const p = project();
  const s = chat(p);
  await get(`/api/sessions/${s.id}/git`);
  sent.length = 0;
  handle.sse.broadcast({ type: 'session', data: handle.db.updateSession(s.id, { status: 'running' })! });
  git(repo, 'checkout', '-qb', 'made-by-claude');
  handle.sse.broadcast({ type: 'session', data: handle.db.updateSession(s.id, { status: 'idle' })! });
  await vi.waitFor(() => expect(sent.map((e) => [e.sessionId, e.state.branch])).toEqual([[s.id, 'made-by-claude'], [null, 'made-by-claude']]), { timeout: 7_000 });

  later();
  git(repo, 'checkout', '-q', 'main');
  handle.sse.broadcast({ type: 'run', data: handle.db.flow.createRun({ project_id: p.id, kind: 'block', block: 'merge', title: 'x', status: 'passed', ended_at: 1 }) });
  await vi.waitFor(() => expect(sent.at(-1)).toMatchObject({ sessionId: null, state: { branch: 'main' } }));
  close();
}, 15_000);
