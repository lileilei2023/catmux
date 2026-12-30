import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, it, vi } from 'vitest';
import {
  applyReport, messageKey, parseFlowBlock, splitAttachments, stripFlowNote, withFlowNote,
  type RunnerAdapter, type RunnerCallbacks, type StartSessionInput,
} from '@relay/shared';
import { createRelayApp } from '../app.js';
import { RelayDatabase } from '../db/database.js';

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
const options = { dbPath: ':memory:', seedDefaultProject: false, startCron: false, autoRegisterApiSdk: false };

/** Plays the CLI: records what it receives, replies when the test says so. */
class ScriptedRunner implements RunnerAdapter {
  readonly mode = 'native' as const;
  readonly supportsUnattended = false;
  sent: string[] = [];
  starts: StartSessionInput[] = [];
  cb!: RunnerCallbacks;
  async start(input: StartSessionInput, cb: RunnerCallbacks) {
    this.cb = cb;
    this.starts.push(input);
    if (input.prompt) this.receive(input.prompt);
    return { claudeSessionId: input.claudeSessionId ?? 'cli-1' };
  }
  private receive(text: string) {
    this.sent.push(text);
    this.cb.onStatus('running');
    // The transcript repeats the message, with long pastes wrapped in tags.
    const half = Math.floor(text.length / 2);
    this.cb.onEvent({ kind: 'user', payload: { text: text.slice(0, half) + '\n\n<pasted_content id="1">\n' + text.slice(half) + '\n</pasted_content id="1">' } });
  }
  async sendMessage(_id: string, text: string) { this.receive(text); }
  async abort() {}
  async dispose() {}
  say(text: string) {
    this.cb.onEvent({ kind: 'assistant', payload: { text, stopReason: 'end_turn' } });
    this.cb.onStatus('idle');
  }
}

const plan = (...titles: string[]) => '拆好了。\n\n```relay-plan\n' +
  JSON.stringify({ items: titles.map((title, i) => ({ title, accept: ['能用'], lane: 'AB'[i % 2] })) }) + '\n```';
const report = (...items: object[]) => '做完了。\n\n```relay-report\n' + JSON.stringify({ items }) + '\n```';

async function setup(config = {}) {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'relay-chat-')));
  const git = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.com');
  writeFileSync(join(cwd, 'a.txt'), 'a\n');
  git('add', '.');
  git('commit', '-qm', 'init');
  const runner = new ScriptedRunner();
  const handle = await createRelayApp({ ...options, runners: { native: runner } });
  const project = handle.db.createProject({ name: 'Test', cwd, config });
  const post = (url: string, payload: object = {}) => handle.app.inject({ method: 'POST', url, payload });
  const chat = async (prompt: string, flow = 'auto') =>
    (await post('/api/sessions', { project_id: project.id, prompt, flow })).json().session;
  const notes = (id: string) => handle.db.listEvents(id).filter(e => e.payload.code === 'relay_flow').map(e => String(e.payload.message));
  const task = () => handle.db.listTasks({ projectId: project.id })[0];
  return { cwd, git, runner, handle, project, post, chat, notes, task,
    done: async () => { await handle.close(); rmSync(cwd, { recursive: true, force: true }); } };
}

