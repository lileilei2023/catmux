import { afterEach, expect, it } from 'vitest';
import { laneHelper, type Pipeline } from '@relay/shared';
import { done, report, world, type World } from './flow-world.js';

let w: World;
afterEach(async () => { await w?.close(); });
const item = (title: string, lane: string) => ({ title, accept: [], lane });
const config = (patch: object) => w.db.updateProject(w.projectId, { config: { ...w.db.getProject(w.projectId)!.config, ...patch } });

it('has lanes built by the cheaper model, and the chat\'s own only when that failed twice', async () => {
  w = await world({ config: { laneModel: undefined, testCmd: 'test -f good' } });
  const chat = await w.begin([item('甲', 'A')]);
  const to = () => w.chat.to(chat);
  expect(to()[1]).toMatch(/用一个后台子代理做，调用时 model 参数写 sonnet，effort 参数写 medium/);
  const turn = async (n: number) => { w.commit(w.lane('A'), 'a1.txt', `${n}\n`, 1); w.chat.say(chat, report(done(1))); };
  await turn(1);
  await w.wait(() => to().length === 3);
  expect(to()[2]).toMatch(/交给做 lane A 的那个子代理接着做[\s\S]*model 参数写 sonnet[\s\S]*没有通过检查/);
  await turn(2);
  await w.wait(() => to().length === 4);
  expect(to()[3]).toMatch(/换强一点的模型[\s\S]*不要写 model 和 effort 参数[\s\S]*没有通过检查/);
  await turn(3);
  await w.wait(() => w.cards('lane_blocked')[0]);
  expect(to()).toHaveLength(4);
  // Asked for by a person, it stays with the stronger one.
  await w.post(`/api/tasks/${w.lane('A').id}/retry`);
  await w.wait(() => to().length === 5);
  expect(to()[4]).toContain('换强一点的模型');
}, 40_000);

it('follows the project, and the pipeline where that says something else', async () => {
  w = await world({ config: { laneModel: 'haiku', laneEffort: 'high' } });
  const first = await w.begin([item('甲', 'A'), item('乙', 'B')]);
  expect(w.chat.to(first)[1]).toMatch(/同时做，调用时 model 参数写 haiku，effort 参数写 high，子代理描述/);
  const made: Pipeline = (await w.post('/api/pipelines', { project_id: w.projectId, name: 'x',
    lane: [{ kind: 'prepare', on: true }, { kind: 'develop', on: true, model: 'same', effort: 'nope' }, { kind: 'check', on: true, model: 'opus' }], train: [] })).json();
  expect(made.lane.map((x) => [x.model, x.effort])).toEqual([[undefined, undefined], ['same', undefined], [undefined, undefined]]);
  w.db.updateProject(w.projectId, { pipeline_id: made.id });
  const second = await w.begin([item('丙', 'A')]);
  expect(w.chat.to(second)[1]).not.toContain('model 参数');
  config({ laneModel: 'sonnet' });
  expect(w.db.getProject(w.projectId)!.config.laneModel).toBe('sonnet');
}, 30_000);

it('never gives a lane a dearer model than the chat has, unless that was asked for', () => {
  const opus = { agent_cli: 'claude' as const, model: 'claude-opus-5-6' };
  expect(laneHelper(undefined, {}, opus)).toEqual({ model: 'sonnet', effort: 'medium' });
  expect(laneHelper(undefined, {}, { ...opus, model: null })).toEqual({ model: 'sonnet', effort: 'medium' });
  expect(laneHelper(undefined, {}, { ...opus, model: 'haiku' })).toBeNull();
  expect(laneHelper(undefined, { laneModel: 'opus' }, { ...opus, model: 'haiku' })).toEqual({ model: 'opus', effort: 'medium' });
  expect(laneHelper({ effort: 'low' }, { laneModel: 'haiku', laneEffort: 'max' }, opus)).toEqual({ model: 'haiku', effort: 'low' });
  expect(laneHelper(undefined, {}, { agent_cli: 'codex', model: null })).toBeNull();
});
