import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { StartSessionInput } from '@relay/shared';
import { expect, it } from 'vitest';
import { createRelayApp } from '../app.js';
import { MockRunner } from '../runners/mock.js';

const execFileFn = (_: string, args: string[]) => new Promise<{ stdout: Buffer; stderr: Buffer; exitCode: number }>(resolve =>
  execFile('/bin/sh', ['-c', args.at(-1)!], { encoding: 'buffer' }, (err, stdout, stderr) =>
    resolve({ stdout, stderr, exitCode: err ? 1 : 0 })));

it.each([['claude', false], ['codex', true]] as const)('allocates %s a separate executor directory (SSH=%s)', async (agent, remote) => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-output-'));
  const started: StartSessionInput[] = [];
  class Runner extends MockRunner {
    override start(...args: Parameters<MockRunner['start']>) {
      started.push(args[0]);
      return super.start(...args);
    }
  }
  mkdirSync(join(dir, 'work'));
  const app = await createRelayApp({
    dbPath: join(dir, '.relay-data', 'relay.sqlite'), seedDefaultProject: false, startCron: false, autoRegisterApiSdk: false,
    runners: { native: new Runner() }, remoteRunner: new Runner(),
    remoteSshOpts: { execFileFn, controlDir: join(dir, 'ctl') },
    env: { RELAY_STATE_DIR: join(dir, 'executor') },
  });
  try {
    const device = remote ? app.db.createRemoteHost({ name: 'executor', host: 'example.test', username: 'u' }) : null;
    const project = app.db.createProject({ name: 'p', cwd: join(dir, 'work'), remote_host_id: device?.id });
    const open = () => app.app.inject({ method: 'POST', url: '/api/sessions', payload: { project_id: project.id, runner_mode: 'native', agent_cli: agent } });
    const first = await open();
    expect(first.statusCode).toBe(201);
    expect((await open()).statusCode).toBe(201);
    const id = first.json().session.id;
    const root = started[0].relayOut!;
    expect(root).toContain(remote ? '/executor/out/' : '/.relay-data/out/');
    expect(root).not.toBe(started[1].relayOut);
    expect(existsSync(root)).toBe(true);
    mkdirSync(join(root, 'sub'));
    writeFileSync(join(root, 'sub', 'guide.html'), '<h1>Guide</h1>');
    writeFileSync(join(root, 'notes'), 'output without suffix');
    const base = '/api/sessions/' + id;
    const list = () => app.app.inject({ url: base + '/artifacts' });
    const artifacts = (await list()).json().artifacts;
    expect(artifacts.map((a: { path_or_ref: string }) => a.path_or_ref).sort()).toEqual([root + '/notes', root + '/sub/guide.html']);
    expect((await list()).json().artifacts).toEqual(artifacts);
    const file = (await app.app.inject({ url: base + '/artifact-file/' + artifacts[0].id })).json();
    expect((await app.app.inject({ url: file.raw_url })).body).toMatch(/Guide|without suffix/);
    expect((await app.app.inject({ method: 'PATCH', url: base, payload: { archived: true } })).statusCode).toBe(200);
    expect((await list()).json().artifacts).toEqual(artifacts);
    expect((await app.app.inject({ method: 'DELETE', url: base })).statusCode).toBe(200);
    expect((await app.app.inject({ url: file.raw_url })).statusCode).toBe(404);
    expect(existsSync(root)).toBe(true);
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
