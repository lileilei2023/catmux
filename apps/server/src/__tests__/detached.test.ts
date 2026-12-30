import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { clearDetached, hostExec, readDetached, startDetached, stopDetached } from '../runners/detached.js';

const home = realpathSync(mkdtempSync(join(tmpdir(), 'relay-jobs-')));
const shell = process.env.SHELL;
const exec = hostExec(null);
const id = (name: string) => `t${process.pid}-${name}`;

// A login shell would read the real profile; tests need only sh and a private HOME.
beforeAll(() => { vi.stubEnv('HOME', home); process.env.SHELL = '/bin/sh'; });
afterAll(() => { vi.unstubAllEnvs(); process.env.SHELL = shell; rmSync(home, { recursive: true, force: true }); });

async function finished(job: string) {
  return vi.waitFor(async () => {
    const s = await readDetached(exec, job);
    expect(s.state).not.toBe('running');
    return s;
  }, { timeout: 10_000, interval: 150 });
}

it('keeps the output and exit code, and never runs the same id twice', async () => {
  const job = { id: id('once'), cwd: home, command: `echo "it's 中文"; cat; echo x >> count; exit 3`, stdin: 'from stdin $HOME\n' };
  expect(await startDetached(exec, job)).toBe(true);
  const s = await finished(job.id);
  expect(s).toMatchObject({ state: 'exited', exitCode: 3, output: "it's 中文\nfrom stdin $HOME\n" });
  expect(await startDetached(exec, job)).toBe(false);
  expect((await exec(`wc -l < '${home}/count'`)).stdout.trim()).toBe('1');
  expect((await readDetached(exec, job.id, s.next)).output).toBe('');
  await clearDetached(exec, job.id);
  expect((await readDetached(exec, job.id)).state).toBe('unknown');
}, 20_000);

it('stops a running command together with its children', async () => {
  const job = { id: id('stop'), cwd: home, command: 'sleep 60 & echo $! > child; wait' };
  await startDetached(exec, job);
  await vi.waitFor(async () => expect((await exec(`cat '${home}/child'`)).exitCode).toBe(0), { timeout: 5000 });
  expect((await readDetached(exec, job.id)).state).toBe('running');
  await stopDetached(exec, job.id);
  expect((await finished(job.id)).exitCode).toBe(143);
  expect((await exec(`kill -0 $(cat '${home}/child')`)).exitCode).not.toBe(0);
}, 20_000);