it('splits a dictated message, builds in the same chat and boards once every item is verified', async () => {
  const t = await setup();
  try {
    const session = await t.chat('改颜色，再加个文件栏');
    expect(t.runner.sent[0]).toContain('relay-plan');
    const users = () => t.handle.db.listEvents(session.id).filter(e => e.kind === 'user');
    expect(users()).toHaveLength(1);
    expect(users()[0].payload).toEqual({ text: '改颜色，再加个文件栏', flow: 'auto' });

    t.runner.say(plan('改颜色', '加文件栏'));
    await vi.waitFor(() => expect(t.runner.sent).toHaveLength(2));
    const running = t.task();
    expect(running).toMatchObject({ status: 'running', session_id: session.id, title: '改颜色 等 2 项' });
    expect(t.handle.db.listSessions({ projectId: t.project.id })).toHaveLength(1);
    expect(t.runner.starts).toHaveLength(1);
    expect(t.runner.sent[1]).toContain(running.worktree_path!);
    expect(t.git('status', '--porcelain')).toBe('');
    expect(users()[1].payload).toMatchObject({ relay: true });
    expect(users()).toHaveLength(2);

    writeFileSync(join(running.worktree_path!, 'new.txt'), 'done\n');
    const get = async (path: string) => (await t.handle.app.inject({ url: `/api/sessions/${session.id}/${path}` })).json();
    expect((await get('diff')).files.map((f: { path: string }) => f.path)).toEqual(['new.txt']);
    expect((await get('tree')).items.map((f: { name: string }) => f.name)).toContain('new.txt');
    expect((await get('file?path=' + encodeURIComponent(join(t.cwd, 'a.txt')))).content).toBe('a\n');

    // An item without evidence, or left out, keeps the whole task off the train.
    t.runner.say(report({ id: 1, status: 'done', verify: '看过页面' }, { id: 2, status: 'done', verify: '' }));
    await vi.waitFor(() => expect(t.notes(session.id).at(-1)).toContain('1/2'));
    expect(t.task().status).toBe('running');

    t.runner.say(report({ id: 2, status: 'done', verify: 'npm test 通过' }));
    await vi.waitFor(() => expect(t.task().status).toBe('boarded'));
    await vi.waitFor(() => expect(t.notes(session.id).at(-1)).toContain('已上车'));
    // The gate had no commands to run; the message must not claim it did.
    expect(t.notes(session.id).at(-1)).toContain('未配置命令而跳过');
    const train = t.handle.db.listTrains(t.project.id)[0];
    expect(t.git('show', `${train.branch_name}:new.txt`)).toBe('done');
    expect(existsSync(running.worktree_path!)).toBe(false);
    expect(existsSync(join(t.cwd, 'new.txt'))).toBe(false);

    // The same chat takes the next batch onto the same train.
    await t.post(`/api/sessions/${session.id}/messages`, { text: '再加一个', flow: 'auto' });
    expect(t.runner.sent.at(-1)).toBe('再加一个');
    t.runner.say(plan('再加一个'));
    await vi.waitFor(() => expect(t.handle.db.listTasks({ projectId: t.project.id })).toHaveLength(2));
    await vi.waitFor(() => expect(t.handle.db.getSession(session.id)!.task_id).not.toBe(running.id));
    await vi.waitFor(() => expect(t.runner.sent.at(-1)).toContain('工作树：'));
    const next = t.handle.db.getTask(t.handle.db.getSession(session.id)!.task_id!)!;
    expect(next.train_id).toBe(train.id);
    expect(next.id).not.toBe(running.id);
  } finally { await t.done(); }
}, 20000);

it('sends one gate failure back to the chat, then freezes', async () => {
  const t = await setup({ testCmd: 'false' });
  try {
    const session = await t.chat('改一下', 'train');
    t.runner.say(plan('改一下'));
    await vi.waitFor(() => expect(t.runner.sent).toHaveLength(2));
    writeFileSync(join(t.task().worktree_path!, 'x.txt'), 'x\n');
    const finished = report({ id: 1, status: 'done', verify: '跑过' });
    t.runner.say(finished);
    await vi.waitFor(() => expect(t.runner.sent).toHaveLength(3));
    expect(t.task().status).toBe('repairing');
    expect(t.runner.sent[2]).toContain('relay-report');
    t.runner.say(finished);
    await vi.waitFor(() => expect(t.task().status).toBe('frozen'));
    await vi.waitFor(() => expect(t.notes(session.id).at(-1)).toContain('没有上车'));
    expect(existsSync(t.task().worktree_path!)).toBe(true);
    expect(t.runner.sent).toHaveLength(3);
  } finally { await t.done(); }
}, 20000);

it('keeps requirements in the pool when the project is busy, and refuses an empty worktree', async () => {
  const t = await setup();
  try {
    const first = await t.chat('一');
    t.runner.say(plan('一'));
    await vi.waitFor(() => expect(t.runner.sent).toHaveLength(2));
    t.runner.say(report({ id: 1, status: 'done', verify: '其实没改' }));
    await vi.waitFor(() => expect(t.notes(first.id).at(-1)).toContain('还没有改动'));
    expect(t.task().status).toBe('running');

    const second = await t.chat('二');
    t.runner.say(plan('二', '三'));
    await vi.waitFor(() => expect(t.notes(second.id).at(-1)).toContain('2 项需求已存入需求池'));
    const waiting = t.handle.db.listTasks({ projectId: t.project.id }).find(x => x.status === 'backlog')!;
    expect(waiting.context?.items).toHaveLength(2);

    // Once the first is paused, the pool resumes the second in its own chat.
    await t.handle.app.inject({ method: 'PATCH', url: `/api/tasks/${t.handle.db.getSession(first.id)!.task_id}`, payload: { status: 'interrupted' } });
    const started = (await t.post(`/api/tasks/${waiting.id}/start`)).json();
    expect(started.session.id).toBe(second.id);
    expect(t.runner.sent.at(-1)).toContain('三');
  } finally { await t.done(); }
}, 20000);

