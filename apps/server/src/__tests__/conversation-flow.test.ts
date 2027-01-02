import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, it, vi } from 'vitest';
import {
  flowNote, messageKey, parseFlowBlock, parseFlowBlocks, parseReview, planLanes, splitAttachments, stripFlowNote, withFlowNote,
  type Artifact, type RunnerAdapter, type RunnerCallbacks, type StartSessionInput,
} from '@relay/shared';
import { createRelayApp } from '../app.js';
import { RelayDatabase } from '../db/database.js';
import { ClaudeTranscriptParser } from '../runners/transcript-parser.js';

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
  JSON.stringify({ items: titles.map((title) => ({ title, accept: ['能用'], lane: 'A' })) }) + '\n```';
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

// Each step takes several git processes, such as making the lane's worktree. vi.waitFor gives 1 s by
// default; with the whole suite running this wait alone measured 0.6 s, and more on a busier machine.
const STEP = { timeout: 10_000 };

it('splits a dictated message, builds in the same chat and boards once every item is verified', async () => {
  const t = await setup();
  try {
    const session = await t.chat('改颜色，再加个文件栏');
    expect(t.runner.sent[0]).toContain('relay-plan');
    const users = () => t.handle.db.listEvents(session.id).filter(e => e.kind === 'user');
    expect(users()).toHaveLength(1);
    expect(users()[0].payload).toEqual({ text: '改颜色，再加个文件栏', flow: 'auto' });

    t.runner.say(plan('改颜色', '加文件栏'));
    await vi.waitFor(() => expect(t.runner.sent).toHaveLength(2), STEP);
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

    // An item without evidence, or left out, is asked for once more.
    t.runner.say(report({ id: 1, status: 'done', verify: '看过页面' }, { id: 2, status: 'done', verify: '' }));
    await vi.waitFor(() => expect(t.runner.sent).toHaveLength(3), STEP);
    expect(t.runner.sent[2]).toContain('#2 加文件栏');
    expect(t.task().status).toBe('repairing');

    t.runner.say(report({ id: 1, status: 'done', verify: '看过页面' }, { id: 2, status: 'done', verify: 'npm test 通过' }));
    await vi.waitFor(() => expect(t.task().status).toBe('boarded'), STEP);
    await vi.waitFor(() => expect(t.notes(session.id).at(-1)).toContain('已上车'), STEP);
    // The gate had no commands to run; the message must not claim it did.
    expect(t.notes(session.id).at(-1)).toContain('未配置检查命令');
    const train = t.handle.db.listTrains(t.project.id)[0];
    expect(t.git('show', `${train.branch_name}:new.txt`)).toBe('done');
    expect(existsSync(running.worktree_path!)).toBe(false);

    // Each report says what it was about, also one from before it carried that.
    const reports = async () => ((await get('artifacts')).artifacts as Artifact[]).filter(a => a.kind === 'gate_report');
    const [first] = await reports();
    expect(first.meta).toMatchObject({ about: '#1 改颜色 等 2 项', report: { passed: true } });
    t.handle.db.updateArtifact(first.id, { meta: { report: first.meta.report } });
    expect((await reports())[0].meta.about).toBe('#1 改颜色 等 2 项');
    expect(existsSync(join(t.cwd, 'new.txt'))).toBe(false);

    // The same chat takes the next batch onto the same train.
    await t.post(`/api/sessions/${session.id}/messages`, { text: '再加一个', flow: 'auto' });
    expect(t.runner.sent.at(-1)).toBe('再加一个');
    t.runner.say(plan('再加一个'));
    await vi.waitFor(() => expect(t.handle.db.listTasks({ projectId: t.project.id })).toHaveLength(2), STEP);
    await vi.waitFor(() => expect(t.handle.db.getSession(session.id)!.task_id).not.toBe(running.id), STEP);
    await vi.waitFor(() => expect(t.runner.sent.at(-1)).toContain('工作树：'), STEP);
    const next = t.handle.db.getTask(t.handle.db.getSession(session.id)!.task_id!)!;
    expect(next.train_id).toBe(train.id);
    expect(next.id).not.toBe(running.id);
  } finally { await t.done(); }
}, 20000);

