// Shared by the flow tests: a real repository, a chat that says what the test
// tells it to, and a GitHub made of a bare repository.

import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { vi } from 'vitest';
import type { RunnerAdapter, RunnerCallbacks, StartSessionInput, Task } from '@relay/shared';
import { createRelayApp, type CreateRelayAppOptions, type RelayAppHandle } from '../app.js';
import type { GhExecFn } from '../git/index.js';
import { hostExec } from '../runners/detached.js';

export const plan = (items: object[]) => '拆好了。\n\n```relay-plan\n' + JSON.stringify({ items }) + '\n```';
export const report = (items: object[], lane?: string) => '做完了。\n\n```relay-report\n' + JSON.stringify({ ...(lane ? { lane } : {}), items }) + '\n```';
export const done = (...ids: number[]) => ids.map((id) => ({ id, status: 'done', verify: `跑过测试 ${id}` }));

const sh = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const temp = (name: string) => realpathSync(mkdtempSync(join(tmpdir(), `relay-${name}-`)));

export class Chat implements RunnerAdapter {
  constructor(readonly mode: 'native' | 'api_sdk' = 'native') {}
  get supportsUnattended() { return this.mode === 'api_sdk'; }
  sent: Array<{ id: string; text: string }> = [];
  starts: StartSessionInput[] = [];
  private cb = new Map<string, RunnerCallbacks>();
  async start(input: StartSessionInput, cb: RunnerCallbacks) {
    this.cb.set(input.sessionId, cb);
    this.starts.push(input);
    if (input.prompt) await this.sendMessage(input.sessionId, input.prompt);
    return { claudeSessionId: input.claudeSessionId ?? `cli-${input.sessionId}` };
  }
  async sendMessage(id: string, text: string) { this.sent.push({ id, text }); this.cb.get(id)!.onStatus('running'); }
  async abort() {}
  async dispose() {}
  /** Part of a turn that goes on. */
  mutter(id: string, text: string) { this.cb.get(id)!.onEvent({ kind: 'assistant', payload: { text } }); }
  say(id: string, text: string) { this.mutter(id, text); this.cb.get(id)!.onStatus('idle'); }
  /** What Claude Code writes for itself, such as the output of a slash command. */
  notice(id: string, payload: Record<string, unknown>) { this.cb.get(id)!.onEvent({ kind: 'system', payload }); }
  to(id: string) { return this.sent.filter((x) => x.id === id).map((x) => x.text); }
}

interface FakePr { number: number; head: string; base: string; title: string; body: string; draft: boolean; state: 'OPEN' | 'MERGED' | 'CLOSED'; sha: string | null; labels: string[]; ci?: string }

export class GitHub {
  prs: FakePr[] = [];
  calls: string[][] = [];
  labels = new Set<string>();
  /** Set to make `gh pr merge` refuse, as a protected branch does. */
  refuses: string | null = null;
  /** `state`, `user` and `author_association` only matter to those that ask over the REST API. */
  issues: Array<{ number: number; title?: string; body?: string; labels?: object[]; state?: string; user?: object; author_association?: string; pull_request?: object }> = [];
  /** Set to make GitHub unreachable for issues. */
  down: string | null = null;
  comments: Array<{ author: { login: string }; body: string }> = [];
  /** What GitHub answers instead of doing it; null lets a command through. */
  fails: ((args: string[]) => string | null) | null = null;
  /** Runs once a command has done its work, before the caller hears of it. */
  after: ((args: string[]) => Promise<void>) | null = null;
  constructor(readonly origin: string) {}

  readonly exec: GhExecFn = async (args) => {
    const res = this.answer(args);
    await this.after?.(args);
    return res;
  };

  /** As if someone pressed the button on the website. */
  merge(number: number): void {
    const pr = this.prs.find((x) => x.number === number)!;
    const [base, head] = [sh(this.origin, 'rev-parse', pr.base), sh(this.origin, 'rev-parse', pr.head)];
    const tree = sh(this.origin, 'merge-tree', '--write-tree', base, head);
    pr.sha = sh(this.origin, '-c', 'user.name=GitHub', '-c', 'user.email=g@example.invalid', 'commit-tree', tree, '-p', base, '-p', head, '-m', `Merge pull request #${number}`);
    sh(this.origin, 'update-ref', `refs/heads/${pr.base}`, pr.sha);
    pr.state = 'MERGED';
  }

  private json(pr: FakePr) {
    return { number: pr.number, url: `https://github.com/o/r/pull/${pr.number}`, title: pr.title, state: pr.state, isDraft: pr.draft, mergeCommit: pr.sha ? { oid: pr.sha } : null, headRefOid: null, headRefName: pr.head, baseRefName: pr.base,
      statusCheckRollup: pr.ci ? [{ name: 'ci/test', status: 'COMPLETED', conclusion: pr.ci }] : [], comments: this.comments, reviews: [] };
  }

