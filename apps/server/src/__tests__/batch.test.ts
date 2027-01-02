// Steps before the split: side by side, gathered once, and unchanged by restarts.

import { afterEach, expect, it, vi } from 'vitest';
import type { BatchView } from '@relay/shared';
import { ask, batchWorld, both, type Codex } from './batch-world.js';
import type { World } from './flow-world.js';

let w: World;
let codex: Codex;
afterEach(async () => { await w?.close(); });

async function begin(plan = [both(ask('甲'), ask('乙'))]) {
  const made = await batchWorld();
  ({ w, codex } = made);
  const definition = made.define(plan);
  const chat = (await w.post('/api/sessions', { project_id: w.projectId, prompt: '看看' })).json().session.id as string;
  const res = await w.post('/api/batches', { sessionId: chat, request: '给导出加个进度条' });
  expect(res.statusCode).toBe(201);
  return { id: (res.json() as BatchView).id, definition, chat };
}
const view = (id: string) => w.get(`/api/batches/${id}`) as Promise<BatchView>;
const step = async (id: string, name: string) => (await view(id)).steps.find((x) => x.id === name)!;
const until = (id: string, fn: (v: BatchView) => boolean) => vi.waitFor(async () => {
  const v = await view(id);
  if (!fn(v)) throw new Error('still waiting');
  return v;
}, { timeout: 10_000, interval: 25 });
const settle = () => new Promise((r) => setTimeout(r, 250));
const jobs = () => [...codex.jobs.values()].map((x) => /你在做「(.+?)」|你在(汇总)/.exec(x.job.prompt)!.slice(1).find(Boolean));

it('starts the group at once, gathers once when all are in, and lists the differences with the originals', async () => {
  const { id } = await begin();
  await w.wait(() => codex.jobs.size === 2);
  expect(jobs().sort()).toEqual(['乙', '甲']);
  expect(codex.doing('请做甲')[0].job).toMatchObject({ sandbox: 'read-only', cwd: w.cwd });
  expect(codex.doing('请做甲')[0].job.prompt).toContain('给导出加个进度条');
  codex.finish('请做甲', '甲：用事件推送');
  await settle();
  expect(jobs()).toHaveLength(2);
  codex.finish('请做乙', '乙：轮询就够');
  await w.wait(() => codex.jobs.size === 3);
  const gather = codex.doing('你在汇总')[0].job.prompt;
  for (const [name, text] of [['甲', '甲：用事件推送'], ['乙', '乙：轮询就够']]) {
    const file = new RegExp(`- ${name}：(\\S+)`).exec(gather)![1];
    expect((await import('node:fs')).readFileSync(file, 'utf8')).toBe(text);
  }
  codex.finish('你在汇总', '结论\n\n## 分歧\n- 推送还是轮询\n\n## 其他\n无关');
  const done = await until(id, (v) => v.status === 'done');
  expect(done.steps.map((x) => [x.id, x.state])).toEqual([['甲', 'passed'], ['乙', 'passed'], ['sum', 'passed']]);
  expect(done.steps[2].differences).toBe('- 推送还是轮询');
  expect(done.steps.slice(0, 2).map((x) => x.attempts[0].result)).toEqual(['甲：用事件推送', '乙：轮询就够']);
  expect(codex.starts).toHaveLength(3);

  // The gathering alone can be run again.
  expect((await w.post(`/api/batches/${id}/retry`, { stepId: 'sum' })).statusCode).toBe(409);
}, 30_000);

it('runs only the gathering again when that failed', async () => {
  const { id } = await begin();
  await w.wait(() => codex.jobs.size === 2);
  codex.finish('请做', '好');
  await w.wait(() => codex.jobs.size === 3);
  codex.die('你在汇总', '断了');
  await until(id, (v) => v.steps[2].state === 'failed');
  expect((await w.post(`/api/batches/${id}/retry`, { stepId: 'sum' })).statusCode).toBe(200);
  await w.wait(() => codex.jobs.size === 4);
  codex.finish('你在汇总', '好了');
  const done = await until(id, (v) => v.status === 'done');
  expect(done.steps.map((x) => x.attempts.length)).toEqual([1, 1, 2]);
}, 30_000);

it('does nothing twice when Saidone restarts before sending, halfway, or after the gathering', async () => {
  const { id } = await begin([both(ask('甲'), ask('乙')), ask('丙')]);
  // Before anything was handed out, or right after: either way each job exists once.
  await w.restart();
  await w.wait(() => codex.jobs.size === 2);
  codex.finish('请做甲', '甲好');
  await until(id, (v) => v.steps[0].state === 'passed');
  await w.restart();
  await settle();
  expect(codex.jobs.size).toBe(2);
  codex.finish('请做乙', '乙好');
  await w.wait(() => codex.jobs.size === 3);
  codex.finish('你在汇总', '合好了');
  await w.wait(() => codex.jobs.size === 4);
  await w.restart();
  await settle();
  expect(jobs().sort()).toEqual(['丙', '乙', '汇总', '甲'].sort());
  expect(codex.starts).toHaveLength(4);
  codex.finish('请做丙', '丙好');
  await until(id, (v) => v.status === 'done');
}, 30_000);

it('starts one whose hand-out was cut off by a restart', async () => {
  const made = await batchWorld();
  ({ w, codex } = made);
  const definition = made.define([ask('甲')]);
  // As written just before Saidone went away: a try that nothing was started for.
  const batch = w.flow.definitions.createBatch(w.projectId, null, definition);
  w.flow.definitions.addAttempt({ batch_id: batch.id, step_id: '甲', attempt: 1, agent: 'codex', status: 'waiting' });
  await w.restart();
  await w.wait(() => codex.jobs.size === 1);
  expect((await step(batch.id, '甲')).attempts).toHaveLength(1);
}, 30_000);

it('keeps to what the batch began with when the pipeline is changed', async () => {
  const { id, definition } = await begin();
  await w.wait(() => codex.jobs.size === 2);
  w.flow.definitions.update(definition.id, '调研', '', { plan: [ask('丁')], lane: definition.lane, train: [] });
  codex.finish('请做', '好');
  await w.wait(() => codex.jobs.size === 3);
  codex.finish('你在汇总', '好');
  const done = await until(id, (v) => v.status === 'done');
  expect(done.steps.map((x) => x.id)).toEqual(['甲', '乙', 'sum']);
}, 30_000);