it('sends one gate failure back to the chat, then freezes', async () => {
  const t = await setup({ testCmd: 'false', laneModel: 'same' });
  try {
    const session = await t.chat('改一下', 'train');
    t.runner.say(plan('改一下'));
    await vi.waitFor(() => expect(t.runner.sent).toHaveLength(2), STEP);
    writeFileSync(join(t.task().worktree_path!, 'x.txt'), 'x\n');
    const finished = report({ id: 1, status: 'done', verify: '跑过' });
    t.runner.say(finished);
    await vi.waitFor(() => expect(t.runner.sent).toHaveLength(3), STEP);
    expect(t.task().status).toBe('repairing');
    expect(t.runner.sent[2]).toContain('relay-report');
    t.runner.say(finished);
    await vi.waitFor(() => expect(t.task().status).toBe('frozen'), STEP);
    await vi.waitFor(() => expect(t.notes(session.id).at(-1)).toContain('停下了'), STEP);
    expect(existsSync(t.task().worktree_path!)).toBe(true);
    expect(t.runner.sent).toHaveLength(3);
  } finally { await t.done(); }
}, 20000);

it('refuses a hand check of an empty worktree, and takes work of one lane into another chat turn', async () => {
  const t = await setup();
  try {
    const session = await t.chat('一');
    t.runner.say(plan('一'));
    await vi.waitFor(() => expect(t.runner.sent).toHaveLength(2), STEP);
    t.runner.say('还在看');
    expect((await t.post(`/api/tasks/${t.task().id}/verify`)).json().code).toBe('EMPTY_CANDIDATE');
    expect(t.task().status).toBe('running');

    // Said while the lane is still being built: it joins that lane.
    t.runner.say(plan('二'));
    await vi.waitFor(() => expect(t.runner.sent).toHaveLength(3), STEP);
    expect(t.runner.sent[2]).toContain('#2 二');
    expect(t.runner.sent[2]).not.toContain('#1 一');
    expect(t.handle.db.listTasks({ projectId: t.project.id })).toHaveLength(1);
    writeFileSync(join(t.task().worktree_path!, 'x.txt'), 'x\n');
    t.runner.say(report({ id: 1, status: 'done', verify: '跑过' }, { id: 2, status: 'done', verify: '跑过' }));
    await vi.waitFor(() => expect(t.notes(session.id).at(-1)).toContain('已上车'), STEP);
  } finally { await t.done(); }
}, 20000);

it('tells Claude what each way of handling a message means', async () => {
  const t = await setup();
  try {
    const session = await t.chat('先看看', 'auto');
    const send = async (text: string, flow?: string) => {
      const res = await t.post(`/api/sessions/${session.id}/messages`, { text, flow });
      // Neither the stored message nor its echo shows the note.
      expect(res.json().event.payload.text).toBe(text);
      const users = t.handle.db.listEvents(session.id).filter(e => e.kind === 'user').map(e => e.payload.text);
      expect(users.at(-1)).toBe(text);
      expect(users.filter(x => x === text)).toHaveLength(1);
      return t.runner.sent.at(-1)!;
    };
    expect(t.runner.sent[0]).toBe(withFlowNote('先看看', 'auto'));
    expect(t.runner.sent[0]).toContain('只是提问、分析或闲聊就照常回答');
    // The rules for splitting are still in the conversation, so "just talk" has to say otherwise, every time.
    for (const text of ['改成蓝色好看吗', '那绿色呢']) {
      expect(await send(text, 'plain')).toBe(withFlowNote(text, 'plain'));
      expect(t.runner.sent.at(-1)).toContain('不要拆需求，不要输出 relay-plan');
    }
    // It holds for that message only, and "auto" was explained before.
    expect(withFlowNote('', 'plain')).toContain('只管这一条消息');
    expect(await send('改成蓝色', 'auto')).toBe('改成蓝色');
    expect(await send('改成红色', 'train')).toBe(withFlowNote('改成红色', 'train'));
    expect(t.runner.sent.at(-1)).toContain('用户要求动手改代码');

    // Should Claude split it anyway, nothing starts.
    await send('只是问问', 'plain');
    t.runner.say(plan('改颜色'));
    expect(t.notes(session.id).at(-1)).toContain('只聊天');
    expect(t.handle.db.listTasks({ projectId: t.project.id })).toHaveLength(0);
    // "Do it directly" builds without the pipeline, and says so each time as well.
    expect(await send('直接改成黄色', 'direct')).toBe(withFlowNote('直接改成黄色', 'direct'));
    expect(t.runner.sent.at(-1)).toContain('在当前目录改');
    t.runner.say(plan('改颜色'));
    expect(t.notes(session.id).at(-1)).toContain('直接做');
    expect(t.handle.db.listTasks({ projectId: t.project.id })).toHaveLength(0);
    await send('做吧', 'train');
    t.runner.say(plan('改颜色'));
    await vi.waitFor(() => expect(t.handle.db.listTasks({ projectId: t.project.id })).toHaveLength(1), STEP);
  } finally { await t.done(); }
}, 20000);

