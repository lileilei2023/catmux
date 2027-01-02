// A lane that was sent back is done when something new says so: not its earlier commits, and not before its subagent is.

import { afterEach, expect, it } from 'vitest';
import type { FlowEngine } from '../scheduler/engine.js';
import { done, report, world, type World } from './flow-world.js';

let w: World;
afterEach(async () => { await w?.close(); });

const engine = () => w.handle.engine;

/** As if the chat had said nothing for that long. */
async function quietFor(taskId: string, ms: number): Promise<void> {
  await engine().noticeQuiet();
  const state = (engine() as unknown as { quiet: Map<string, { since: number }> }).quiet.get(taskId);
  if (state) state.since = Date.now() - ms;
  await engine().noticeQuiet();
}

const checks = () => w.flow.listRuns({ taskId: w.lane('A').id }).filter((x) => x.block === 'check');

/** One requirement, built and reported, whose check fails: the lane is with the chat again. */
async function sentBack() {
  w = await world({ config: { testCmd: 'test -f good' } });
  const chat = await w.begin([{ title: '甲', accept: [] }]);
  const task = w.lane('A');
  w.commit(task, 'a.txt', 'a\n', 1);
  w.chat.say(chat, report(done(1)));
  await w.wait(() => w.chat.to(chat).length === 3);
  expect(w.lane('A').status).toBe('repairing');
  expect(checks()).toHaveLength(1);
  return { chat, task };
}

it('does not take the commits from before for the repair', async () => {
  const { chat, task } = await sentBack();
  w.chat.say(chat, '交给子代理了');
  await quietFor(task.id, 61_000);
  expect(w.items()[0].verify).toBeNull();
  expect(w.lane('A').status).toBe('repairing');
  expect(checks()).toHaveLength(1);
  // A new commit does count.
  w.commit(task, 'good', 'x\n');
  await quietFor(task.id, 61_000);
  await w.wait(() => w.lane('A').status === 'boarded');
  expect(w.items()[0].verify).toContain('按提交');
}, 30_000);

it('goes on with a new report when nothing had to change', async () => {
  const { chat } = await sentBack();
  w.chat.say(chat, report(done(1)));
  await w.wait(() => checks().length === 2);
}, 30_000);

it('checks only once the subagent that took the repair has ended', async () => {
  const { chat, task } = await sentBack();
  const run = w.flow.createRun({ project_id: w.projectId, session_id: chat, task_id: task.id, kind: 'subagent', agent: 'claude', title: 'lane A', external_id: 'a1', status: 'running' });
  w.commit(task, 'good', 'x\n');
  w.chat.say(chat, report(done(1)));
  await new Promise((r) => setTimeout(r, 500));
  await engine().noticeQuiet();
  expect(checks()).toHaveLength(1);
  w.flow.updateRun(run.id, { status: 'passed', ended_at: Date.now() });
  await engine().noticeQuiet();
  await w.wait(() => w.lane('A').status === 'boarded');
}, 30_000);
