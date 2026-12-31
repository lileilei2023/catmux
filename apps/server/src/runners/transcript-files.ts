// Reads log files on the executor by byte offset, through one POSIX sh command.

import { execFile } from 'node:child_process';
import type { RemoteHost } from '@relay/shared';
import type { HostExec } from './detached.js';
import { execRemoteCommand, shellQuote, type ExecRemoteCommandOptions } from './remote/ssh-control.js';

/**
 * Like hostExec, but without the login profile, which is too slow to load every
 * few seconds. Only the standard tools are on the PATH.
 */
export function plainExec(host: RemoteHost | null, ssh?: ExecRemoteCommandOptions): HostExec {
  const maxBuffer = 64 * 1024 * 1024;
  if (host) {
    return async (script, opts) => {
      const res = await execRemoteCommand(host, `exec /bin/sh -c ${shellQuote(script)}`, { ...ssh, maxBuffer, timeoutMs: opts?.timeoutMs ?? 20_000 });
      return { exitCode: res.exitCode, stdout: res.stdout, stderr: res.stderr };
    };
  }
  return (script, opts) => new Promise((resolve) => {
    execFile('/bin/sh', ['-c', script], { timeout: opts?.timeoutMs ?? 20_000, maxBuffer }, (err, stdout, stderr) => resolve({
      exitCode: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout, stderr: stderr || (err?.message ?? ''),
    }));
  });
}

/**
 * Shell function `lines FILE OFFSET [LENGTH]` (or another name): prints the
 * complete JSON lines after OFFSET (and within LENGTH bytes) whose type is
 * wanted, or that match one of `alsoMatch`, then "@E <bytes
 * read>". Transcripts are mostly request snapshots, which never leave the
 * executor this way. The appended "." marks a line still being written: the
 * last record is always left for later.
 */
export function linesFunction(types: string[], maxBytes: number, name = 'lines', alsoMatch: string[] = []): string {
  const wanted = [`"type": *"(${types.join('|')})"`, ...alsoMatch].join('|');
  return `${name}() { tail -c +$(($2+1)) "$1" | { if [ -n "$3" ]; then head -c "$3"; else cat; fi; printf .; } | LC_ALL=C awk -v max=${maxBytes} '
NR > 1 { n += length(line) + 1
  if (line ~ /${wanted}/) { print line; out += length(line); if (out > max) exit } }
{ line = $0 }
END { print "@E " n + 0 }'; }`;
}

/** A path from the database as one shell word; "~/" means the executor's home. */
export function pathWord(file: string): string {
  return file.startsWith('~/') ? `"$HOME"/${shellQuote(file.slice(2))}` : shellQuote(file);
}
