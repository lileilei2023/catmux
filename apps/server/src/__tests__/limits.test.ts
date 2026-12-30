import { execFile, spawnSync } from 'node:child_process';
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { AgentLimits, Session, SseEnvelope } from '@relay/shared';
import { createRelayApp, type CreateRelayAppOptions, type RelayAppHandle } from '../app.js';
import { RouteContext } from '../routes/context.js';
import { createNativeCliObserverRunner } from '../runners/native/index.js';
import { STATUS_LINE_INSTALL, withStatusLine } from '../runners/status-line.js';
import { contextWindow } from '../usage/pricing.js';

const CLAUDE = 'c1a0de00-0000-4000-8000-00000000000a';
const OTHER = 'c1a0de00-0000-4000-8000-00000000000b';
const HOUR = 3_600_000;
const inSec = (ms: number) => Math.floor((Date.now() + ms) / 1000);
let home: string;
let handle: RelayAppHandle;
let ctx: RouteContext;
let sent: SseEnvelope[];
let ssh: string[];

const execFileFn = (_: string, args: string[]) => {
  ssh.push(args.at(-1)!);
  return new Promise<{ stdout: Buffer; stderr: Buffer; exitCode: number }>((resolve) =>
    execFile('/bin/sh', ['-c', args.at(-1)!], { encoding: 'buffer', maxBuffer: 1e8 }, (err, stdout, stderr) =>
      resolve({ stdout, stderr, exitCode: err ? Number(err.code) || 1 : 0 })));
};

async function boot(extra: Partial<CreateRelayAppOptions> = {}) {
  handle = await createRelayApp({
    dbPath: join(home, 'db.sqlite'), useMockNative: true, seedDefaultProject: false, startCron: false, autoRegisterApiSdk: false,
    remoteSshOpts: { execFileFn, controlDir: join(home, 'ctl') }, ...extra,
  });
  sent = [];
  handle.sse.listen((e) => sent.push(structuredClone(e)));
  ctx = new RouteContext({ db: handle.db, sse: handle.sse, registry: handle.registry, hookToken: 'x', port: 1, remoteSshOpts: { execFileFn, controlDir: join(home, 'ctl') } });
}

beforeEach(async () => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'relay-limits-')));
  vi.stubEnv('HOME', home);
  vi.stubEnv('CLAUDE_CONFIG_DIR', undefined);
  vi.stubEnv('CLAUDE_PROJECT_DIR', undefined);
  vi.stubEnv('CODEX_HOME', undefined);
  mkdirSync(join(home, '.claude'));
  ssh = [];
  await boot();
});
async function shut() { ctx.isClosed = true; ctx.subagents.close(); ctx.limits.close(); ctx.git.close(); await handle.close(); }
afterEach(async () => { await shut(); vi.unstubAllEnvs(); rmSync(home, { recursive: true, force: true }); });

function status(o: { id?: string; five?: [number, number] | null; seven?: [number, number] | null; used?: number | null; model?: string; size?: number } = {}) {
  const window = ([used_percentage, resets_at]: [number, number]) => ({ used_percentage, resets_at });
  const limits = { ...(o.five ? { five_hour: window(o.five) } : {}), ...(o.seven ? { seven_day: window(o.seven) } : {}) };
  return JSON.stringify({
    session_id: o.id ?? CLAUDE, transcript_path: '/secret/place.jsonl', cwd: '/w', session_name: 'say "hi" \\ {1}',
    model: { id: o.model ?? 'claude-opus-5-6', display_name: 'Opus' }, workspace: { current_dir: '/w', added_dirs: [] },
    context_window: {
      total_input_tokens: 0, context_window_size: o.size ?? 1_000_000, used_percentage: null,
      current_usage: o.used ? { input_tokens: 2, output_tokens: 9, cache_creation_input_tokens: 98, cache_read_input_tokens: o.used - 100 } : null,
    },
    ...(o.five || o.seven ? { rate_limits: limits } : {}),
  });
}
const file = (id = CLAUDE) => join(home, `.relay/status/${id}.json`);
const settings = (command: string, where = join(home, '.claude/settings.json')) =>
  writeFileSync(where, JSON.stringify({ env: { TOKEN: 'a"b' }, statusLine: { type: 'command', command }, list: [[], {}, { a: 1 }] }, null, 2));