it('explains "auto" in a chat that only had a message to build so far', async () => {
  const t = await setup();
  try {
    const session = await t.chat('做这个', 'train');
    await t.post(`/api/sessions/${session.id}/messages`, { text: '再改一下', flow: 'auto' });
    expect(t.runner.sent.at(-1)).toBe(withFlowNote('再改一下', 'auto'));
    // Where nothing is ever split there is nothing to call off.
    t.handle.db.updateProject(t.project.id, { workflow_template: 'custom' });
    await t.chat('你好', 'plain');
    expect(t.runner.sent.at(-1)).toBe('你好');
    await t.post(`/api/sessions/${session.id}/messages`, { text: '聊聊', flow: 'plain' });
    expect(t.runner.sent.at(-1)).toBe(withFlowNote('聊聊', 'plain'));
  } finally { await t.done(); }
});

it('leaves commands, other workflows and custom commands alone', async () => {
  const t = await setup();
  try {
    await t.chat('/compact');
    expect(t.runner.sent.at(-1)).toBe('/compact');
    // Relay does not know how to read what a command of the user's own says.
    const custom = await t.post('/api/sessions', { project_id: t.project.id, prompt: '改', flow: 'train', agent_cli: 'custom' });
    expect(custom.statusCode).toBe(409);
    t.handle.db.updateProject(t.project.id, { workflow_template: 'custom' });
    await t.chat('改');
    expect(t.runner.sent.at(-1)).toBe('改');
  } finally { await t.done(); }
});

