import { execFile } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { Chat, done, plan, report, world, type World, type WorldOptions } from './flow-world.js';
import type { DeparturesResponse, DepartureTime, PipelineBlock, TrainDetail, TrainView } from '@relay/shared';

let w: World;
const open = async (o?: WorldOptions) => (w = await world(o));
afterEach(async () => { await w?.close(); });

const HOUR = 3600_000;
const item = (title: string, lane = 'A') => ({ title, accept: [`${title}能用`], lane });
const live = { config: { releaseCmd: 'ls >> "$HOME/released"' } };
/** The built-in train without its question. */
function unasked(change: (train: PipelineBlock[]) => PipelineBlock[] = (x) => x): void {
  const p = w.flow.getPipeline('builtin:train')!;
  const own = w.flow.createPipeline(w.projectId, { name: '不问', lane: p.lane, train: change(p.train.filter((x) => x.kind !== 'confirm')) });
  w.db.updateProject(w.projectId, { pipeline_id: own.id });
}
const at = async (extra: object = {}): Promise<DepartureTime> => {
  const res = await w.post('/api/departures', { project_id: w.projectId, cron_expr: '0 18 * * *', timezone: 'Asia/Shanghai', ...extra });
  expect(res.statusCode, res.body).toBe(201);
  return res.json();
};
const time = (id: string) => w.flow.getDeparture(id)!;
const tick = (now?: number) => w.handle.automation.tick(now);
const runs = async () => ((await w.get(`/api/departures?projectId=${w.projectId}`)) as DeparturesResponse).runs;
const over = (id: string) => w.wait(() => w.handle.engine.trainOver(w.db.getTrain(id)!));

it('holds a train that would leave by itself until its time, then takes what is done and leaves the rest', async () => {
  await open(live);
  unasked();
  // No API key anywhere, and none is asked for.
  const t = await at();
  expect(t.next_run_at! - Date.now()).toBeLessThanOrEqual(24 * HOUR);
  const chat = await w.begin([item('甲'), item('乙', 'B')]);
  await tick(t.next_run_at!);
  expect((await runs())[0]).toMatchObject({ outcome: 'skipped', note: '车上没有做完的需求，还有 2 条 lane 在做', train_id: null });
  w.commit(w.lane('A'), 'a1.txt', '1\n', 1);
  w.chat.say(chat, report(done(1), 'A'));
  await w.wait(() => w.lane('A').status === 'boarded');
  const train = w.train();
  const sent = w.chat.sent.length;

  const due = time(t.id).next_run_at!;
  expect(due).toBeGreaterThan(t.next_run_at!);
  await tick(due - 60_000);
  expect(w.onMain('a1.txt')).toBeNull();
  await tick(due + 20_000);
  await over(train.id);
  expect(w.onMain('a1.txt')).toBe('1');
  expect(readFileSync(join(w.home, 'released'), 'utf8')).toBe('a.txt\na1.txt\n');
  expect((await runs())[0]).toMatchObject({ outcome: 'left', train_id: train.id, now: { phase: 'done', step: '已发布' } });

  // The same time never sends two, not after a restart either.
  await tick(due + 40_000); await w.restart(); await tick(due + 60_000);
  expect(await runs()).toHaveLength(2);
  expect(readFileSync(join(w.home, 'released'), 'utf8')).toBe('a.txt\na1.txt\n');

  // What was not done takes the next one, and waits for its time: also when everything is aboard.
  await w.post(`/api/sessions/${chat}/messages`, { text: '继续' });
  w.commit(w.lane('B'), 'b1.txt', '1\n', 2);
  w.chat.say(chat, report(done(2), 'B'));
  await w.wait(() => w.lane('B').status === 'boarded');
  expect(w.lane('B').train_id).not.toBe(train.id);
  await new Promise((r) => setTimeout(r, 200));
  expect(w.onMain('b1.txt')).toBeNull();
  const waiting: TrainDetail = await w.get(`/api/trains/${w.lane('B').train_id}`);
  expect(waiting).toMatchObject({ step: '做完了，等发车时间', timed: true });
  expect(waiting.cautions.map((x) => x.text).join()).toContain('到了发车时间会自动');
  expect(w.chat.sent.filter((x) => x.text !== '继续')).toHaveLength(0);
  expect(sent).toBe(2);
  // The user need not wait.
  await w.post(`/api/trains/${w.lane('B').train_id}/depart`);
  await over(w.lane('B').train_id!);
  expect(w.onMain('b1.txt')).toBe('1');
  await tick(time(t.id).next_run_at!);
  expect((await runs())[0]).toMatchObject({ outcome: 'skipped', note: '没有新内容' });
}, 60_000);

