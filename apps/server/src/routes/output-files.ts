import { dirname, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdir, lstat, realpath } from 'node:fs/promises';
import type { Session } from '@relay/shared';
import { isSafeRelativePath } from '../git/index.js';
import { shellQuote, shellQuoteRemotePath } from '../runners/remote/index.js';
import { executor } from './artifact-files.js';
import type { RouteContext } from './context.js';
import { scanEmitter } from './turn-artifacts.js';

/** Data stays on the executor, even after deleting the conversation. */
export class OutputFiles {
  private readonly roots = new Map<string, string>();
  private readonly scans = new Map<string, Promise<void>>();
  private readonly remoteBase: string;
  private readonly localBase: string;

  constructor(private readonly ctx: RouteContext, stateDir: string) {
    this.remoteBase = stateDir.replace(/\/$/, '') + '/out';
    this.localBase = ctx.db.dbPath === ':memory:' ? resolve(tmpdir(), 'relay-out-' + process.pid) :
      resolve(dirname(ctx.db.dbPath), 'out');
  }

  known(id: string) { return this.roots.get(id); }
  forget(id: string) { this.roots.delete(id); }

  async root(session: Session, create = false): Promise<string | undefined> {
    if (!/^[\w-]+$/.test(session.id)) return;
    if (!session.remote_host_id) {
      const target = resolve(this.localBase, session.id);
      try {
        if (create) await mkdir(target, { recursive: true, mode: 0o700 });
        if (!(await lstat(target)).isDirectory()) return;
        const root = await realpath(target);
        this.roots.set(session.id, root);
        return root;
      } catch { return; }
    }
    const execute = executor(this.ctx, session);
    if (!execute) return;
    const base = shellQuoteRemotePath(this.remoteBase);
    const dir = shellQuote('./' + session.id);
    const res = await execute(`umask 077
${create ? `mkdir -p ${base} && ` : ''}cd ${base} && test ! -L ${dir} ${create ? `&& mkdir -p ${dir}` : ''} && cd ${dir} && pwd -P`, { timeoutMs: 3000 }).catch(() => null);
    const root = res?.exitCode === 0 ? res.stdout.replace(/\r?\n$/, '') : '';
    if (!root.startsWith('/') || /[\x00-\x1f]/.test(root) || !root.endsWith('/' + session.id)) return;
    this.roots.set(session.id, root);
    return root;
  }

  scan(session: Session, fresh = false): Promise<void> {
    const active = this.scans.get(session.id);
    if (active) return fresh ? active.then(() => this.scan(session)) : active;
    const scan = this.read(session).catch(() => {}).finally(() => this.scans.delete(session.id));
    this.scans.set(session.id, scan);
    return scan;
  }

  private async read(session: Session): Promise<void> {
    const execute = executor(this.ctx, session);
    const root = execute && await this.root(session);
    if (!root || !execute) return;
    const script = `set -eo pipefail
cd ${shellQuote(root)}
test "$(pwd -P)" = ${shellQuote(root)}
${scanEmitter}
scan_all=1
find . -type f -print0 | while IFS= read -r -d '' file; do emit; done`;
    const out = await execute(`exec bash -c ${shellQuote(script)}`, { timeoutMs: 5000 });
    if (out.exitCode !== 0 || this.ctx.isClosed || !this.ctx.db.getSession(session.id)) return;
    const existing = new Map(this.ctx.db.listArtifacts(session.id).map(a => [a.path_or_ref, a]));
    const pairs = out.stdout.split('\0');
    for (let i = 0; i + 1 < pairs.length; i += 2) {
      const file = pairs[i].slice(3);
      if (!isSafeRelativePath(file) || file.includes('\\')) continue;
      const ref = root + '/' + file;
      const stamp = pairs[i + 1];
      if (existing.get(ref)?.meta.output_stamp === stamp && this.ctx.db.artifactFile(session.id, existing.get(ref)!.id)) continue;
      const artifact = this.ctx.db.recordFileArtifact(session, ref, 'file_create', { preview_ref: ref, output_stamp: stamp });
      this.ctx.db.bindArtifactFile(artifact, root, file);
      this.ctx.sse.broadcast({ type: 'artifact', data: artifact });
    }
  }
}
