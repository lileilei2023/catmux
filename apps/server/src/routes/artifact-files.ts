import path from 'node:path';
import { fileReferences, type Session } from '@relay/shared';
import { isSafeRelativePath } from '../git/index.js';
import { shellQuote, shellQuoteRemotePath } from '../runners/remote/index.js';
import type { ShellExec } from '../runners/tmux.js';
import { plainExec } from '../runners/transcript-files.js';
import type { RouteContext } from './context.js';

export function executor(ctx: RouteContext, session: Pick<Session, 'remote_host_id'>): ShellExec | null {
  const host = session.remote_host_id ? ctx.db.getRemoteHost(session.remote_host_id) : null;
  return session.remote_host_id && !host ? null : plainExec(host, { ...ctx.remoteSshOpts, connectTimeoutSec: ctx.remoteSshOpts?.connectTimeoutSec ?? 2 });
}

/** Resolve directory aliases such as macOS /tmp, but never a symlink at the file itself. */
export async function locateFile(exec: ShellExec, root: string, file: string, trustedRoot = false): Promise<{ root: string; file: string } | null> {
  if (!isSafeRelativePath(file) || file.includes('\\')) return null;
  const guarded = fileGuards(file);
  const result = await exec(`cd ${shellQuoteRemotePath(root)} && ${guarded} && test -f ${shellQuote('./' + file)} && pwd -P`, { timeoutMs: 5000 });
  const canonical = result.stdout.replace(/\r?\n$/, '');
  return result.exitCode === 0 && canonical.startsWith('/') && (canonical === '/' || (trustedRoot ? canonical === root : isSafeRelativePath(canonical.slice(1))))
    ? { root: canonical, file } : null;
}

export function fileGuards(file: string): string {
  return file.split('/').map((_, i, parts) => `test ! -L ${shellQuote('./' + parts.slice(0, i + 1).join('/'))}`).join(' && ');
}

export async function registerReplyFiles(ctx: RouteContext, session: Session, text: string | string[]): Promise<void> {
  const refs = (Array.isArray(text) ? text : fileReferences(text)).slice(0, 32);
  if (!refs.length || ctx.isClosed) return;
  const current = ctx.db.getSession(session.id);
  const exec = current && executor(ctx, current);
  if (!current || !exec) return;
  const work = ctx.withWorkRoot(current);
  await Promise.all(refs.map(async (ref) => {
    const absolute = ref.startsWith('/') || ref.startsWith('~/');
    if (absolute && !isSafeRelativePath(ref.replace(/^~?\//, ''))) return;
    const workspace = [work.cwd, current.cwd].find(cwd => ref.startsWith(cwd.replace(/\/$/, '') + '/'));
    const output = ctx.outputFiles.known(current.id);
    if (output && ref.startsWith(output + '/')) return; // The dedicated directory scan records it once.
    const file = (workspace ? ref.slice(workspace.replace(/\/$/, '').length + 1) : !absolute ? ref.replace(/^\.\//, '') : path.posix.basename(ref));
    const root = workspace ?? (absolute ? path.posix.dirname(ref) : work.cwd);
    const located = await locateFile(exec, root, file);
    if (!located || ctx.isClosed || !ctx.db.getSession(session.id)) return;
    const external = absolute && !workspace;
    const artifact = ctx.db.recordFileArtifact(current, external || (workspace && workspace !== work.cwd) ? ref : file,
      'file_create', { ...(external ? { preview_ref: ref } : {}) });
    if (external) ctx.db.bindArtifactFile(artifact, located.root, located.file);
    ctx.sse.broadcast({ type: 'artifact', data: artifact });
  }));
}