it('shows a command once, and what Claude Code keeps for itself as notices', async () => {
  const t = await setup();
  try {
    const { id } = await t.chat('/compact');
    const parser = new ClaudeTranscriptParser({ sessionId: id }, t.runner.cb);
    let at = Date.now();
    const row = (content: unknown, extra = {}) => parser.parseLine(JSON.stringify({ type: 'user', timestamp: new Date(at += 1).toISOString(), message: { role: 'user', content }, ...extra }));
    const tags = (name: string, args = '') => `<command-name>${name}</command-name>\n  <command-message>${name.slice(1)}</command-message>\n  <command-args>${args}</command-args>`;
    const shown = () => t.handle.db.listEvents(id).map(e => [e.kind, e.payload.text ?? e.payload.message, ...(e.payload.detail ? [e.payload.detail] : [])]);
    const send = (text: string) => t.handle.db.appendEvent({ session_id: id, kind: 'user', payload: { text } });
    const base = shown().length;
    expect(shown().filter(([kind]) => kind === 'user')).toEqual([['user', '/compact']]);

    const intro = 'This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion of the conversation.';
    row(`${intro}\n\n<system-reminder>\n<tools-used-before-summary>Bash</tools-used-before-summary>\n</system-reminder>\n\nSummary: a`, { isCompactSummary: true });
    row('<local-command-caveat>Caveat</local-command-caveat>', { isMeta: true });
    // The runner's own echo has already claimed the first one, as after a second /compact.
    send('/compact');
    row(tags('/compact'));
    row('<local-command-stdout>\u001b[2mCompacted (ctrl+o to see full summary)\u001b[22m\n\u001b[2mPostCompact [if [ -x "h.sh" ]; then h.sh; fi] completed successfully: {}\u001b[22m</local-command-stdout>');
    row(tags('/model', 'opus'));
    row('<local-command-stdout>Set model to \u001b[1mopus\u001b[22m</local-command-stdout>');
    row('<command-message>skill</command-message>\n<command-name>/skill</command-name>\n<command-args>do it</command-args>', { origin: { kind: 'human' } });
    row('<bash-input>ls</bash-input>');
    row('<bash-stdout>a\nb</bash-stdout><bash-stderr></bash-stderr>');
    row('<local-command-stdout></local-command-stdout>');
    row([{ type: 'text', text: '<system-reminder>\nnote\n</system-reminder>' }]);
    expect(shown().slice(base)).toEqual([
      ['system', '上下文已压缩', `${intro}\n\nSummary: a`],
      ['user', '/compact'], ['system', '压缩完成'],
      ['user', '/model opus'], ['system', 'Set model to opus'],
      ['user', '/skill do it'],
      ['user', '!ls'], ['system', '命令输出', 'a\nb'],
      ['system', '系统提醒', 'note'],
    ]);

    // The user's own words stay, also when they are about these tags or consist of them.
    const own = [
      `为什么会显示 ${tags('/compact')}？`, '<local-command-stdout>x</local-command-stdout> 是什么', '<system-reminder>a</system-reminder> 不要显示',
      'This session is being continued from a previous conversation 这句是哪来的',
      tags('/compact'), '<local-command-stdout>Compacted</local-command-stdout>', '<system-reminder>a</system-reminder>',
    ];
    const count = shown().length;
    for (const text of own) { send(text); row(text, { origin: { kind: 'human' } }); }
    row(own[1]);
    expect(shown().slice(count)).toEqual([...own, own[1]].map(text => ['user', text]));
  } finally { await t.done(); }
});

it('parses blocks strictly and ties pictures to their marks', () => {
  expect(parseFlowBlock('```relay-plan\n{"items":[{"title":"a"},{"title":""}]}\n```')).toBeNull();
  expect(parseFlowBlock('说明 `relay-plan` 是什么')).toBeNull();
  const two = parseFlowBlocks('```relay-report\n{"lane":"lane A","items":[{"id":"#1","status":"done","verify":"ok"}]}\n```\n中间\n```relay-report\n{"items":[{"id":2,"status":"stuck"}]}\n```');
  expect(two).toEqual([{ kind: 'report', lane: 'A', items: [{ id: 1, status: 'done', verify: 'ok' }] }, { kind: 'report', items: [{ id: 2, status: 'blocked', verify: '' }] }]);
  expect(parseReview('```relay-review\n{"issues":[]}\n```')).toEqual({ issues: [] });
  // Something unreadable is not a clean review.
  expect(parseReview('没有问题')).toBeNull();
  const p = (title: string, lane?: string, files?: string[]) => ({ title, accept: [], lane, files });
  expect(planLanes([p('a'), p('b')], 3).map((x) => x.items.length)).toEqual([2]);
  const lanes = planLanes([p('a', 'A', ['x']), p('b', 'B', ['y']), p('c', 'C', ['z', 'y']), p('d', 'D')], 2);
  // Past the limit, c joins the lane it shares a file with; d shares nothing with anyone and gets a lane of its own.
  expect(lanes.map((x) => [x.key, x.items.map((i) => i.title)])).toEqual([['A', ['a']], ['B', ['b', 'c']], ['D', ['d']]]);
  expect(flowNote('train')).toContain('互不相关的需求各放一条 lane');
  for (const mode of ['auto', 'train', 'direct', 'plain'] as const) {
    expect(stripFlowNote(withFlowNote('正文\n第二行', mode))).toBe('正文\n第二行');
    expect(messageKey(withFlowNote('正文 第二行', mode))).toBe(messageKey('正文\n第二行'));
  }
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