/** What Claude does on every refresh. */
async function refresh(input: string, cwd = home) {
  expect(spawnSync('/bin/sh', ['-c', STATUS_LINE_INSTALL], { encoding: 'utf8' })).toMatchObject({ status: 0, stderr: '' });
  const id = (JSON.parse(input) as { session_id: string }).session_id;
  const before = existsSync(file(id)) ? statSync(file(id)).ino : 0;
  const res = spawnSync('/bin/sh', ['-c', withStatusLine({}).statusLine.command], { input, cwd, encoding: 'utf8' });
  await vi.waitFor(() => expect(existsSync(file(id)) && statSync(file(id)).ino !== before).toBe(true));
  return res;
}
const put = (o: object, id = CLAUDE) => {
  mkdirSync(join(home, '.relay/status'), { recursive: true });
  writeFileSync(file(id), `${JSON.stringify(o)}\n`);
};

function chat(o: { host?: string; claude?: string; agent?: 'claude' | 'codex'; cwd?: string } = {}): Session {
  const cwd = o.cwd ?? `/w/${Math.random()}`;
  const project = handle.db.createProject({ name: 'p', cwd, remote_host_id: o.host });
  const session = handle.db.createSession({
    project_id: project.id, runner_mode: 'native', title: 't', cwd, status: 'running', agent_cli: o.agent ?? 'claude',
    claude_session_id: o.agent === 'codex' ? null : o.claude ?? CLAUDE, remote_host_id: o.host ?? null,
  });
  ctx.markSessionActive(session.id);
  return session;
}
const settle = () => vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 1_000);
async function poll(host = '') { settle(); try { return await ctx.subagents.poll(host); } finally { vi.mocked(Date.now).mockRestore(); } }
const limits = async () => ctx.limits.list();
const overHttp = async () => (await handle.app.inject({ url: '/api/limits' })).json<{ limits: AgentLimits[] }>().limits;
const session = (id: string) => handle.db.getSession(id)!;

it('hands the same input to the user\'s own status line, and shows its output and exit code', async () => {
  settings(`cat > "$HOME/seen"; printf '你好 \\\\ %s' "$FROM_ENV"; exit 3`);
  const settingsBefore = readFileSync(join(home, '.claude/settings.json'));
  vi.stubEnv('FROM_ENV', 'x');
  const input = `${status({ five: [12, inSec(HOUR)], used: 5000 })}\n\n`;
  const direct = spawnSync('/bin/sh', ['-c', `cat > "$HOME/direct"; printf '你好 \\\\ %s' "$FROM_ENV"; exit 3`], { input, encoding: 'utf8' });
  const res = await refresh(input);
  expect(res).toMatchObject({ stdout: direct.stdout, stderr: '', status: 3 });
  expect(readFileSync(join(home, 'seen'), 'utf8')).toBe(input);
  expect(readFileSync(join(home, '.claude/settings.json'))).toEqual(settingsBefore);
  expect(statSync(file()).mode & 0o777).toBe(0o600);
  expect(readFileSync(file(), 'utf8')).not.toContain('secret');
  expect(readdirSync(join(home, '.relay/status'))).toEqual([`${CLAUDE}.json`]);
});

it('takes the project\'s status line over the user\'s, and prints nothing when there is none', async () => {
  expect(await refresh(status())).toMatchObject({ stdout: '', stderr: '', status: 0 });
  settings('echo user');
  const project = join(home, 'work');
  mkdirSync(join(project, '.claude'), { recursive: true });
  writeFileSync(join(project, '.claude/settings.local.json'), '{"permissions":{}}');
  expect((await refresh(status(), project)).stdout).toBe('user\n');
  settings('echo project', join(project, '.claude/settings.json'));
  expect((await refresh(status(), project)).stdout).toBe('project\n');
  // Neither broken settings nor broken input may show up on screen.
  writeFileSync(join(home, '.claude/settings.json'), '{"statusLine": {"command": "echo');
  expect(await refresh(status())).toMatchObject({ stdout: '', stderr: '', status: 0 });
  const command = withStatusLine({}).statusLine.command;
  expect(spawnSync('/bin/sh', ['-c', command], { input: 'not json', encoding: 'utf8' })).toMatchObject({ stdout: '', stderr: '', status: 0 });
  rmSync(join(home, '.relay/status-line.sh'));
  expect(spawnSync('/bin/sh', ['-c', command], { input: '{}', encoding: 'utf8' })).toMatchObject({ stdout: '', stderr: '', status: 0 });
});

