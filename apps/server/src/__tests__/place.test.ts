// Saidone moved to another machine and back: real processes, a real copy of this
// build, and an ssh that runs everything here in a home of its own.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { ORIGIN_HOST_ID, type PlaceInfo } from '@relay/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { refuseRequest, servePage } from '../app.js';
import { RelayDatabase } from '../db/database.js';
import { startServer } from '../index.js';
import { ROOT, describeBundle } from '../place/bundle.js';
import { copySwapped, countRows, originHost } from '../place/data.js';
import { Place } from '../place/index.js';
import { readPlace, writePlace } from '../place/state.js';

const built = fs.existsSync(path.join(ROOT, 'apps/server/dist/index.js')) && fs.existsSync(path.join(ROOT, 'apps/web/dist/index.html'));
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (ok: () => boolean | Promise<boolean>, ms = 60_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await pause(100)) if (await ok()) return;
  throw new Error('waited in vain');
};

let dir = '';
let far = '';
let port = 0;
let place: Place;
const dbPath = () => path.join(dir, 'data', 'relay.sqlite');
const farDir = () => path.join(far, '.saidone/resident');
const farPid = () => { try { return Number(fs.readFileSync(path.join(farDir(), 'node.pid'), 'utf8')); } catch { return 0; } };
const alive = (pid: number) => { try { process.kill(pid, 0); return pid > 0; } catch { return false; } };

interface Reply { status: number; type: string; body: string; json: any }
const ask = (method: string, url: string, body?: object, headers: Record<string, string> = {}) => new Promise<Reply>((resolve, reject) => {
  const req = http.request({ host: '127.0.0.1', port, path: url, method, agent: false, headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...headers } }, (res) => {
    let text = '';
    res.setEncoding('utf8').on('data', (d: string) => { text += d; }).on('end', () => {
      let json: any = null; try { json = JSON.parse(text); } catch { /* a page */ }
      resolve({ status: res.statusCode!, type: String(res.headers['content-type']), body: text, json });
    });
  });
  req.on('error', reject);
  req.end(body ? JSON.stringify(body) : undefined);
});
const info = async (): Promise<PlaceInfo> => (await ask('GET', '/api/place')).json;
const settled = async (): Promise<PlaceInfo> => {
  await until(async () => (await info().catch(() => null))?.move?.done === true, 90_000);
  return info();
};
const open = (over: object = {}) => new Place({
  dbPath: dbPath(), port, env: {}, ssh: { sshBinary: path.join(dir, 'ssh'), controlDir: path.join(dir, 'c') },
  serve: (p) => startServer({ dbPath: dbPath(), port, place: p, useMockNative: true, startCron: false, env: { RELAY_STATE_DIR: path.join(dir, 'state'), RELAY_TMUX: '0' }, remoteSshOpts: { sshBinary: path.join(dir, 'ssh'), controlDir: path.join(dir, 'c') } }),
  page: servePage, refused: refuseRequest, targetEnv: { RELAY_USE_MOCK_RUNNER: '1', RELAY_TMUX: '0' }, quietMs: 1500, ...over,
});

beforeAll(async () => {
  dir = fs.realpathSync(fs.mkdtempSync('/tmp/sd-place-'));
  far = path.join(dir, 'far');
  for (const d of ['far', 'data', 'state']) fs.mkdirSync(path.join(dir, d));
  const probe = net.createServer();
  port = await new Promise<number>((r) => { probe.listen(0, '127.0.0.1', () => r((probe.address() as net.AddressInfo).port)); });
  await new Promise((r) => { probe.close(r); });
  fs.writeFileSync(path.join(dir, 'bridge.mjs'), `import net from 'node:net';
const [, , spec] = process.argv; const [file, , port] = spec.split(':');
net.createServer((a) => { const b = net.connect(Number(port), '127.0.0.1'); a.pipe(b).pipe(a); a.on('error', () => b.destroy()); b.on('error', () => a.destroy()); }).listen(file);\n`);
  fs.writeFileSync(path.join(dir, 'ssh'), `#!/bin/sh
[ -f '${dir}/offline' ] && { echo 'ssh: connect to host far port 22: No route to host' >&2; exit 255; }
L=; while [ $# -gt 0 ]; do case "$1" in
  -L) L=$2; shift 2;; -O) exit 1;; -o|-p|-i|-J|-R) shift 2;; -*) shift;; *) break;; esac; done
[ -n "$L" ] && exec '${process.execPath}' '${dir}/bridge.mjs' "$L"
shift
HOME='${far}' SHELL=/bin/sh; export HOME SHELL; cd "$HOME"; exec /bin/sh -c "$*"\n`);
  fs.chmodSync(path.join(dir, 'ssh'), 0o755);
});