it('only reminds when the pipeline asks, and goes nowhere without the click', async () => {
  await open(live);
  const t = await at();
  const chat = await w.begin([item('甲'), item('乙', 'B')]);
  w.commit(w.lane('A'), 'a1.txt', '1\n', 1);
  w.chat.say(chat, report(done(1), 'A'));
  await w.wait(() => w.lane('A').status === 'boarded');
  // One lane is still being built, so nothing was asked yet. The time asks about what is there.
  expect(w.cards('confirm_departure')).toHaveLength(0);
  await tick(t.next_run_at!);
  const card = await w.confirmed();
  expect((await runs())[0]).toMatchObject({ outcome: 'reminded', note: '流水线有「确认」，等你点发车', now: { phase: 'asking' } });
  await w.restart();
  await new Promise((r) => setTimeout(r, 200));
  expect(w.onMain('a1.txt')).toBeNull();
  // The next time reminds again, with a new question.
  await tick(time(t.id).next_run_at!);
  await w.wait(() => w.cards('confirm_departure')[0]?.id !== card.id && w.cards('confirm_departure').length === 1);
  expect(w.onMain('a1.txt')).toBeNull();
  const train = w.train();
  await w.depart();
  await over(train.id);
  expect(w.onMain('a1.txt')).toBe('1');
}, 40_000);

it('stops and tells when something is wrong, and has no agent repair it', async () => {
  await open({ config: { ...live.config, testCmd: 'test ! -f side.txt || test -f "$HOME/fine"' } });
  unasked();
  const t = await at();
  const chat = await w.begin([item('甲')]);
  w.commit(w.lane('A'), 'a.txt', 'lane\n', 1);
  w.chat.say(chat, report(done(1)));
  await w.wait(() => w.lane('A').status === 'boarded');
  const messages = w.chat.sent.length; const lanes = w.lanes().length;
  // The checks fail together with what main has got since.
  writeFileSync(join(w.cwd, 'side.txt'), 'x\n'); w.git('add', '.'); w.git('commit', '-qm', 'side');
  await tick(t.next_run_at!);
  const card = await w.wait(() => w.cards('confirm_departure').find((x) => x.payload.stopped));
  expect(card.payload.detail).toContain('没通过：');
  expect((await runs())[0]).toMatchObject({ outcome: 'left', now: { phase: 'stuck' } });
  expect([w.chat.sent.length, w.lanes().length]).toEqual([messages, lanes]);
  expect(w.onMain('a.txt')).toBe('one');
  // Still in the way the next time: said, not tried again.
  await tick(time(t.id).next_run_at!);
  expect((await runs())[0]).toMatchObject({ outcome: 'reminded', note: '这趟车停着，等你处理' });

  // A conflict is no different.
  writeFileSync(join(w.home, 'fine'), '');
  writeFileSync(join(w.cwd, 'a.txt'), 'main\n'); w.git('commit', '-qam', 'main');
  w.handle.engine.settleCards({ trainId: w.train().id });
  await tick(time(t.id).next_run_at!);
  await w.wait(() => w.cards('confirm_departure').find((x) => String(x.payload.detail).includes('冲突')));
  expect([w.chat.sent.length, w.lanes().length]).toEqual([messages, lanes]);
  // Once somebody is there and asks for it, the chat may repair as usual.
  await w.depart();
  await w.wait(() => w.chat.sent.length > messages);
  expect(w.lanes().length).toBe(lanes + 1);
}, 60_000);

it('makes up for a missed time once, or skips it, as it was set', async () => {
  await open(live);
  unasked();
  const skip = await at(); const once = await at({ cron_expr: '30 18 * * *', missed_policy: 'run_once' });
  const chat = await w.begin([item('甲')]);
  w.commit(w.lane('A'), 'a1.txt', '1\n', 1);
  w.chat.say(chat, report(done(1)));
  await w.wait(() => w.lane('A').status === 'boarded');
  await w.restart();
  // Relay comes back three days later.
  const later = once.next_run_at! + 3 * 24 * HOUR;
  await tick(later);
  await over(w.train().id);
  const all = await runs();
  expect(all.map((x) => [x.departure_id, x.outcome])).toEqual([[once.id, 'left'], [skip.id, 'missed']]);
  expect(all[1].note).toContain('没在运行');
  expect([time(skip.id).next_run_at! > later, time(once.id).next_run_at! > later]).toEqual([true, true]);
  await tick(later + 60_000);
  expect(await runs()).toHaveLength(2);
}, 40_000);

it('goes on after a restart in the middle of a departure, and releases once', async () => {
  await open({ config: { releaseCmd: 'echo x >> "$HOME/released"; while [ ! -f "$HOME/go" ]; do sleep 0.05; done' } });
  unasked();
  const t = await at();
  const chat = await w.begin([item('甲')]);
  w.commit(w.lane('A'), 'a1.txt', '1\n', 1);
  w.chat.say(chat, report(done(1)));
  await w.wait(() => w.lane('A').status === 'boarded');
  await tick(t.next_run_at!);
  await w.wait(() => existsSync(join(w.home, 'released')));
  await w.restart();
  await tick(t.next_run_at! + 30_000);
  writeFileSync(join(w.home, 'go'), '');
  await over(w.train().id);
  expect(readFileSync(join(w.home, 'released'), 'utf8')).toBe('x\n');
  expect(await runs()).toHaveLength(1);
}, 40_000);