it.each(['local', 'remote'])('goes from Claude\'s start to the API (%s)', async (where) => {
  await shut();
  const bin = join(home, 'claude');
  const input = status({ five: [23.5, inSec(HOUR)], seven: [82, inSec(50 * HOUR)], used: 40_000 });
  writeFileSync(join(home, 'input'), input);
  writeFileSync(bin, `#!${process.execPath}
const { spawnSync } = require('child_process'), fs = require('fs'), args = process.argv;
const { statusLine } = JSON.parse(args[args.indexOf('--settings') + 1]);
const id = args[args.indexOf('--session-id') + 1];
const input = fs.readFileSync(process.env.HOME + '/input', 'utf8').replace('${CLAUDE}', id);
const r = spawnSync('/bin/sh', ['-c', statusLine.command], { input, encoding: 'utf8' });
console.log('BAR[' + r.stdout + ']' + r.status);
setInterval(() => {}, 1000);
`);
  chmodSync(bin, 0o755);
  settings('printf "%s" mine');
  const sshBinary = join(home, 'ssh');
  writeFileSync(sshBinary, `#!/bin/sh\nfor arg do :; done\nSHELL=/bin/sh exec /bin/sh -c "$arg"\n`, { mode: 0o755 });
  await boot({
    runners: { native: createNativeCliObserverRunner({ claudeBinary: bin, statusLine: true }) },
    remoteSshOpts: { sshBinary, controlDir: join(home, 'ctl') },
  });
  const host = where === 'remote' ? handle.db.createRemoteHost({ name: 'h', host: 'example.test', username: 'u', claude_bin: bin }).id : null;
  const project = handle.db.createProject({ name: 'p', cwd: home, remote_host_id: host });
  const made = (await handle.app.inject({ method: 'POST', url: '/api/sessions', payload: { project_id: project.id } })).json<{ session: Session }>().session;
  await vi.waitFor(async () => expect(await overHttp()).toHaveLength(1), { timeout: 8_000, interval: 100 });
  expect(await overHttp()).toMatchObject([{ agent: 'claude', host_id: host, plan: null, five_hour: { used_pct: 23.5 }, seven_day: { used_pct: 82 } }]);
  expect(session(made.id)).toMatchObject({ context_window: 1_000_000, context_tokens: 40_000, context_pct: 4 });
  expect(sent.filter((e) => e.type === 'limits')).toHaveLength(1);
  const terminal = sent.flatMap((e) => (e.type === 'terminal' ? [e.data.data] : [])).join('');
  expect(terminal).toContain('BAR[mine]0');
}, 15_000);

it('knows nothing until Claude does, and counts an ended window as 0', async () => {
  const s = chat();
  await refresh(status());
  await poll();
  expect(await limits()).toEqual([]);
  expect(session(s.id)).toMatchObject({ context_window: 1_000_000, context_pct: 0 });

  const ended = inSec(-60);
  await refresh(status({ five: [70, ended], seven: [30, inSec(HOUR)] }));
  ctx.limits.look(s.id);
  await poll();
  expect(await limits()).toMatchObject([{ five_hour: { used_pct: 0, resets_at: ended * 1000, stale: true }, seven_day: { used_pct: 30 } }]);
  expect((await limits())[0].seven_day).not.toHaveProperty('stale');

  // Claude drops a window once it has ended. The other one moves on.
  await refresh(status({ seven: [31, inSec(HOUR)] }));
  ctx.limits.look(s.id);
  await poll();
  expect(await limits()).toMatchObject([{ five_hour: { used_pct: 0, stale: true }, seven_day: { used_pct: 31 } }]);
});

it('tells the browser when a window ends', async () => {
  const s = chat();
  await refresh(status({ five: [70, inSec(2_000)], seven: [30, inSec(HOUR)] }));
  await poll();
  expect((await limits())[0].five_hour).toMatchObject({ used_pct: 70 });
  await vi.waitFor(() => expect(sent.filter((e) => e.type === 'limits').at(-1)!.data).toMatchObject({ five_hour: { used_pct: 0, stale: true } }), { timeout: 4_000 });
  expect(session(s.id).id).toBe(s.id);
});