  /** GitHub notices by itself when a head has reached its base. */
  private notice(): void {
    for (const pr of this.prs.filter((x) => x.state === 'OPEN')) {
      try { sh(this.origin, 'merge-base', '--is-ancestor', pr.head, pr.base); pr.state = 'MERGED'; pr.sha = sh(this.origin, 'rev-parse', pr.base); } catch { /* still open */ }
    }
  }

  private answer(args: string[]): Awaited<ReturnType<GhExecFn>> {
    this.calls.push(args);
    this.notice();
    const ok = (stdout: unknown = '') => ({ exitCode: 0, stderr: '', stdout: typeof stdout === 'string' ? stdout : JSON.stringify(stdout) });
    const no = (stderr: string) => ({ exitCode: 1, stderr, stdout: '' });
    const trouble = this.fails?.(args);
    if (trouble) return no(trouble);
    const arg = (name: string) => args[args.indexOf(name) + 1];
    const pr = this.prs.find((x) => x.number === Number(args[2]));
    const issues = args[0] === 'api' ? args.find((x) => x.startsWith('repos/{owner}/{repo}/issues')) : undefined;
    if (issues) {
      if (this.down) return no(this.down);
      const one = this.issues.find((x) => issues.endsWith(`/issues/${x.number}`));
      if (one) return ok(one);
      if (!issues.includes('?')) return no('Not Found');
      const query = new URLSearchParams(issues.split('?')[1]); const size = Number(query.get('per_page')); const page = Number(query.get('page'));
      return ok(this.issues.filter((x) => x.state !== 'closed').slice(size * (page - 1), size * page));
    }
    if (args[0] === 'api') {
      const target = this.prs.find((x) => args.some((a) => a.endsWith(`/pulls/${x.number}`)))!;
      for (const a of args) for (const key of ['title', 'body', 'base'] as const) if (a.startsWith(`${key}=`)) target[key] = a.slice(key.length + 1);
      return ok();
    }
    if (args[0] === 'issue') return ok(this.issues.filter((x) => !x.pull_request && x.state !== 'closed'));
    switch (args[1]) {
      case 'list': {
        const rows = this.prs.filter((x) => (!args.includes('--head') || x.head === arg('--head')) && (!args.includes('--label') || x.labels.includes(arg('--label'))) &&
          (arg('--state') === 'all' || x.state === 'OPEN'));
        return ok(rows.map((x) => this.json(x)));
      }
      case 'create': {
        try { sh(this.origin, 'rev-parse', '--verify', arg('--head')); sh(this.origin, 'rev-parse', '--verify', arg('--base')); } catch { return no('Head or base branch not found'); }
        const made: FakePr = { number: 100 + this.prs.length + 1, head: arg('--head'), base: arg('--base'), title: arg('--title'), body: arg('--body'), draft: args.includes('--draft'), state: 'OPEN', sha: null, labels: [] };
        this.prs.push(made);
        return ok(`https://github.com/o/r/pull/${made.number}\n`);
      }
      case 'view': return pr ? ok(this.json(pr)) : no('not found');
      case 'close':
        if (pr!.state === 'MERGED') return no(`Pull request #${pr!.number} can't be closed because it was already merged`);
        pr!.state = 'CLOSED';
        return ok();
      case 'ready': pr!.draft = false; return ok();
      case 'edit':
        if (!this.labels.has(arg('--add-label'))) return no(`'${arg('--add-label')}' not found`);
        pr!.labels.push(arg('--add-label'));
        return ok();
      case 'merge':
        if (this.refuses) return no(this.refuses);
        if (pr!.draft) return no('Pull request is still a draft');
        if (sh(this.origin, 'rev-parse', pr!.head) !== arg('--match-head-commit')) return no('Head branch was modified');
        this.merge(pr!.number);
        return ok();
      default: return no(`unexpected: ${args.join(' ')}`);
    }
  }
}

export interface WorldOptions { github?: boolean; /** With an API key, and a second agent that works with it. */ api?: boolean; config?: object; pipeline?: string; app?: CreateRelayAppOptions; files?: Record<string, string> }

