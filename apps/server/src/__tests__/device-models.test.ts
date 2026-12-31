// The models Codex offers on a device: read there, fitted before a start, never more than names.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { AgentModels, CreateSessionResponse, DeviceModels, RemoteHost, Session, StartSessionInput } from '@relay/shared';
import { requestCostUsd } from '../usage/pricing.js';
import { createRelayApp, type RelayAppHandle } from '../app.js';
import { buildNativeAgentInvocation, createNativeCliObserverRunner } from '../runners/native/index.js';
import { buildRemoteAgentCliCommand } from '../runners/remote/index.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const savedEnv = { ...process.env };
let home = '';
let work = '';
let app: RelayAppHandle;

const SECRET = 'sk-not-a-real-key';
const ADDRESS = 'https://models.example.invalid/v1';
const levels = (...efforts: string[]) => efforts.map((effort) => ({ effort, description: 'x' }));
const listed = (slug: string, priority: number, efforts: string[], more: Record<string, unknown> = {}) => ({
  slug, display_name: slug, description: `Served from ${ADDRESS}`, visibility: 'list', priority, default_reasoning_level: 'low',
  supported_reasoning_levels: levels(...efforts), base_instructions: 'Long instructions', ...more,
});
const ALL = ['low', 'medium', 'high', 'xhigh', 'max'];
const setModels = (models: unknown[] | string | null) => {
  const file = path.join(home, 'codex-models.json');
  if (models === null) fs.rmSync(file, { force: true });
  else fs.writeFileSync(file, typeof models === 'string' ? models : JSON.stringify({ models }));
};
const setConfig = (text: string) => fs.writeFileSync(path.join(home, '.codex/config.toml'), text);
const CONFIG = `notes = """
model = "not this one"
"""
notify = [
  "say",
]
model = "ark/gpt-6.2-sol" # ${SECRET}
model_reasoning_effort = 'high'
model_provider = "own"
[model_providers.own]
model = "nor this one"
base_url = "${ADDRESS}"
experimental_bearer_token = "${SECRET}"
`;

async function call<T>(method: 'GET' | 'POST' | 'PATCH', url: string, payload?: Record<string, unknown>, code = 200): Promise<T> {
  const res = await app.app.inject({ method, url, payload });
  expect(res.statusCode, res.body).toBe(code);
  return res.json() as T;
}
const codex = async (query = ''): Promise<AgentModels> =>
  (await call<DeviceModels>('GET', `/api/models${query}`)).agents.find((x) => x.agent === 'codex')!;
const ids = (list: AgentModels) => list.models.map((x) => x.id);
const starts = (): string[][] => {
  try {
    return fs.readFileSync(path.join(home, 'fake.log'), 'utf8').split('\n').filter(Boolean).flatMap((l) => (JSON.parse(l) as { start?: string[] }).start ? [(JSON.parse(l) as { start: string[] }).start] : []);
  } catch { return []; }
};
async function started(count: number): Promise<string[]> {
  for (let i = 0; i < 200 && starts().length < count; i++) await new Promise((resolve) => setTimeout(resolve, 40));
  expect(starts()).toHaveLength(count);
  return starts().at(-1)!;
}

beforeAll(() => {
  home = fs.realpathSync(fs.mkdtempSync('/tmp/relay-m-'));
  const bin = path.join(home, 'bin');
  fs.mkdirSync(bin);
  fs.mkdirSync(path.join(home, '.codex'));
  fs.copyFileSync(path.join(here, 'helpers/fake-claude.mjs'), path.join(home, 'fake-claude.mjs'));
  for (const name of ['claude', 'codex']) {
    fs.writeFileSync(path.join(bin, name), `#!/bin/sh\nexec '${process.execPath}' '${home}/fake-claude.mjs' "$@"\n`, { mode: 0o755 });
  }
  fs.writeFileSync(path.join(home, '.profile'), `PATH='${bin}':$PATH\nexport PATH\n`);
  fs.writeFileSync(path.join(home, 'ssh'), `#!/bin/sh\n[ -f '${home}/offline' ] && { echo 'ssh: connect to host box' >&2; exit 255; }\nfor a do last=$a; done\nexec /bin/sh -c "$last"\n`, { mode: 0o755 });
  Object.assign(process.env, { HOME: home, SHELL: '/bin/sh', PATH: `${bin}:${process.env.PATH}` });
  delete process.env.ENV;
  delete process.env.CODEX_HOME;
  expect(execFileSync('/bin/sh', ['-lc', 'command -v codex'], { encoding: 'utf8' }).trim()).toBe(path.join(bin, 'codex'));
});