it('believes the chat whose numbers changed last, not the one that redrew last', async () => {
  const at = inSec(0);
  const five = (used: number) => ({ rate_limits: { five_hour: { used_percentage: used, resets_at: at + 3600 } } });
  chat();
  chat({ claude: OTHER });
  put({ at: at - 100, limits_at: at - 100, ...five(55) });
  put({ at, limits_at: at - 500, ...five(20) }, OTHER);
  await poll();
  expect((await limits())[0].five_hour!.used_pct).toBe(55);

  // Redrawing keeps the time of the change; a real change moves it.
  await refresh(status({ id: OTHER, five: [20, at + 3600] }));
  expect(JSON.parse(readFileSync(file(OTHER), 'utf8'))).toMatchObject({ limits_at: at - 500 });
  await refresh(status({ id: OTHER }));
  expect(JSON.parse(readFileSync(file(OTHER), 'utf8'))).toMatchObject({ limits_at: at - 500, ...five(20) });
  await refresh(status({ id: OTHER, five: [56, at + 3600] }));
  expect(JSON.parse(readFileSync(file(OTHER), 'utf8')).limits_at).toBeGreaterThanOrEqual(at);
  for (const x of handle.db.listSessions()) ctx.limits.look(x.id);
  await poll();
  expect((await limits())[0].five_hour!.used_pct).toBe(56);
});

it('keeps the limits over a restart, and forgets those of a deleted executor', async () => {
  const host = handle.db.createRemoteHost({ name: 'h', host: 'example.test', username: 'u' });
  chat({ host: host.id });
  await refresh(status({ five: [44, inSec(HOUR)] }));
  await poll(host.id);
  const before = await limits();
  expect(before).toMatchObject([{ host_id: host.id, five_hour: { used_pct: 44 } }]);
  await shut();
  rmSync(join(home, '.relay'), { recursive: true });
  await boot();
  expect(await overHttp()).toEqual(before);
  expect(await limits()).toEqual(before);
  handle.db.deleteRemoteHost(host.id);
  expect(await limits()).toEqual([]);
});

it('reads along with the subagents: one command per round, and none while nothing happens', async () => {
  const host = handle.db.createRemoteHost({ name: 'h', host: 'example.test', username: 'u' });
  const s = chat({ host: host.id });
  chat({ host: host.id, claude: OTHER });
  handle.db.flow.createRun({ project_id: s.project_id, session_id: s.id, kind: 'subagent', agent: 'claude', title: 'x', tool_use_id: 't', external_id: 'a1' });
  await refresh(status({ five: [10, inSec(HOUR)] }));
  await refresh(status({ id: OTHER, five: [11, inSec(HOUR)] }));
  expect(await poll(host.id)).toBe(4_000);
  expect(ssh).toHaveLength(1);
  expect(ssh[0]).toContain('subagents');
  expect(ssh[0]).toContain(`${CLAUDE}.json`);
  expect((await limits())[0].five_hour!.used_pct).toBe(11);

  handle.db.flow.updateRun(handle.db.flow.listRuns({ sessionId: s.id })[0].id, { status: 'passed', ended_at: Date.now() });
  for (const x of handle.db.listSessions()) handle.sse.broadcast({ type: 'session', data: handle.db.updateSession(x.id, { status: 'idle' })! });
  while (await poll(host.id) !== null);
  ssh = [];
  expect(await poll(host.id)).toBeNull();
  expect(ssh).toHaveLength(0);
  // Chats of another machine are not asked about here.
  chat();
  expect(await poll(host.id)).toBeNull();
  expect(ssh).toHaveLength(0);
});

it('reads once after a turn, but not a file the status line has yet to write', async () => {
  const s = chat();
  await poll();
  await refresh(status({ five: [10, inSec(HOUR)] }));
  handle.sse.broadcast({ type: 'session', data: session(s.id) });
  handle.sse.broadcast({ type: 'session', data: handle.db.updateSession(s.id, { status: 'idle' })! });
  expect(await ctx.subagents.poll()).toBe(4_000); // Too early to count.
  expect(await poll()).toBeNull();
  expect((await limits())[0].five_hour!.used_pct).toBe(10);
});

