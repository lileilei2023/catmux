import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { done, plan, report, world, type World, type WorldOptions } from './flow-world.js';
import { BUILTIN_PIPELINES, validatePipeline, type ItemDetail, type Pipeline, type PipelineBlock, type PipelineUsage, type RunLogResponse, type TrainDetail } from '@relay/shared';

let w: World;
const open = async (o?: WorldOptions) => (w = await world(o));
afterEach(async () => { await w?.close(); });

const item = (title: string, lane = 'A') => ({ title, accept: [`${title}能用`], lane });
const train = () => structuredClone(BUILTIN_PIPELINES[0]);
const step = (name: string, command: string, extra: Partial<PipelineBlock> = {}): PipelineBlock => ({ kind: 'custom', on: true, name, command, onFail: 'stop', ...extra });
/** The built-in train with steps of one's own, saved over the API and chosen. */
async function use(change: (p: Pipeline) => void): Promise<Pipeline> {
  const p = train(); change(p);
  const res = await w.post('/api/pipelines', { project_id: w.projectId, name: '我的', lane: p.lane, train: p.train });
  expect(res.json().problems).toBeUndefined();
  w.db.updateProject(w.projectId, { pipeline_id: res.json().id });
  return res.json();
}

it('runs steps of the user\'s own on lanes and on the whole train, each with its own result and output', async () => {
  await open();
  const pipeline = await use((p) => {
    p.lane.splice(3, 0, step('冒烟', 'echo 冒烟输出; cat a1.txt'), step('体积', 'echo 体积输出; echo x > made.txt'));
    p.train.splice(1, 0, step('整车测试', 'echo 整车输出; ls'));
  });
  const [smoke, size] = pipeline.lane.filter((x) => x.kind === 'custom');
  expect(smoke.id).toBeTruthy();
  expect(size.id).not.toBe(smoke.id);
  const chat = await w.begin([item('甲')]);
  w.commit(w.lane('A'), 'a1.txt', 'one\n', 1);
  w.chat.say(chat, report(done(1)));
  await w.confirmed();

  const detail: ItemDetail = await w.get(`/api/items/${w.items()[0].id}`);
  expect(detail.pipeline).toBe('我的');
  const steps = detail.runs.filter((x) => x.block === 'custom');
  expect(steps.map((x) => [x.title, x.status, x.block_id, Boolean(x.task_id)])).toEqual([
    ['冒烟', 'passed', smoke.id, true], ['体积', 'passed', size.id, true], ['整车测试', 'passed', pipeline.train[1].id, false]]);
  // What a command leaves behind was never checked, so it is said and not taken along.
  expect(steps[1].summary).toContain('改了 1 个文件，没有提交');
  expect(() => w.git('show', `${w.train().branch_name}:made.txt`)).toThrow();
  const log = async (id: string) => ((await w.get(`/api/runs/${id}/log`)) as RunLogResponse).entries.map((x) => x.text).join('\n');
  expect(await log(steps[0].id)).toBe('冒烟输出\none');
  expect(await log(steps[2].id)).toContain('a1.txt');

  const onTrain: TrainDetail = await w.get(`/api/trains/${w.train().id}`);
  expect(onTrain.pipeline).toBe('我的');
  expect(onTrain.stages.map((x) => [x.label, x.state])).toEqual([['检查', 'skipped'], ['整车测试', 'passed'], ['确认', 'waiting'], ['合并', 'todo'], ['发布', 'todo']]);
  expect(onTrain.lanes[0].stages.filter((x) => x.kind === 'custom').map((x) => [x.label, x.state, x.run_id])).toEqual([['冒烟', 'passed', steps[0].id], ['体积', 'passed', steps[1].id]]);

  // Who uses it, how it went, and that a later change is not what these ran with.
  const usage = (): Promise<PipelineUsage> => w.get(`/api/pipelines/${pipeline.id}/usage`);
  expect(await usage()).toMatchObject({ projects: [{ id: w.projectId, name: 'P' }], recent: [{ outdated: false }, { outdated: false }] });
  await w.handle.app.inject({ method: 'PUT', url: `/api/pipelines/${pipeline.id}`, payload: { name: '我的', lane: pipeline.lane.filter((x) => x !== size), train: pipeline.train } });
  const after = await usage();
  expect(after.recent.map((x) => x.outdated)).toEqual([true, true]);
  expect(after.recent.find((x) => x.kind === 'lane')!.stages.map((x) => x.label)).toContain('体积');
  expect(w.flow.getPipeline(pipeline.id)!.lane.find((x) => x.name === '冒烟')!.id).toBe(smoke.id);
  await w.depart();
  await w.wait(() => w.onMain('a1.txt') === 'one');
}, 40_000);

it('stops at a step that fails, or has the chat fix it once, as it was set', async () => {
  await open();
  await use((p) => p.lane.splice(3, 0,
    step('修得好', 'cat a1.txt; grep -q good a1.txt', { onFail: 'fix_once' }), step('只停下', 'echo 缺配置 >&2; test -f "$HOME/ready"')));
  const chat = await w.begin([item('甲')]);
  w.commit(w.lane('A'), 'a1.txt', 'bad\n', 1);
  w.chat.say(chat, report(done(1)));
  await w.wait(() => w.chat.to(chat).length === 3);
  expect(w.chat.to(chat)[2]).toMatch(/没有通过「修得好」（退出码 1）[\s\S]*bad/);
  w.commit(w.lane('A'), 'a1.txt', 'good\n', 1);
  w.chat.say(chat, report(done(1)));
  // The second one stops at once: nothing is sent to the chat.
  const card = await w.wait(() => w.cards('lane_blocked')[0]);
  expect(w.chat.to(chat)).toHaveLength(3);
  expect(card.payload).toMatchObject({ block: 'custom', detail: '「只停下」没有通过：退出码 1：\n缺配置', runId: expect.any(String) });
  expect(w.lane('A').status).toBe('frozen');
  writeFileSync(join(w.home, 'ready'), '');
  await w.post(`/api/tasks/${w.lane('A').id}/retry`);
  await w.confirmed();
  const view: TrainDetail = await w.get(`/api/trains/${w.train().id}`);
  expect(view.lanes[0].stages.filter((x) => x.kind === 'custom').map((x) => [x.label, x.state, x.failures])).toEqual([['修得好', 'passed', 1], ['只停下', 'passed', 1]]);
}, 40_000);