export async function world(options: WorldOptions = {}) {
  const cwd = temp('repo'); const home = temp('home');
  const git = (...args: string[]) => sh(cwd, ...args);
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'T'); git('config', 'user.email', 't@example.invalid');
  for (const [name, text] of Object.entries({ 'a.txt': 'one\n', ...options.files })) writeFileSync(join(cwd, name), text);
  git('add', '.'); git('commit', '-qm', 'init');
  const origin = temp('origin');
  sh(origin, 'init', '-q', '--bare', '-b', 'main');
  if (options.github) { git('remote', 'add', 'origin', origin); git('push', '-q', '-u', 'origin', 'main'); }

  // Jobs run in a private home, with a tmux that is only a background shell: a
  // real one would keep the real HOME and could reach the real CLIs.
  mkdirSync(join(home, 'bin'));
  for (const name of ['codex', 'claude', 'gh']) writeFileSync(join(home, 'bin', name), '#!/bin/sh\nexit 97\n');
  writeFileSync(join(home, 'bin/tmux'), '#!/bin/sh\n[ "$1" = new-session ] && nohup sh -c "$5" >/dev/null 2>&1 &\n');
  for (const name of ['codex', 'claude', 'gh', 'tmux']) chmodSync(join(home, 'bin', name), 0o755);
  writeFileSync(join(home, '.profile'), 'export PATH="$HOME/bin:$PATH"\n');
  vi.stubEnv('HOME', home); vi.stubEnv('SHELL', '/bin/sh');
  const found = execFileSync('/bin/sh', ['-lc', 'command -v codex claude tmux'], { encoding: 'utf8' });
  if (found !== ['codex', 'claude', 'tmux'].map((x) => `${home}/bin/${x}\n`).join('')) throw new Error(`Not isolated: ${found}`);

  const gh = new GitHub(origin);
  const file = join(home, 'relay.sqlite');
  const w = {
    cwd, home, git, gh, origin, chat: new Chat(), api: new Chat('api_sdk'), handle: undefined as unknown as RelayAppHandle, projectId: '',
    sh, get db() { return w.handle.db; }, get flow() { return w.handle.db.flow; },
    async open() {
      w.chat = new Chat();
      w.api = new Chat('api_sdk');
      w.handle = await createRelayApp({
        dbPath: file, seedDefaultProject: false, startCron: false, autoRegisterApiSdk: false, runners: { native: w.chat, ...(options.api ? { api_sdk: w.api } : {}) },
        ...(options.api ? { env: { ...process.env, ANTHROPIC_API_KEY: 'test' } } : {}),
        ...(options.github ? { ghExec: gh.exec } : {}), ...options.app,
        engine: { pollJobsMs: 60, pollPullRequestsMs: 0, hostExec: () => hostExec(null), ...options.app?.engine },
      });
    },
    /** Relay goes away and comes back with the same database. */
    async restart() { await w.handle.close(); await w.open(); },
    async post(url: string, payload: object = {}) { return w.handle.app.inject({ method: 'POST', url, payload }); },
    async get(url: string) { return (await w.handle.app.inject({ url })).json(); },
    async say(text: string): Promise<string> {
      return (await w.post('/api/sessions', { project_id: w.projectId, prompt: text, flow: 'train' })).json().session.id;
    },
    wait: <T>(fn: () => T, timeout = 15_000) => vi.waitFor(() => {
      const x = fn();
      if (!x) throw new Error('still waiting');
      return x;
    }, { timeout, interval: 25 }),
    lanes: () => w.db.listTasks({ projectId: w.projectId }).sort((a, b) => a.created_at - b.created_at || (a.lane_key ?? '').localeCompare(b.lane_key ?? '')),
    lane: (key: string) => w.lanes().filter((x) => x.lane_key === key).at(-1)!,
    train: () => w.db.listTrains(w.projectId).at(-1)!,
    items: () => w.flow.listItems({ projectId: w.projectId }),
    cards: (reason?: string) => w.db.listNeedsYou({ status: 'pending' }).filter((x) => !reason || x.payload.reason === reason),
    blocks: (trainId: string) => w.flow.listRuns({ trainId }).filter((x) => !x.task_id && x.kind === 'block'),
    notes: (id: string) => w.db.listEvents(id).filter((x) => x.payload.code === 'relay_flow').map((x) => String(x.payload.message)),
    /** Register requirements in a new chat and wait until it was told where to build them. */
    async begin(items: object[]) {
      const id = await w.say('做这些');
      w.chat.say(id, plan(items));
      await w.wait(() => w.chat.to(id).length === 2);
      return id;
    },
    commit(lane: Task, name: string, text: string, item?: number) {
      const dir = lane.worktree_path!;
      writeFileSync(join(dir, name), text);
      sh(dir, 'add', '-A');
      sh(dir, 'commit', '-qm', `改 ${name}${item ? `\n\nRelay-Item: ${item}` : ''}`);
    },
    confirmed: () => w.wait(() => w.cards('confirm_departure')[0]),
    async depart(body: object = {}) {
      const res = await w.post(`/api/trains/${w.train().id}/depart`, body);
      if (res.statusCode !== 200) throw new Error(res.body);
      return res.json();
    },
    onMain: (name: string) => { try { return git('show', `main:${name}`); } catch { return null; } },
    async close() {
      await w.handle.close();
      vi.unstubAllEnvs();
      for (const dir of [cwd, home, origin]) rmSync(dir, { recursive: true, force: true });
    },
    exists: (path: string) => existsSync(path),
  };
  await w.open();
  w.projectId = w.db.createProject({ name: 'P', cwd, config: { laneModel: 'same', ...options.config } }).id;
  if (options.pipeline) w.db.updateProject(w.projectId, { pipeline_id: options.pipeline });
  return w;
}
export type World = Awaited<ReturnType<typeof world>>;
