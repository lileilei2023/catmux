import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { ATTACHMENT_MAX_BYTES, isPastedName, type RemoteHost } from '@relay/shared';
import { buildSshBaseArgs, formatSshDestination, shellQuote } from '../runners/remote/ssh-control.js';
import type { RouteContext } from './context.js';

function uploadSSH(ctx: RouteContext, host: RemoteHost, name: string, bytes: Buffer) {
  const opts = ctx.remoteSshOpts;
  const args = buildSshBaseArgs(host, { ...opts, interactivePty: false, batchMode: true });
  const script = [
    'set -e', 'umask 077', 'dir=$(mktemp -d /tmp/relay-upload.XXXXXXXXXX)',
    'dest="$dir/"' + shellQuote(name), 'cat > "$dest"',
    `[ "$(wc -c < "$dest" | tr -d ' ')" = "${bytes.length}" ]`,
    'printf "\\n%s\\n" "$dest"',
  ].join('; ');
  return new Promise<string>((resolve, reject) => {
    const child = execFile(opts?.sshBinary ?? 'ssh', [...args, '-T', formatSshDestination(host), script],
      { timeout: 60000, maxBuffer: 65536 }, (err, out) => {
        const path = out.trim().split('\n').at(-1);
        if (err || !path?.startsWith('/tmp/relay-upload.') || !path.endsWith('/' + name)) {
          reject(new Error('SSH 上传失败'));
        } else resolve(path);
      });
    child.stdin?.on('error', reject);
    child.stdin?.end(bytes);
  });
}

/** What the chat shows again later: pictures, and long texts that were pasted. */
const keptType = (name: string): string | undefined =>
  isPastedName(name) ? 'text/plain; charset=utf-8' : IMAGE_TYPES[name.split('.').pop()!.toLowerCase()];

const IMAGE_TYPES: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
};

export function registerAttachmentRoutes(app: FastifyInstance, ctx: RouteContext) {
  // The agent reads its copy in /tmp on the executor; this one is for thumbnails.
  const dbPath = ctx.db.dbPath;
  const store = dbPath.includes(':memory:')
    ? join(tmpdir(), 'relay-attachments-' + process.pid) : join(dirname(resolve(dbPath)), 'attachments');
  const keep = async (path: string, bytes: Buffer) => {
    const type = keptType(basename(path));
    if (!type) return;
    try {
      const dir = join(store, basename(dirname(path)));
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await writeFile(join(dir, basename(path)), bytes, { mode: 0o600 });
    } catch { /* a missing thumbnail must not fail the upload */ }
  };
  const limit = ATTACHMENT_MAX_BYTES;
  app.addContentTypeParser('application/octet-stream', { parseAs: 'buffer', bodyLimit: limit },
    (_req, body, done) => done(null, body));
  app.post<{ Body: Buffer; Querystring: { name: string; host?: string } }>(
    '/api/attachments', { bodyLimit: limit }, async (req, reply) => {
      if (!Buffer.isBuffer(req.body) || typeof req.query.name !== 'string') {
        return reply.code(400).send({ error: '需要文件和文件名' });
      }
      const name = req.query.name.normalize().replace(/[^\p{L}\p{N}._-]/gu, '_').replace(/^[-.]+/, '');
      if (!name || Buffer.byteLength(name) > 240) return reply.code(400).send({ error: '文件名无效或过长' });
      const host = req.query.host ? ctx.db.getRemoteHost(req.query.host) : null;
      if (req.query.host && !host) return reply.code(404).send({ error: '执行器不存在，请重新选择' });
      try {
        if (host) {
          const path = await uploadSSH(ctx, host, name, req.body);
          await keep(path, req.body);
          return { path };
        }
        const path = join(await mkdtemp(join(tmpdir(), 'relay-upload-')), name);
        await writeFile(path, req.body, { flag: 'wx', mode: 0o600 });
        await keep(path, req.body);
        return { path };
      } catch {
        return reply.code(502).send({ error: host ? '上传到 SSH 执行器失败，请检查连接后重试' : '无法保存附件' });
      }
    },
  );

  app.get<{ Params: { token: string; name: string } }>('/api/attachments/:token/:name', async (req, reply) => {
    const { token, name } = req.params;
    const type = keptType(name);
    if (!type || !/^relay-upload[.-][\w-]+$/.test(token) || /[\\/\0]/.test(name) || name.startsWith('.')) {
      return reply.code(404).send({ error: '附件不存在' });
    }
    try {
      const bytes = await readFile(join(store, token, name));
      return reply.header('Content-Type', type).header('X-Content-Type-Options', 'nosniff')
        .header('Cache-Control', 'private, max-age=86400').send(bytes);
    } catch {
      return reply.code(404).send({ error: '附件不存在' });
    }
  });
}
