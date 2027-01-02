// A chat that does not know a subagent type yet is asked once more, by Saidone,
// for the very same call. Only a second refusal stops anything.

import fs from 'node:fs';
import { afterEach, expect, it, vi } from 'vitest';
import type { BatchView, RunnerCallbacks } from '@relay/shared';
import { ask, batchWorld, records } from './batch-world.js';
import { Chat, world, type World } from './flow-world.js';

let w: World;
afterEach(async () => { await w?.close(); vi.unstubAllEnvs(); const proto = Chat.prototype as { persistent?: boolean; needsCli?: boolean }; delete proto.persistent; delete proto.needsCli; });

const NOT_FOUND = "Agent type 'saidone-claude-opus-5-5' not found. Available agents: claude, Explore, general-purpose";
const settle = () => new Promise((r) => setTimeout(r, 400));
const persistent = () => Object.defineProperty(Chat.prototype, 'persistent', { value: true, configurable: true });

/** A lane whose exact model needs a type, handed to its chat. */
async function lane() {
  persistent();
  w = await world({ config: { laneModel: 'claude-opus-5-5', testCmd: 'true' }, app: { engine: { typeNoticeMs: 0 } } });
  vi.stubEnv('CLAUDE_CONFIG_DIR', `${w.home}/.claude`);
  const chat = await w.begin([{ title: '甲', accept: [] }]);
  const task = w.lane('A');
  /** The chat calls the Agent tool and is told the type does not exist. */
  const refused = (call: string) => {
    const input = { subagent_type: 'saidone-claude-opus-5-5', description: 'lane A 加甲', effort: 'medium', prompt: `工作树：${task.worktree_path}\n#1 甲` };
    const cb = (w.chat as unknown as { cb: Map<string, RunnerCallbacks> }).cb.get(chat)!;
    cb.onEvent({ kind: 'tool_use', payload: { toolUseId: call, name: 'Agent', input } });
    cb.onEvent({ kind: 'tool_result', payload: { toolUseId: call, content: NOT_FOUND, isError: true } });
    return input;
  };
  return { chat, task, refused };
}

it('asks for the same call once more, and the lane is not marked blocked', async () => {
  const { chat, task, refused } = await lane();
  const input = refused('t1');
  // Whatever the chat says in that turn does not block the lane.
  w.chat.say(chat, '做不了\n\n```relay-report\n{"items":[{"id":1,"status":"blocked","verify":"没有类型"}]}\n```');
  await w.wait(() => w.chat.to(chat).length === 3);
  const again = w.chat.to(chat)[2];
  expect(again).toContain('subagent_type "saidone-claude-opus-5-5"');
  expect(again).toContain(`<prompt>\n${input.prompt}\n</prompt>`);
  expect(again).not.toContain('SendMessage');
  expect(w.items()[0].status).toBe('doing');
  // The second time it is there.
  w.commit(task, 'a.txt', 'a\n', 1);
  w.chat.say(chat, '做完了\n\n```relay-report\n{"items":[{"id":1,"status":"done","verify":"跑过"}]}\n```');
  await w.wait(() => w.lane('A').status === 'boarded');
  expect(w.chat.to(chat)).toHaveLength(3);
  expect(w.cards('lane_blocked')).toHaveLength(0);
}, 30_000);

it('stops with the reason when it is refused a second time', async () => {
  const { chat, refused } = await lane();
  refused('t1');
  // The chat trying again by itself in the same turn is not the second time.
  refused('t1b');
  w.chat.say(chat, '没开起来');
  await w.wait(() => w.chat.to(chat).length === 3);
  expect(w.lane('A').status).toBe('running');
  refused('t2');
  w.chat.say(chat, '还是没开起来');
  await w.wait(() => w.lane('A').status === 'frozen');
  await settle();
  expect(w.chat.to(chat)).toHaveLength(3);
  expect(w.items()[0]).toMatchObject({ status: 'blocked', note: expect.stringContaining('重派了一次还是开不了') });
}, 30_000);

it('does not ask twice because Saidone restarted, before or after asking', async () => {
  const { chat, refused } = await lane();
  refused('t1');
  await w.restart();
  w.db.updateSession(chat, { status: 'idle' });
  await w.handle.engine.flush(chat);
  await w.wait(() => w.chat.to(chat).length === 1);
  expect(w.chat.to(chat)[0]).toContain('再开一次');
  await w.restart();
  await settle();
  expect(w.chat.to(chat)).toHaveLength(0);
}, 30_000);

it('has the folder and the types there before a Claude CLI starts', async () => {
  const made = await batchWorld({ config: { laneModel: 'claude-opus-5-5' } });
  ({ w } = made);
  vi.stubEnv('CLAUDE_CONFIG_DIR', `${w.home}/.claude`);
  Object.defineProperty(Chat.prototype, 'needsCli', { value: true, configurable: true });
  made.define([ask('甲', { agent: 'same', model: 'haiku' })]);
  let there: string[] = [];
  const start = w.chat.start.bind(w.chat);
  w.chat.start = async (input, cb) => { there = fs.readdirSync(`${w.home}/.claude/agents`).sort(); return start(input, cb); };
  await w.post('/api/sessions', { project_id: w.projectId, prompt: '看看' });
  expect(there).toEqual(['saidone-claude-haiku-readonly.md', 'saidone-claude-opus-5-5.md'].map((x) => x.replace('claude-haiku', 'haiku')).sort());
}, 30_000);

const view = (id: string) => w.get(`/api/batches/${id}`) as Promise<BatchView>;
const until = (id: string, fn: (v: BatchView) => boolean) => vi.waitFor(async () => {
  const v = await view(id);
  if (!fn(v)) throw new Error(`still waiting: ${JSON.stringify(v.steps.map((x) => [x.state, x.attempts.at(-1)?.error]))}`);
  return v;
}, { timeout: 10_000, interval: 25 });

it.each([true, false])('asks once more for a batch step (second time found: %s)', async (found) => {
  persistent();
  const made = await batchWorld({ app: { engine: { confirmMs: 5_000, graceMs: 5_000 } } });
  ({ w } = made);
  vi.stubEnv('CLAUDE_CONFIG_DIR', `${w.home}/.claude`);
  made.define([ask('甲', { agent: 'same' })]);
  const chat = (await w.post('/api/sessions', { project_id: w.projectId, prompt: '看看' })).json().session.id as string;
  w.chat.say(chat, '看过了');
  const id = (await w.post('/api/batches', { sessionId: chat, request: '加进度条' })).json().id as string;
  const cc = records(w, chat);
  const why = "Agent type 'saidone-readonly' not found. Available agents: claude";
  const [first] = await w.wait(() => (cc.dispatched().length ? cc.dispatched() : null));
  cc.took(first.text); cc.call(first); cc.refuse(first, why);
  w.chat.say(chat, '没开起来');
  const [, second] = await w.wait(() => (cc.dispatched().length === 2 ? cc.dispatched() : null));
  expect(second.type).toBe('saidone-readonly');
  expect(w.cards('batch_step')).toHaveLength(0);
  cc.took(second.text); cc.call(second);
  if (found) cc.finish(second, '好'); else cc.refuse(second, why);
  w.chat.say(chat, '已派出');
  const v = await until(id, (x) => x.status === 'done' || x.steps[0].state === 'failed');
  await w.restart();
  await settle();
  expect(w.chat.to(chat)).toHaveLength(0);
  expect((await view(id)).steps[0].attempts).toHaveLength(2);
  expect(v.steps[0].state).toBe(found ? 'passed' : 'failed');
  if (!found) expect(v.steps[0].attempts[1].error).toContain('not found');
}, 60_000);
