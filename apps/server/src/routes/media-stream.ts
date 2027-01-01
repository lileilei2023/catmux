import { spawn } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { Readable } from 'node:stream';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { RemoteHost } from '@relay/shared';
import { buildSshBaseArgs, execRemoteCommand, formatSshDestination, shellQuote, shellQuoteRemotePath } from '../runners/remote/ssh-control.js';
import { fileGuards } from './artifact-files.js';
import type { RouteContext } from './context.js';

export function byteRange(value: string | undefined, size: number): { start: number; end: number } | null {
  if (value === undefined) return { start: 0, end: size - 1 };
  const m = /^bytes=(\d*)-(\d*)$/.exec(value);
  if (!m || (!m[1] && !m[2]) || size === 0) return null;
  const start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]));
  const end = m[1] && m[2] ? Math.min(size - 1, Number(m[2])) : size - 1;
  return Number.isSafeInteger(start) && Number.isSafeInteger(end) && start <= end ? { start, end } : null;
}

export function remoteFileGuard(cwd: string, file: string): string {
  return `cd ${shellQuoteRemotePath(cwd)} && ${fileGuards(file)} && test -f ${shellQuote('./' + file)}`;
}

export async function remoteSize(ctx: RouteContext, host: RemoteHost, cwd: string, file: string): Promise<number> {
  const target = shellQuote('./' + file);
  const res = await execRemoteCommand(host, `${remoteFileGuard(cwd, file)} && (stat -f %z ${target} 2>/dev/null || stat -c %s -- ${target})`, ctx.remoteSshOpts);
  const size = /^\d+$/.test(res.stdout.trim()) ? Number(res.stdout.trim()) : NaN;
  if (res.exitCode !== 0 || !Number.isSafeInteger(size)) throw new Error('File not found: ' + file);
  return size;
}

export async function streamMedia(ctx: RouteContext, req: FastifyRequest, reply: FastifyReply, input: {
  host?: RemoteHost; cwd: string; file: string; localPath?: string; size: number; type: string; download: boolean;
}) {
  const { host, cwd, file, localPath, size } = input;
  const range = byteRange(req.headers.range, size);
  reply.header('Accept-Ranges', 'bytes');
  if (!range) return reply.header('Content-Range', 'bytes */' + size).code(416).send();
  const { start, end } = range;
  const length = Math.max(0, end - start + 1);
  if (req.headers.range) reply.code(206).header('Content-Range', `bytes ${start}-${end}/${size}`);
  if (input.download) {
    const name = encodeURIComponent(file.split('/').at(-1)!).replace(/['()*]/g, char => '%' + char.charCodeAt(0).toString(16));
    reply.header('Content-Disposition', "attachment; filename*=UTF-8''" + name);
  }
  reply.type(input.type).header('Content-Length', length);
  if (req.method === 'HEAD') {
    // Fastify's empty reply resets Content-Length to zero. No content is read.
    for (const [name, value] of Object.entries(reply.getHeaders())) if (value !== undefined) reply.raw.setHeader(name, value);
    reply.raw.writeHead(reply.statusCode);
    reply.hijack();
    reply.raw.end();
    return reply;
  }
  if (length === 0) return reply.send();
  if (!host) return reply.send(createReadStream(localPath!, { start, end }));
  const opts = ctx.remoteSshOpts;
  // tail seeks on regular files; head bounds the pipe and closes it once the range is sent.
  const target = shellQuote('./' + file);
  const script = `${remoteFileGuard(cwd, file)} && tail -c +${start + 1} ${target} | head -c ${length}`;
  if (opts?.execFileFn) {
    // Injected transports are used by tests; mirror the stream in bounded chunks.
    return reply.send(Readable.from((async function* () {
      for (let at = start; at <= end; at += 256 * 1024) {
        const n = Math.min(256 * 1024, end - at + 1);
        const part = await execRemoteCommand(host, `${remoteFileGuard(cwd, file)} && tail -c +${at + 1} ${target} | head -c ${n}`, opts);
        if (part.exitCode !== 0 || part.stdoutBuffer.length !== n) throw new Error('SSH media transfer ended');
        yield part.stdoutBuffer;
      }
    })()));
  }
  const args = buildSshBaseArgs(host, { ...opts, interactivePty: false, batchMode: true });
  const child = spawn(opts?.sshBinary ?? 'ssh', [...args, '-T', formatSshDestination(host), script],
    { stdio: ['ignore', 'pipe', 'ignore'], env: opts?.env ? { ...process.env, ...opts.env } : undefined });
  child.on('error', err => child.stdout.destroy(err));
  child.on('close', code => { if (code && !child.stdout.destroyed) child.stdout.destroy(new Error('SSH media transfer ended')); });
  reply.raw.once('close', () => { if (child.exitCode === null) child.kill(); });
  return reply.send(child.stdout);
}
