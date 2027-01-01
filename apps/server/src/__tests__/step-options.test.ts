import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { BUILTIN_PIPELINES, type HomeEntry, type ItemDetail, type Pipeline, type PipelineBlock } from '@relay/shared';
import { done, report, world, type World } from './flow-world.js';

let w: World;
afterEach(async () => { await w?.close(); });
const item = (title: string, lane = 'A') => ({ title, accept: [`${title}能用`], lane });
const step = (name: string, command: string, extra: Partial<PipelineBlock> = {}): PipelineBlock => ({ kind: 'custom', on: true, name, command, onFail: 'stop', ...extra });

async function start(change: (p: Pipeline) => void): Promise<string> {
  w = await world();
  const p = structuredClone(BUILTIN_PIPELINES[0]); change(p);
  const res = await w.post('/api/pipelines', { project_id: w.projectId, name: '我的', lane: p.lane, train: p.train });
  expect(res.json().problems).toBeUndefined();
  w.db.updateProject(w.projectId, { pipeline_id: res.json().id });
  return w.begin([item('甲')]);
}
const runs = () => w.flow.listRuns({ taskId: w.lane('A').id }).filter((x) => x.block === 'custom').map((x) => [x.title, x.status]);

it('runs again by itself, goes on past what may fail, and leaves out what is not touched', async () => {
  const chat = await start((p) => {
    p.lane.find((x) => x.kind === 'develop')!.prompt = '顺手截图';
    p.lane.splice(3, 0,
      step('不稳', 'echo x >> "$HOME/tries"; test $(wc -l < "$HOME/tries") -ge 3', { retry: 2 }),
      step('不拦', 'exit 7', { onFail: 'continue' }),
      step('网页', 'echo x > "$HOME/web"', { paths: ['web/**'] }),
      step('文本', 'echo "$RELAY_ITEMS $RELAY_LANE" > "$HOME/text"', { paths: ['*.txt'] }));
  });
  expect(w.chat.to(chat).at(-1)).toContain('顺手截图');
  w.commit(w.lane('A'), 'a1.txt', '1\n', 1);
  w.chat.say(chat, report(done(1)));
  await w.confirmed();
  expect(runs()).toEqual([['不稳', 'failed'], ['不稳', 'failed'], ['不稳', 'passed'], ['不拦', 'failed'], ['网页', 'skipped'], ['文本', 'passed']]);
  expect(existsSync(join(w.home, 'web'))).toBe(false);
  expect(readFileSync(join(w.home, 'text'), 'utf8')).toBe('1 A\n');
  // Nobody was asked, and nothing more was sent to the chat.
  expect(w.cards('lane_blocked')).toEqual([]);

  const { entries } = await w.get('/api/home') as { entries: HomeEntry[] };
  const way = entries[0].stages!;
  expect(way.filter((x) => x.train).map((x) => [x.label, x.state])).toEqual([['检查', 'skipped'], ['确认', 'waiting'], ['合并', 'todo'], ['发布', 'todo']]);
  expect(way.find((x) => x.label === '不拦')).toMatchObject({ state: 'failed', summary: expect.stringContaining('不拦') });
  await w.depart();
  await w.wait(() => w.onMain('a1.txt') === '1');
  // The requirement is closed a moment before the train has taken its last step.
  await w.wait(() => w.items()[0].status === 'done' && w.handle.engine.trainOver(w.train()));
  const detail: ItemDetail = await w.get(`/api/items/${w.items()[0].id}`);
  expect(detail.stages.some((x) => x.state === 'todo')).toBe(false);
}, 40_000);

it('sends back as often as it was told, then a person can go on without the step', async () => {
  const chat = await start((p) => p.lane.splice(3, 0, step('难', 'exit 1', { onFail: 'fix_once', fixes: 2 })));
  for (const n of [1, 2, 3]) {
    w.commit(w.lane('A'), 'a1.txt', `${n}\n`, 1);
    const before = w.chat.to(chat).length;
    w.chat.say(chat, report(done(1)));
    if (n < 3) await w.wait(() => w.chat.to(chat).length === before + 1);
  }
  const card = await w.wait(() => w.cards('lane_blocked')[0]);
  expect(card.payload).toMatchObject({ block: 'custom', label: '难' });
  expect((await w.post(`/api/tasks/${w.lane('A').id}/skip-step`)).statusCode).toBe(200);
  await w.confirmed();
  expect(runs().map((x) => x[1])).toEqual(['failed', 'failed', 'failed', 'skipped']);
  expect(w.cards('lane_blocked')).toEqual([]);
  expect((await w.post(`/api/tasks/${w.lane('A').id}/skip-step`)).statusCode).toBe(409);
}, 40_000);

it('a train goes on without the step behind the confirmation, and is not asked about twice', async () => {
  const chat = await start((p) => { p.train.splice(2, 0, step('发车前', 'exit 1')); });
  w.commit(w.lane('A'), 'a1.txt', '1\n', 1);
  w.chat.say(chat, report(done(1)));
  await w.confirmed();
  expect((await w.post(`/api/trains/${w.train().id}/skip-step`)).statusCode).toBe(409);
  await w.depart();
  const card = await w.wait(() => w.cards('confirm_departure').find((x) => x.payload.stopped));
  expect(card.payload).toMatchObject({ block: 'custom', label: '发车前' });
  expect(w.onMain('a1.txt')).toBeNull();
  expect((await w.post(`/api/trains/${w.train().id}/skip-step`)).statusCode).toBe(200);
  await w.wait(() => w.onMain('a1.txt') === '1');
  await w.wait(() => w.items()[0].status === 'done');
}, 40_000);

it('keeps only options that fit the step, and refuses what cannot work', async () => {
  w = await world();
  const p = structuredClone(BUILTIN_PIPELINES[0]);
  p.lane[2] = { ...p.lane[2], retry: 99, timeoutMin: 5, paths: ['x'], fixes: 2 };
  p.lane.splice(3, 0, step('测', 'x', { fixes: 3, timeoutMin: -1, paths: [' a ', ''] }));
  const made: Pipeline = (await w.post('/api/pipelines', { project_id: w.projectId, name: 'x', lane: p.lane, train: p.train })).json();
  expect(made.lane[2]).toEqual({ kind: 'check', on: true, onFail: 'fix_once', retry: 5, fixes: 2 });
  expect(made.lane[3]).toEqual({ kind: 'custom', on: true, id: expect.any(String), name: '测', command: 'x', onFail: 'stop', paths: ['a'] });
  p.lane[2].onFail = 'continue';
  expect((await w.post('/api/pipelines', { project_id: w.projectId, name: 'x', lane: p.lane, train: p.train })).json().problems).toEqual(['「检查」没通过时不能照样往下走']);
}, 20_000);