it('works out the context from the request and the window', () => {
  const s = chat();
  const cb = ctx.createRunnerCallbacks(s);
  const usage = { inputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0, outputTokens: 1 };
  cb.onUsage({ ...usage, contextTokens: 250_000, model: 'claude-sonnet-4-6' });
  expect(session(s.id)).toMatchObject({ context_window: 1_000_000, context_tokens: 250_000, context_pct: 25 });
  // What Claude itself said wins, until the model changes.
  handle.db.saveContext(s.id, { window: 500_000, model: 'claude-sonnet-4-6[1m]' });
  cb.onUsage({ ...usage, contextTokens: 100_000, model: 'claude-sonnet-4-6' });
  expect(session(s.id)).toMatchObject({ context_window: 500_000, context_pct: 20 });
  cb.onUsage({ ...usage, contextTokens: 900, isSubagent: true, model: 'claude-haiku-4-5' });
  expect(session(s.id).context_pct).toBe(20);
  cb.onUsage({ ...usage, contextTokens: 100_000, model: 'claude-haiku-4-5' });
  expect(session(s.id)).toMatchObject({ context_window: 200_000, context_pct: 50 });
  cb.onUsage({ ...usage, contextTokens: 100_000, model: 'someone-elses-model' });
  expect(session(s.id)).toMatchObject({ context_window: null, context_tokens: 100_000, context_pct: 0 });
  expect(['opus', 'claude-opus-4-6', 'claude-opus-4-5-20251101', 'claude-sonnet-4-20250514', null].map(contextWindow))
    .toEqual([1_000_000, 1_000_000, 200_000, null, null]);
});

it('fills in the window of chats from before', async () => {
  const s = chat();
  ctx.createRunnerCallbacks(s).onUsage({ inputTokens: 1, cacheReadTokens: 0, cacheCreateTokens: 0, outputTokens: 1, contextTokens: 300_000, model: 'claude-opus-5-6' });
  handle.db.db.exec('UPDATE sessions SET context_window = NULL, context_model = NULL, context_pct = 0');
  await shut();
  await boot();
  expect(session(s.id)).toMatchObject({ context_window: 1_000_000, context_pct: 30 });
});

function rollout(name: string, cwd: string, rate: object | null, o: { at?: number; originator?: string } = {}) {
  const dir = join(home, '.codex/sessions/2026/12/30');
  mkdirSync(dir, { recursive: true });
  const at = new Date(o.at ?? Date.now()).toISOString();
  appendFileSync(join(dir, `rollout-2026-12-30T00-00-00-${name}.jsonl`), [
    { timestamp: at, type: 'session_meta', payload: { id: name, cwd, originator: o.originator ?? 'codex-tui' } },
    { timestamp: at, type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 25_840, total_tokens: 26_000 }, model_context_window: 258_400 },
      rate_limits: { primary: null, secondary: null, plan_type: null, ...rate } } },
    { timestamp: at, type: 'response_item', payload: { text: 'x'.repeat(5_000) } },
  ].map((l) => `${JSON.stringify(l)}\n`).join(''));
}

it('reads Codex\'s own record only for Codex chats, and makes up no numbers behind a gateway', async () => {
  const work = join(home, 'work');
  mkdirSync(work);
  chat();
  rollout('t1', work, { primary: { used_percent: 5, window_minutes: 300, resets_at: inSec(HOUR) } });
  await poll();
  expect(await limits()).toEqual([]);

  const s = chat({ agent: 'codex', cwd: work });
  await poll();
  expect(session(s.id)).toMatchObject({ context_window: 258_400, context_tokens: 25_840, context_pct: 10 });
  expect(await limits()).toMatchObject([{ agent: 'codex', five_hour: { used_pct: 5 }, seven_day: null }]);

  // Only the length of a window says which one it is. A job of Relay's in the same folder is not the chat.
  rollout('t1', work, { plan_type: 'pro', primary: { used_percent: 61, window_minutes: 10_079, resets_at: inSec(HOUR) }, secondary: { used_percent: 7, window_minutes: 299, resets_in_seconds: 60 } });
  rollout('t2', work, { primary: { used_percent: 99, window_minutes: 300, resets_at: inSec(HOUR) } }, { originator: 'codex_exec' });
  ctx.limits.look(s.id);
  await poll();
  expect(await limits()).toMatchObject([{ plan: 'pro', five_hour: { used_pct: 7 }, seven_day: { used_pct: 61 } }]);

  rollout('t1', work, null, { at: Date.now() + 1 });
  ctx.limits.look(s.id);
  await poll();
  expect(await limits()).toMatchObject([{ plan: null, five_hour: null, seven_day: null }]);
});
