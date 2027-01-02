import { afterEach, expect, it } from 'vitest';
import type { HomeEntry, PipelineBlock } from '@relay/shared';
import { done, report, world, type World, type WorldOptions } from './flow-world.js';
import { pollPullRequests } from '../scheduler/finish.js';
import { pollCarriers } from '../scheduler/newer-pipeline.js';

let w: World;
afterEach(async () => { await w?.close(); });
const blocks = (...kinds: string[]) => kinds.map((kind) => ({ kind, on: true })) as PipelineBlock[];
const SHORT = ['prepare', 'develop', 'check', 'open_pr'];
const item = (title: string, lane: string) => ({ title, accept: [], lane });
const home = async () => (await w.get(`/api/home?projectId=${w.projectId}`)).entries as HomeEntry[];
const edit = (id: string, lane: string[], train: string[]) => w.handle.app.inject({ method: 'PUT', url: `/api/pipelines/${id}`, payload: { name: '日常', lane: blocks(...lane), train: blocks(...train) } });
const go = (...task_ids: string[]) => w.post('/api/tasks/newer-pipeline', { task_ids });

/** Two lanes that are finished by a pipeline which ends with their pull requests. */
async function finished(o?: WorldOptions): Promise<{ pipeline: string; a: string; b: string }> {
  w = await world(o);
  const p = w.flow.createPipeline(w.projectId, { name: '日常', description: '', lane: blocks(...SHORT), train: [] });
  w.db.updateProject(w.projectId, { pipeline_id: p.id });
  const chat = await w.begin([item('甲', 'A'), item('乙', 'B')]);
  const [a, b] = [w.lane('A'), w.lane('B')];
  w.commit(a, 'x.txt', 'x\n', 1); w.commit(b, 'y.txt', 'y\n', 2);
  w.chat.say(chat, [report(done(1), 'A'), report(done(2), 'B')].join('\n'));
  await w.wait(() => w.lane('A').status === 'pr_ready' && w.lane('B').status === 'pr_ready');
  return { pipeline: p.id, a: a.id, b: b.id };
}

it('shows what an edited pipeline still has in store for finished lanes, and takes them there on one train', async () => {
  const { pipeline, a, b } = await finished();
  expect((await home()).some((x) => x.newer)).toBe(false);
  // A new name or a step nobody has to walk changes nothing.
  await edit(pipeline, SHORT, []);
  expect((await home()).some((x) => x.newer)).toBe(false);

  expect((await edit(pipeline, [...SHORT, 'merge'], ['merge', 'release'])).statusCode).toBe(200);
  const shown = (await home())[0];
  expect(shown.newer).toEqual({ id: pipeline, name: '日常', waits: true, next: ['合上班车', '合进 main', '发布（没配命令，会跳过）'], unasked: ['合进 main'] });
  expect(shown.step).toBe('流水线改过了，下一步：合上班车');
  expect(shown.stages!.map((x) => x.state)).toEqual(['passed', 'passed', 'skipped', 'passed', 'todo', 'todo', 'todo']);
  expect(w.db.listTrains(w.projectId)).toHaveLength(0);

  const both = await Promise.all([go(a, b), go(a, b)]);
  expect(both.map((x) => x.statusCode).sort()).toEqual([200, 409]);
  await w.wait(() => w.items().every((x) => x.status === 'done'));
  expect(w.db.listTrains(w.projectId)).toHaveLength(1);
  expect(w.git('show', 'main:x.txt') + w.git('show', 'main:y.txt')).toContain('x');
  // Nothing was built or checked by the lane a second time.
  expect(w.flow.listRuns({ taskId: a }).filter((x) => x.kind === 'block' && (x.block === 'develop' || x.block === 'open_pr'))).toHaveLength(2);
}, 40_000);

it('knows when a pull request of somebody else carries the lanes, and does not send them out again', async () => {
  const { pipeline, a, b } = await finished({ github: true });
  await edit(pipeline, [...SHORT, 'merge'], ['merge']);
  const [pa, pb] = [w.lane('A'), w.lane('B')].map((x) => x.branch_name!);
  w.git('checkout', '-q', '-b', 'train/own', 'main');
  w.git('merge', '-q', '--no-edit', pa); w.git('merge', '-q', '--no-edit', pb);
  w.git('push', '-q', 'origin', 'train/own'); w.git('checkout', '-q', 'main');
  await w.gh.exec(['pr', 'create', '--head', 'train/own', '--base', 'main', '--title', '班车', '--body', '', '--draft'] as never, {} as never);
  const number = w.gh.prs.at(-1)!.number;
  // Also before the next regular look at GitHub.
  expect((await go(a, b)).json()).toMatchObject({ code: 'CARRIED' });
  await pollCarriers(w.handle.engine);
  for (const x of await home()) {
    expect(x).toMatchObject({ step: `已并进 PR #${number}，等它合并`, carried: { number, title: '班车' } });
    expect(x.newer).toBeUndefined();
  }
  expect(w.db.listTrains(w.projectId)).toHaveLength(0);
  w.gh.merge(number);
  await pollPullRequests(w.handle.engine);
  await w.wait(() => w.items().every((x) => x.status === 'done'));
  await pollCarriers(w.handle.engine);
  expect(w.handle.engine.carried.size).toBe(0);
}, 40_000);

it('can tell that a pull request was closed again, and does not guess when GitHub is away', async () => {
  const { pipeline, a, b } = await finished({ github: true });
  await edit(pipeline, [...SHORT, 'merge'], ['confirm', 'merge']);
  w.handle.engine.carried.set(a, { number: 9, url: '', title: '' });
  await pollCarriers(w.handle.engine);
  expect(w.handle.engine.carried.has(a)).toBe(false);
  expect((await home())[0].newer?.unasked).toEqual([]);
  w.gh.fails = (args) => (args[1] === 'list' ? 'error connecting to api.github.com' : null);
  expect((await go(a, b)).statusCode).toBe(502);
  expect(w.lane('A').status).toBe('pr_ready');
}, 40_000);

it('lets a lane at work go on by the edited version', async () => {
  w = await world();
  const p = w.flow.createPipeline(w.projectId, { name: '日常', description: '', lane: blocks(...SHORT), train: [] });
  w.db.updateProject(w.projectId, { pipeline_id: p.id });
  const chat = await w.begin([item('甲', 'A')]);
  const lane = w.lane('A');
  await edit(p.id, [...SHORT, 'merge'], ['check', 'merge']);
  expect((await home())[0].newer).toMatchObject({ waits: false, next: ['检查', '开 PR', '合上班车', '整趟车检查', '合进 main'] });
  expect((await go(lane.id)).statusCode).toBe(200);
  expect(w.lane('A')).toMatchObject({ status: 'running', block_index: lane.block_index });
  expect((await home())[0].newer).toBeUndefined();
  w.commit(lane, 'x.txt', 'x\n', 1);
  w.chat.say(chat, report(done(1)));
  await w.wait(() => w.items()[0].status === 'done');
  expect(w.git('show', 'main:x.txt')).toContain('x');
}, 40_000);