it('stops a train at a failing step, and does not let one behind the confirmation run unasked', async () => {
  await open();
  await use((p) => { p.train.splice(2, 0, step('发车前', 'echo x >> "$HOME/before"; test -f "$HOME/ready"')); });
  const chat = await w.begin([item('甲')]);
  w.commit(w.lane('A'), 'a1.txt', '1\n', 1);
  w.chat.say(chat, report(done(1)));
  await w.confirmed();
  expect(existsSync(join(w.home, 'before'))).toBe(false);
  await w.depart();
  const card = await w.wait(() => w.cards('confirm_departure').find((x) => x.payload.stopped));
  expect(card.title).toContain('「发车前」没有通过：退出码 1');
  expect(w.onMain('a1.txt')).toBeNull();
  writeFileSync(join(w.home, 'ready'), '');
  await w.depart();
  await w.wait(() => w.onMain('a1.txt') === '1');
}, 40_000);

it('goes on reading the same command after a restart, and never runs it twice', async () => {
  await open();
  await use((p) => p.lane.splice(3, 0, step('慢的', 'echo x >> "$HOME/ran"; while [ ! -f "$HOME/go" ]; do sleep 0.05; done')));
  const chat = await w.begin([item('甲')]);
  w.commit(w.lane('A'), 'a1.txt', '1\n', 1);
  w.chat.say(chat, report(done(1)));
  await w.wait(() => existsSync(join(w.home, 'ran')));
  expect(await w.get('/api/home').then((x) => x.entries[0].step)).toBe('正在跑「慢的」');
  await w.restart();
  await w.restart();
  writeFileSync(join(w.home, 'go'), '');
  await w.confirmed();
  expect(readFileSync(join(w.home, 'ran'), 'utf8')).toBe('x\n');
}, 40_000);

it('says why an order makes no sense', () => {
  const check = (change: (p: Pipeline) => void) => { const p = train(); change(p); return validatePipeline(p).join('；'); };
  expect(check((p) => p.lane.splice(3, 0, step('测', 'x')))).toBe('');
  expect(check((p) => p.lane.splice(1, 0, step('测', 'x')))).toContain('「测」要放在「开发」后面');
  expect(check((p) => p.lane.push(step('测', 'x')))).toContain('「合并」要放在每条 lane 的最后');
  expect(check((p) => p.lane.splice(3, 0, step('', 'x')))).toContain('起个名字');
  expect(check((p) => p.lane.splice(3, 0, step('测', ' ')))).toContain('「测」还没有写命令');
  expect(check((p) => { p.lane.splice(3, 0, step('测', 'x')); p.train.unshift(step('测', 'y')); })).toContain('有两个步骤都叫「测」');
  expect(check((p) => p.train.splice(3, 0, step('测', 'x', { onFail: 'fix_once' })))).toContain('它在「合并」后面');
  expect(check((p) => p.train.splice(3, 0, step('测', 'x')))).toBe('');
  expect(check((p) => p.train.push(step('测', 'x')))).toContain('发布之后要跑的写进发布命令里');
  // Switched off, a step is not judged.
  expect(check((p) => p.lane.splice(1, 0, step('', '', { on: false })))).toBe('');
});

it('uses pipelines saved before there were steps of one\'s own as they are', async () => {
  await open();
  const old = [{ kind: 'prepare', on: true }, { kind: 'develop', on: true, agent: 'same' }, { kind: 'check', on: true, onFail: 'fix_once' }, { kind: 'check', on: true, command: 'true' }, { kind: 'open_pr', on: true }, { kind: 'merge', on: true }];
  const over = [{ kind: 'confirm', on: true }, { kind: 'merge', on: true }];
  w.db.db.prepare('INSERT INTO pipelines VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run('pip_old', w.projectId, '旧的', '', JSON.stringify(old), JSON.stringify(over), 1, 1);
  w.db.updateProject(w.projectId, { pipeline_id: 'pip_old' });
  const chat = await w.begin([item('甲')]);
  // A run from before the column existed has no step id.
  w.commit(w.lane('A'), 'a1.txt', '1\n', 1);
  w.chat.say(chat, report(done(1)));
  await w.confirmed();
  expect(w.flow.listRuns({ taskId: w.lane('A').id }).every((x) => x.block_id === null)).toBe(true);
  const view: TrainDetail = await w.get(`/api/trains/${w.train().id}`);
  expect(view.lanes[0].stages.map((x) => x.label)).toEqual(['准备', '开发', '检查', '检查', '开 PR', '合并']);
  const saved = await w.handle.app.inject({ method: 'PUT', url: '/api/pipelines/pip_old', payload: { name: '旧的', lane: old, train: over } });
  expect(saved.json()).toMatchObject({ lane: old, train: over });
  await w.depart();
  await w.wait(() => w.items()[0].status === 'done');
}, 30_000);