it('does not let an agent review by the clock', async () => {
  const jobs: string[] = [];
  await open({ app: { engine: { codex: { start: async (_exec, o) => { jobs.push(o.id); }, poll: async (_exec, id) => ({ state: 'exited', exitCode: 0, threadId: 't', message: '```relay-review\n{"issues":[]}\n```', error: null,
    usage: { input: 1, cacheRead: 0, cacheWrite: 0, output: 1, requests: 1 }, model: 'm', logRef: id }) } } } });
  unasked((train) => [{ kind: 'review', on: true, agent: 'codex', onFail: 'stop' }, ...train]);
  const t = await at();
  const chat = await w.begin([item('甲')]);
  w.commit(w.lane('A'), 'a1.txt', '1\n', 1);
  w.chat.say(chat, report(done(1)));
  await w.wait(() => w.lane('A').status === 'boarded');
  await tick(t.next_run_at!);
  const card = await w.confirmed();
  expect(card.payload.detail).toContain('会花 token');
  expect(jobs).toHaveLength(0);
  const train = w.train();
  await w.depart();
  await over(train.id);
  expect(jobs).toHaveLength(1);
}, 30_000);

it('leaves by the clock on an SSH project as well', async () => {
  const chat = new Chat();
  await open({ ...live, app: {
    remoteRunner: chat,
    remoteSshOpts: { execFileFn: (_bin, args, o) => new Promise((resolve, reject) => {
      execFile('/bin/sh', ['-c', args.at(-1)!], { ...o, encoding: 'buffer', env: process.env } as object, (err, stdout, stderr) =>
        (err ? reject(Object.assign(err, { stdout, stderr })) : resolve({ stdout: stdout as unknown as Buffer, stderr: stderr as unknown as Buffer })));
    }) },
    engine: { hostExec: undefined },
  } });
  const host = w.db.createRemoteHost({ name: 'H', host: 'h.invalid', username: 'u' });
  w.db.updateProject(w.projectId, { remote_host_id: host.id });
  unasked();
  const t = await at();
  const session = (await w.post('/api/sessions', { project_id: w.projectId, prompt: '做', flow: 'train', remote_host_id: host.id })).json().session.id;
  chat.say(session, plan([item('甲')]));
  await w.wait(() => chat.to(session).length === 2);
  w.commit(w.lane('A'), 'a1.txt', '1\n', 1);
  chat.say(session, report(done(1)));
  await w.wait(() => w.lane('A').status === 'boarded');
  await tick(t.next_run_at!);
  await over(w.train().id);
  expect(w.onMain('a1.txt')).toBe('1');
  expect(readFileSync(join(w.home, 'released'), 'utf8')).toContain('a1.txt');
}, 60_000);

it('checks what it is told, counts from now after a change, and lets waiting trains go when it is taken away', async () => {
  await open();
  const bad = async (body: object) => (await w.post('/api/departures', { project_id: w.projectId, cron_expr: '0 18 * * *', ...body })).statusCode;
  expect([await bad({ cron_expr: 'soon' }), await bad({ timezone: 'Nowhere/City' }), await bad({ missed_policy: 'often' }), await bad({ project_id: 'x' })]).toEqual([400, 400, 400, 404]);
  w.db.updateProject(w.projectId, { pipeline_id: 'builtin:direct_pr' });
  expect(await bad({})).toBe(409);
  unasked();
  const t = await at();
  const patch = async (payload: object) => (await w.handle.app.inject({ method: 'PATCH', url: `/api/departures/${t.id}`, payload })).json() as DepartureTime;
  await patch({ enabled: false });
  await tick(t.next_run_at! + 1000);
  expect(await runs()).toHaveLength(0);
  expect((await patch({ enabled: true, cron_expr: '0 9 * * *' })).next_run_at).toBeGreaterThan(Date.now());

  const chat = await w.begin([item('甲')]);
  w.commit(w.lane('A'), 'a1.txt', '1\n', 1);
  w.chat.say(chat, report(done(1)));
  await w.wait(() => w.lane('A').status === 'boarded');
  const trains = async () => ((await w.get(`/api/trains/open?projectId=${w.projectId}`)) as { trains: TrainView[] }).trains;
  expect((await trains())[0].timed).toBe(true);
  // By hand, at any moment.
  const now = (await w.post(`/api/departures/${t.id}/run`)).json() as DeparturesResponse;
  expect(now.runs[0].outcome).toBe('left');
  await over(w.train().id);
  expect(time(t.id).next_run_at).toBeGreaterThan(Date.now());
  await w.handle.app.inject({ method: 'DELETE', url: `/api/departures/${t.id}` });
  expect((await w.get(`/api/departures?projectId=${w.projectId}`)).times).toHaveLength(0);
}, 40_000);
