// Branch, distance to the upstream and number of changes of a checkout, from
// one `git status`. Nothing is fetched: ahead and behind are as last known here.

import fs from 'node:fs';
import type { GitState, Project, Session, SseEnvelope } from '@relay/shared';
import type { RouteContext } from '../routes/context.js';
import { execRemoteCommand, shellQuoteRemotePath } from '../runners/remote/ssh-control.js';
import { execGit } from './exec.js';

const REUSE_MS = 5_000;
// Without the lock, so that a look never gets in the way of a commit.
const STATUS_ARGS = ['--no-optional-locks', 'status', '--porcelain=v2', '--branch', '--untracked-files=all'];
const NO_FOLDER = 96;

type Found = Omit<GitState, 'lane_worktree' | 'path' | 'checked_at'>;
const EMPTY: Found = {
  branch: null, sha: null, detached: false, upstream: null, ahead: 0, behind: 0, changed: 0, untracked: 0, conflicted: 0, error: null,
};

export function parseStatus(output: string): Found {
  const state: Found = { ...EMPTY };
  let distance = false;
  for (const line of output.split('\n')) {
    const [, key, value] = /^# branch\.(\S+) (.*)$/.exec(line) ?? [];
    if (key === 'oid') state.sha = value === '(initial)' ? null : value;
    else if (key === 'head') { state.detached = value === '(detached)'; state.branch = state.detached ? null : value; }
    else if (key === 'upstream') state.upstream = value;
    else if (key === 'ab') {
      const [, ahead, behind] = /^\+(\d+) -(\d+)$/.exec(value) ?? [];
      state.ahead = Number(ahead ?? 0);
      state.behind = Number(behind ?? 0);
      distance = true;
    } else if (/^[12] /.test(line)) state.changed += 1;
    else if (line.startsWith('u ')) state.conflicted += 1;
    else if (line.startsWith('? ')) state.untracked += 1;
  }
  if (state.upstream && state.sha && !distance) state.upstream_gone = true;
  return state;
}

function explain(exitCode: number, stderr: string): string {
  if (exitCode === NO_FOLDER) return '目录不存在';
  if (/not a git repository/i.test(stderr)) return '不是 git 仓库';
  if (exitCode === 124) return '读取超时';
  if (exitCode === 255) return '连不上执行机';
  if (exitCode === 127) return '执行机上没有 git';
  return stderr.trim().split('\n')[0]?.slice(0, 200) || 'git status 没有成功';
}

interface Entry { at: number; result: Promise<GitState>; later?: NodeJS.Timeout }

export class GitStates {
  /** By executor and path. */
  private readonly entries = new Map<string, Entry>();
  private readonly sent = new Map<string, string>();
  private readonly running = new Set<string>();

  constructor(private readonly ctx: Pick<RouteContext, 'db' | 'sse' | 'isClosed' | 'withWorkRoot' | 'gitRunner' | 'remoteSshOpts'>) {
    ctx.sse.listen((e) => this.observe(e));
  }

  close(): void {
    for (const entry of this.entries.values()) clearTimeout(entry.later);
  }

  /** At most a few seconds old. Accepts a chat or a project. */
  async read(owner: Session | Project): Promise<GitState> {
    const at = this.locate(owner);
    let entry = this.entries.get(at.key);
    if (!entry || Date.now() - entry.at >= REUSE_MS) {
      clearTimeout(entry?.later);
      entry = { at: Date.now(), result: this.status(at.host, at.path) };
      this.entries.set(at.key, entry);
    }
    const state = { ...(await entry.result), lane_worktree: at.lane };
    // Not when it was forgotten meanwhile: a newer answer may already be out.
    if (this.entries.get(at.key) === entry) this.announce(owner, at.key, state);
    return state;
  }

  /** Something was done to the files, so what was read before is worth nothing. */
  forget(owner: Session | Project): void {
    const { key } = this.locate(owner);
    clearTimeout(this.entries.get(key)?.later);
    this.entries.delete(key);
  }

  /** Reads again, now or as soon as the last result may not be reused, and tells the browsers. */
  changed(owner: Session | Project): void {
    if (this.ctx.isClosed || this.ctx.sse.clientCount === 0) { this.forget(owner); return; }
    const entry = this.entries.get(this.locate(owner).key);
    const again = () => {
      if (this.ctx.isClosed) return;
      this.forget(owner);
      void this.read(owner).catch(() => {});
    };
    const wait = entry ? entry.at + REUSE_MS - Date.now() : 0;
    if (!entry || wait <= 0) { again(); return; }
    if (entry.later) return;
    entry.later = setTimeout(again, wait);
    entry.later.unref?.();
  }

  private observe(e: SseEnvelope): void {
    if (this.ctx.isClosed) return;
    if (e.type === 'session') {
      const { id, status } = e.data;
      if (status === 'running' || status === 'needs_you') this.running.add(id);
      else if (this.running.delete(id)) this.changed(e.data);
    } else if (e.type === 'run' && e.data.kind === 'block' && e.data.ended_at !== null) {
      const session = e.data.session_id ? this.ctx.db.getSession(e.data.session_id) : null;
      const project = this.ctx.db.getProject(e.data.project_id);
      if (session) this.changed(session);
      if (project) this.changed(project);
    } else if (e.type === 'session_deleted') this.running.delete(e.data.id);
  }

  private locate(owner: Session | Project): { key: string; host: string; path: string; lane: boolean } {
    const host = owner.remote_host_id ?? '';
    const path = 'project_id' in owner ? this.ctx.withWorkRoot(owner).cwd : owner.cwd;
    return { key: `${host}\0${path}`, host, path, lane: path !== owner.cwd };
  }

  private announce(owner: Session | Project, key: string, state: GitState): void {
    const { checked_at: _, lane_worktree: __, ...facts } = state;
    const text = JSON.stringify(facts);
    if (this.ctx.isClosed || this.sent.get(key) === text) return;
    this.sent.set(key, text);
    const project = 'project_id' in owner ? this.ctx.db.getProject(owner.project_id) : owner;
    if ('project_id' in owner) this.ctx.sse.broadcast({ type: 'git', data: { sessionId: owner.id, projectId: owner.project_id, state } });
    if (project && this.locate(project).key === key) {
      this.ctx.sse.broadcast({ type: 'git', data: { sessionId: null, projectId: project.id, state: { ...state, lane_worktree: false } } });
    }
  }

  private async status(host: string, path: string): Promise<GitState> {
    const done = (found: Found): GitState => ({ ...found, lane_worktree: false, path, checked_at: Date.now() });
    const res = host ? await this.remote(host, path) : !fs.existsSync(path) ? { exitCode: NO_FOLDER, stdout: '', stderr: '' }
      : await execGit(path, STATUS_ARGS, { runner: this.ctx.gitRunner, envExtra: { LC_ALL: 'C' }, timeoutMs: 20_000 });
    return done(res.exitCode === 0 ? parseStatus(res.stdout) : { ...EMPTY, error: explain(res.exitCode, res.stderr) });
  }

  private async remote(hostId: string, path: string): Promise<{ exitCode: number; stdout: string; stderr: string }> {
    const host = this.ctx.db.getRemoteHost(hostId);
    if (!host) return { exitCode: 1, stdout: '', stderr: '执行机已经删除' };
    return execRemoteCommand(host, `cd ${shellQuoteRemotePath(path)} || exit ${NO_FOLDER}; LC_ALL=C git -c core.quotepath=false ${STATUS_ARGS.join(' ')}`,
      { ...this.ctx.remoteSshOpts, timeoutMs: 20_000 });
  }
}