it('leaves commands, other workflows and other agents alone', async () => {
  const t = await setup();
  try {
    await t.chat('/compact');
    expect(t.runner.sent.at(-1)).toBe('/compact');
    const codex = await t.post('/api/sessions', { project_id: t.project.id, prompt: '改', flow: 'train', agent_cli: 'codex' });
    expect(codex.statusCode).toBe(409);
    t.handle.db.updateProject(t.project.id, { workflow_template: 'custom' });
    await t.chat('改');
    expect(t.runner.sent.at(-1)).toBe('改');
  } finally { await t.done(); }
});

it('parses blocks strictly and ties pictures to their marks', () => {
  expect(parseFlowBlock('```relay-plan\n{"items":[{"title":"a"},{"title":""}]}\n```')).toBeNull();
  expect(parseFlowBlock('说明 `relay-plan` 是什么')).toBeNull();
  const items = [{ id: 1, title: 'a', accept: [], status: 'todo' as const }];
  expect(applyReport(items, [{ id: 1, status: 'blocked', verify: '缺权限' }])[0].status).toBe('blocked');
  expect(stripFlowNote(withFlowNote('正文\n第二行', 'auto'))).toBe('正文\n第二行');
  expect(messageKey('<pasted_content id="5">\na b\n</pasted_content id="5">')).toBe(messageKey('a\nb'));

  const sent = '颜色见 [图1]，报错见 [图2]\n\n附件（编号对应正文标记）：\n[图1] /tmp/relay-upload.Ab1/image.png\n[图2] /tmp/relay-upload.Cd2/image.png';
  const { body, files } = splitAttachments(sent);
  expect(body).toBe('颜色见 [图1]，报错见 [图2]');
  expect(files.map(f => [f.label, f.url])).toEqual([
    ['图1', '/api/attachments/relay-upload.Ab1/image.png'], ['图2', '/api/attachments/relay-upload.Cd2/image.png']]);
  expect(splitAttachments('看\n\n请读取以下附件：\n/tmp/relay-upload.X/a.png')).toMatchObject({ body: '看', files: [{ label: '图1' }] });
});

it('serves back uploaded pictures only', async () => {
  const handle = await createRelayApp(options);
  try {
    const bytes = Buffer.from([137, 80, 78, 71, 0, 255]);
    const upload = async (name: string) => (await handle.app.inject({ method: 'POST', url: '/api/attachments?name=' + name,
      headers: { 'content-type': 'application/octet-stream' }, payload: bytes })).json().path as string;
    const path = await upload('shot.png');
    const token = dirname(path).split('/').at(-1);
    const res = await handle.app.inject({ url: `/api/attachments/${token}/shot.png` });
    expect(res.headers['content-type']).toBe('image/png');
    expect(res.rawPayload).toEqual(bytes);
    const page = await upload('page.html');
    expect((await handle.app.inject({ url: `/api/attachments/${dirname(page).split('/').at(-1)}/page.html` })).statusCode).toBe(404);
    expect((await handle.app.inject({ url: `/api/attachments/${token}/..%2F..%2Fx.png` })).statusCode).toBe(404);
    expect((await handle.app.inject({ url: '/api/attachments/..%2Fsecret/x.png' })).statusCode).toBe(404);
    for (const p of [path, page]) rmSync(dirname(p), { recursive: true, force: true });
  } finally { await handle.close(); }
});

it('lets two projects open a train on the same day after upgrading an old database', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-old-'));
  const file = join(dir, 'old.sqlite');
  const old = new DatabaseSync(file);
  old.exec(`CREATE TABLE trains (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, name TEXT NOT NULL, base_branch TEXT NOT NULL,
    branch_name TEXT NOT NULL UNIQUE, status TEXT NOT NULL, pr_url TEXT, ci_status TEXT DEFAULT 'unknown',
    fix_attempts INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
    INSERT INTO trains VALUES ('t1','p1','n','main','train/2026-12-30-01','open',NULL,'unknown',0,1,1);`);
  old.close();
  const db = new RelayDatabase(file);
  try {
    expect(db.getTrain('t1')?.branch_name).toBe('train/2026-12-30-01');
    const same = { name: 'n', base_branch: 'main', branch_name: 'train/2026-12-30-01' };
    expect(db.createTrain({ ...same, project_id: 'p2' }).project_id).toBe('p2');
    expect(() => db.createTrain({ ...same, project_id: 'p1' })).toThrow();
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});