beforeEach(async () => {
  work = fs.mkdtempSync(path.join(home, 'work-'));
  setConfig(CONFIG);
  setModels([
    listed('ark/gpt-6.2-sol', 2, ALL), listed('ark/gpt-6-astra', 1, ALL), listed('ark/small', 3, ['low', 'medium']),
    listed('ark/review', 4, ALL, { visibility: 'hide' }),
  ]);
  app = await createRelayApp({
    dbPath: ':memory:', seedDefaultProject: false, startCron: false, autoRegisterApiSdk: false, env: { RELAY_TMUX: '0' },
    remoteSshOpts: { sshBinary: path.join(home, 'ssh'), controlDir: path.join(home, 'cm') },
    runners: { native: createNativeCliObserverRunner({ claudeProjectsRoot: path.join(home, '.claude/projects') }) },
  });
});

afterEach(async () => {
  await app.close();
  for (const name of ['fake.log', 'offline']) fs.rmSync(path.join(home, name), { force: true });
});

afterAll(() => {
  for (const key of ['HOME', 'SHELL', 'PATH', 'CODEX_HOME', 'ENV']) {
    if (savedEnv[key] === undefined) delete process.env[key]; else process.env[key] = savedEnv[key];
  }
  fs.rmSync(home, { recursive: true, force: true });
});

const addHost = (): RemoteHost => app.db.createRemoteHost({ name: 'box', host: '127.0.0.1', username: 'me' });

describe.each([['here', false], ['over ssh', true]])('models of a device, %s', (_name, remote) => {
  it('lists what Codex names there, the model in its settings, and nothing else of either', async () => {
    const query = remote ? `?hostId=${addHost().id}` : '';
    const list = await codex(query);
    expect(list).toMatchObject({ detected: true, current: 'ark/gpt-6.2-sol', current_effort: 'high', note: null });
    expect(ids(list)).toEqual(['ark/gpt-6-astra', 'ark/gpt-6.2-sol', 'ark/small', 'ark/review']);
    expect(list.models.map((x) => x.more ?? false)).toEqual([false, false, false, true]);
    expect(list.models[0].efforts).toEqual(ALL);
    expect(list.models[2].efforts).toEqual(['low', 'medium']);
    const { body } = await app.app.inject({ method: 'GET', url: `/api/models${query}` });
    for (const word of [SECRET, ADDRESS, 'instructions', 'example.invalid', 'not this one', 'nor this one']) expect(body).not.toContain(word);
  });

  it('starts Codex with the full name and the effort that the model takes, and refuses what is not there', async () => {
    const project = app.db.createProject({ name: 'p', cwd: work, remote_host_id: remote ? addHost().id : null });
    const create = (extra: Record<string, unknown>, code = 201) =>
      call<CreateSessionResponse & { error: string; code: string }>('POST', '/api/sessions', { project_id: project.id, agent_cli: 'codex', ...extra }, code);
    const { session } = await create({ model: 'gpt-6.2-sol', effort: 'max' });
    expect(session).toMatchObject({ model: 'ark/gpt-6.2-sol', effort: 'max' });
    expect((await started(1)).join(' ')).toContain('--model ark/gpt-6.2-sol -c model_reasoning_effort=max');
    await create({ model: 'ark/small', effort: 'max' });
    expect((await started(2)).join(' ')).toContain('--model ark/small -c model_reasoning_effort=medium');

    const refused = await create({ model: 'gpt-6.3-astra' }, 409);
    expect(refused.code).toBe('MODEL_MISSING');
    expect(refused.error).toContain('gpt-6.3-astra');
    expect(app.db.listSessions()).toHaveLength(2);
    await call('PATCH', `/api/sessions/${session!.id}`, { model: 'gpt-6.3-astra' }, 409);
    expect(app.db.getSession(session!.id)!.model).toBe('ark/gpt-6.2-sol');
    const switched = await call<Session>('PATCH', `/api/sessions/${session!.id}`, { model: 'small' });
    expect(switched).toMatchObject({ model: 'ark/small', effort: 'medium' });

    // Nothing was picked: Codex goes by its own settings.
    await create({});
    expect((await started(3)).join(' ')).not.toMatch(/--model|effort/);
  }, 30_000);
});