afterAll(async () => {
  await place?.close().catch(() => {});
  fs.rmSync(path.join(dir, 'offline'), { force: true });
  try { fs.writeFileSync(path.join(farDir(), 'stop'), ''); } catch { /* never got there */ }
  const pid = farPid();
  if (pid > 1 && alive(pid)) process.kill(pid, 'SIGKILL');
  await pause(300);
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('the machines trade places in the data', () => {
  it('and trade back without a trace', () => {
    const file = path.join(dir, 'swap.sqlite');
    const db = new RelayDatabase(file);
    const far1 = db.createRemoteHost({ name: 'mini', host: 'mini', username: 'me' });
    const other = db.createRemoteHost({ name: 'gpu', host: 'gpu', username: 'me' });
    const at = (id: string | null, name: string) => {
      const p = db.createProject({ name, cwd: `/${name}`, remote_host_id: id });
      const s = db.createSession({ project_id: p.id, runner_mode: 'native', title: name, cwd: p.cwd, remote_host_id: id });
      const a = db.createArtifact({ session_id: s.id, kind: 'file_create', path_or_ref: '/x', meta: { remoteHostId: id } } as never);
      return { p: p.id, s: s.id, a: a.id };
    };
    const rows = { far: at(far1.id, 'a'), here: at(null, 'b'), other: at(other.id, 'c') };
    db.close();
    const where = (f: string) => {
      const d = new RelayDatabase(f);
      const out = Object.fromEntries(Object.entries(rows).map(([k, r]) => [k, [d.getProject(r.p)!.remote_host_id ?? null, d.getSession(r.s)!.remote_host_id ?? null,
        d.listArtifacts(r.s)[0].meta.remoteHostId ?? null]]));
      const hosts = d.listRemoteHosts().map((h) => h.id).sort();
      d.close();
      return { ...out, hosts };
    };
    const before = where(file);
    copySwapped(file, `${file}.1`, { becomesLocal: far1.id, localBecomes: originHost('Air', 'me') });
    expect(where(`${file}.1`)).toEqual({
      far: [null, null, null], here: [ORIGIN_HOST_ID, ORIGIN_HOST_ID, ORIGIN_HOST_ID], other: [other.id, other.id, other.id], hosts: [other.id, ORIGIN_HOST_ID].sort(),
    });
    copySwapped(`${file}.1`, `${file}.2`, { becomesLocal: ORIGIN_HOST_ID, localBecomes: far1 });
    expect(where(`${file}.2`)).toEqual(before);
    expect(countRows(`${file}.2`)).toEqual(countRows(file));
  });
  it('refuses a place.json it cannot read instead of running twice', () => {
    fs.mkdirSync(path.join(dir, 'bad'));
    fs.writeFileSync(path.join(dir, 'bad/place.json'), '{"mode":');
    expect(() => readPlace(path.join(dir, 'bad/relay.sqlite'))).toThrow();
  });
});

describe.skipIf(!built)('moving there and back', () => {
  let host = '';
  let chat = '';

  it('names the build by its content', () => {
    expect(describeBundle()).toEqual(describeBundle());
  });

  it('starts here, as before', async () => {
    place = open();
    await place.start();
    const { db } = place.here!;
    host = db.createRemoteHost({ name: 'mini', host: 'mini', username: 'me' }).id;
    const project = db.createProject({ name: 'there', cwd: '/srv/there', remote_host_id: host });
    chat = db.createSession({ project_id: project.id, runner_mode: 'native', title: '聊天', cwd: '/srv/there', remote_host_id: host, status: 'idle' } as never).id;
    db.appendEvent({ session_id: chat, kind: 'user', payload: { text: '你好' } });
    fs.mkdirSync(path.join(dir, 'data/attachments/relay-upload-1'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'data/attachments/relay-upload-1/a.png'), 'png');
    expect(await info()).toMatchObject({ mode: 'light', device: null, move: null, can_move: true });
    const check = await ask('POST', '/api/place/check', { host_id: host });
    expect(check.json.checks.filter((c: { state: string }) => c.state === 'stop')).toEqual([]);
  }, 60_000);

  it('does not go while a merge is under way, and stays usable', async () => {
    const { db } = place.here!;
    db.db.prepare("INSERT INTO runs (id, project_id, kind, block, title, status, started_at) VALUES ('r1', 'p', 'step', 'merge', 'm', 'running', 1)").run();
    expect((await ask('POST', '/api/place/move', { to: 'resident', host_id: host })).status).toBe(202);
    expect((await ask('POST', '/api/place/move', { to: 'resident', host_id: host })).status).toBe(409);
    const after = await settled();
    expect(after).toMatchObject({ mode: 'light', move: { done: true, error: expect.stringContaining('没有切换') } });
    expect((await ask('GET', '/api/sessions')).body).toContain(chat);
    place.here!.db.db.prepare("DELETE FROM runs WHERE id = 'r1'").run();
  }, 90_000);

  it('goes there with everything, at the same address', async () => {
    await ask('POST', '/api/place/move', { to: 'resident', host_id: host });
    const after = await settled();
    expect(after.move?.error).toBeNull();
    expect(after).toMatchObject({ mode: 'resident', device: { id: host, name: 'mini' } });
    await until(async () => (await info()).link?.up === true);
    expect(place.here).toBeNull();
    expect(alive(farPid())).toBe(true);
    expect((await ask('GET', '/api/sessions')).body).toContain('聊天');
    expect((await ask('GET', `/api/sessions/${chat}/events`)).body).toContain('你好');
    expect((await ask('GET', '/api/projects')).body).not.toContain(host);
    expect((await ask('GET', '/api/attachments/relay-upload-1/a.png')).body).toBe('png');
    expect((await ask('GET', '/')).type).toContain('text/html');
    expect((await ask('GET', '/api/place', undefined, { origin: 'https://evil.example' })).status).toBe(403);
    expect((await ask('GET', '/api/projects', undefined, { host: 'evil.example' })).status).toBe(403);
  }, 120_000);

  it('passes the event stream on as it comes', async () => {
    const first = await new Promise<string>((resolve, reject) => {
      const req = http.get({ host: '127.0.0.1', port, path: '/api/stream', agent: false }, (res) => { res.once('data', (d: Buffer) => { resolve(d.toString()); req.destroy(); }); });
      req.on('error', reject);
      setTimeout(() => reject(new Error('nothing came')), 20_000).unref();
    });
    expect(first.length).toBeGreaterThan(0);
  }, 30_000);

  it('goes on there when this computer is away, and is found again', async () => {
    const pid = farPid();
    await place.close();
    expect(alive(pid)).toBe(true);
    place = open();
    await place.start();
    await until(async () => (await info()).link?.up === true);
    expect(farPid()).toBe(pid);
  }, 60_000);

  it('comes up again when it ends there', async () => {
    const pid = farPid();
    // 0 would mean this very test and everything around it.
    expect(pid).toBeGreaterThan(1);
    process.kill(pid, 'SIGKILL');
    await until(async () => farPid() !== pid && alive(farPid()) && (await ask('GET', '/api/projects')).status === 200, 40_000);
  }, 60_000);

  it('says so when it cannot be reached, and does not start a second one', async () => {
    fs.writeFileSync(path.join(dir, 'offline'), '');
    await place.close();
    place = open();
    await place.start();
    await until(async () => /No route/.test((await info()).link?.note ?? ''));
    const no = await ask('GET', '/api/projects');
    expect(no.status).toBe(503);
    expect(no.json.error).toContain('连不上「mini」');
    expect((await ask('GET', '/api/health')).json.ok).toBe(true);
    expect((await ask('POST', '/api/place/move', { to: 'light' })).status).toBe(409);
    expect(place.here).toBeNull();
    fs.rmSync(path.join(dir, 'offline'));
    await until(async () => (await info()).link?.up === true);
  }, 60_000);

  it('brings the one there to the same version', async () => {
    await place.close();
    const pid = farPid();
    fs.renameSync(path.join(farDir(), `app-${describeBundle().version}`), path.join(farDir(), 'app-000000000000'));
    fs.rmSync(path.join(farDir(), 'app'));
    fs.symlinkSync('app-000000000000', path.join(farDir(), 'app'));
    place = open();
    await place.start();
    await until(async () => (await info()).link?.up === true);
    expect(fs.readlinkSync(path.join(farDir(), 'app'))).toBe(`app-${describeBundle().version}`);
    expect(farPid()).not.toBe(pid);
  }, 90_000);

  it('comes back with what happened meanwhile', async () => {
    const made = await ask('POST', '/api/projects', { name: 'new there', cwd: farDir() });
    expect(made.status).toBeLessThan(300);
    const pid = farPid();
    await ask('POST', '/api/place/move', { to: 'light' });
    const after = await settled();
    expect(after.move?.error).toBeNull();
    expect(after).toMatchObject({ mode: 'light', device: null });
    expect(alive(pid)).toBe(false);
    const { db } = place.here!;
    expect(db.getSession(chat)?.remote_host_id).toBe(host);
    expect(db.listProjects().find((p) => p.name === 'new there')?.remote_host_id).toBe(host);
    expect(db.listRemoteHosts().map((h) => h.id)).toEqual([host]);
    expect(fs.readdirSync(path.join(dir, 'data')).some((f) => f.startsWith('before-return-'))).toBe(true);
  }, 90_000);

  it('settles a switch that was cut off after it began to start there', async () => {
    const target = place.here!.db.getRemoteHost(host)!;
    await place.close();
    execFileSync('/bin/sh', ['-c', `cd '${farDir()}' && rm -f stop && RELAY_PORT=${port + 1} RELAY_DB_PATH="$PWD/data/relay.sqlite" SAIDONE_RESIDENT=1 RELAY_USE_MOCK_RUNNER=1 RELAY_TMUX=0 HOME='${far}' nohup sh "$PWD/run.sh" </dev/null >/dev/null 2>&1 &`], { stdio: 'ignore' });
    await until(() => alive(farPid()));
    const pid = farPid();
    writePlace(dbPath(), { mode: 'light', target, port: port + 1, starting: true });
    place = open();
    await place.start();
    await until(() => place.here !== null, 60_000);
    expect(alive(pid)).toBe(false);
    expect(readPlace(dbPath())).toEqual({ mode: 'light' });
  }, 90_000);

  it('stays here when the other one does not start', async () => {
    await place.close();
    place = open({ targetEnv: { NODE_OPTIONS: '--no-such-option' } });
    await place.start();
    await ask('POST', '/api/place/move', { to: 'resident', host_id: host });
    const after = await settled();
    expect(after).toMatchObject({ mode: 'light', move: { error: expect.stringContaining('没有切换') } });
    expect((await ask('GET', '/api/sessions')).body).toContain(chat);
    expect(alive(farPid())).toBe(false);
  }, 120_000);
});