describe('models of a device', () => {
  it('keeps the answer until it is asked to look again', async () => {
    const first = await call<DeviceModels>('GET', '/api/models');
    setModels([listed('ark/new', 1, ALL)]);
    setConfig('model = "ark/new"\n');
    expect(await call<DeviceModels>('GET', '/api/models')).toEqual(first);
    const again = await codex('?refresh=1');
    expect(ids(again)).toEqual(['ark/new']);
    expect(again).toMatchObject({ current: 'ark/new', current_effort: null });
    await call('GET', '/api/models?hostId=nope', undefined, 404);
  });

  it('falls back to the built-in list and says why', async () => {
    const seen = async (query = '?refresh=1') => {
      const list = await codex(query);
      expect(list.detected).toBe(false);
      expect(ids(list)).toContain('gpt-6.3-astra');
      return list;
    };
    for (const broken of [null, 'not json', []]) {
      setModels(broken);
      const list = await seen();
      expect(list.note).toContain('没有检测到模型');
      expect(list.note).toContain('没有列出模型');
      // The settings can still be read.
      expect(list.current).toBe('ark/gpt-6.2-sol');
    }
    const host = addHost();
    fs.writeFileSync(path.join(home, 'offline'), '');
    const away = await seen(`?hostId=${host.id}`);
    expect(away.note).toContain('连不上这台设备');
    expect(away.note).not.toContain('ssh');
    const bare = app.db.createRemoteHost({ name: 'bare', host: '127.0.0.1', username: 'me', codex_bin: '/nowhere/codex' });
    fs.rmSync(path.join(home, 'offline'));
    expect((await seen(`?hostId=${bare.id}`)).note).toContain('找不到 Codex');

    const { agents } = await call<DeviceModels>('GET', '/api/models');
    for (const agent of ['claude', 'agy']) {
      expect(agents.find((x) => x.agent === agent)).toMatchObject({ detected: false, note: expect.stringContaining('内置列表') });
    }
  });

  it('does not repeat an old choice that the device no longer has when the chat goes on', async () => {
    const project = app.db.createProject({ name: 'p', cwd: work });
    const chat = app.db.createSession({ project_id: project.id, runner_mode: 'native', agent_cli: 'codex', model: 'gpt-6.3-astra', effort: 'xhigh', title: 't', cwd: work, status: 'idle' });
    await call('POST', `/api/sessions/${chat.id}/messages`, { text: 'go on' });
    expect((await started(1)).join(' ')).not.toContain('--model');
    expect(app.db.getSession(chat.id)!.model).toBeNull();
    const note = app.db.listEvents(chat.id, { limit: 50 }).find((e) => e.payload.code === 'MODEL_NOT_ON_DEVICE');
    expect(note?.payload.message).toContain('gpt-6.3-astra');
  }, 20_000);

  it('passes max only when the model is known to take it', () => {
    const input = { sessionId: 's', cwd: '/w', agentCli: 'codex', model: 'ark/gpt-6.2-sol', effort: 'max' } as StartSessionInput;
    const host = { id: 'h', name: 'h', host: 'box', port: 22, username: 'me', identity_file: null, proxy_jump: null, claude_bin: 'claude' } as RemoteHost;
    for (const [effortChecked, effort] of [[true, 'max'], [undefined, 'xhigh']] as const) {
      expect(buildNativeAgentInvocation({ ...input, effortChecked }, 'x').args).toEqual(['--model', 'ark/gpt-6.2-sol', '-c', `model_reasoning_effort=${effort}`]);
      expect(buildRemoteAgentCliCommand(host, { ...input, effortChecked }, 'x')).toContain(`--model 'ark/gpt-6.2-sol' -c 'model_reasoning_effort=${effort}'`);
    }
  });

  it('knows no price for a model of another provider', () => {
    expect(requestCostUsd('ark/gpt-6.2-sol', { input: 1000, output: 10, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0 })).toBeNull();
  });
});

it('says whether a device answers, and keeps when it last did', async () => {
  const host = addHost();
  expect(host.status).toBe('unknown');
  const look = () => call<RemoteHost>('GET', `/api/remote-hosts/${host.id}/status`);
  // Two that look at once share one connection and one answer.
  const [here, same] = await Promise.all([look(), look()]);
  expect(here).toMatchObject({ status: 'online', last_error: null });
  expect(same.last_seen_at).toBe(here.last_seen_at);
  // Looking is not a change of the device: what was read of it stays good.
  const models = await call<DeviceModels>('GET', `/api/models?hostId=${host.id}`);
  fs.writeFileSync(path.join(home, 'offline'), '');
  const away = await look();
  expect(away).toMatchObject({ status: 'offline', last_seen_at: here.last_seen_at, lease_generation: host.lease_generation });
  expect(away.last_error).toContain('ssh');
  expect(app.db.getRemoteHost(host.id)!.status).toBe('offline');
  expect(await call<DeviceModels>('GET', `/api/models?hostId=${host.id}`)).toEqual(models);
  fs.rmSync(path.join(home, 'offline'));
  expect((await look()).status).toBe('online');
  await call('GET', '/api/remote-hosts/nope/status', undefined, 404);
  expect((await call<{ hostname: string }>('GET', '/api/health')).hostname).toBeTruthy();
});
