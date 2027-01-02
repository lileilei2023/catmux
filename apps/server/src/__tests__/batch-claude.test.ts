// Handing one thing to a Claude subagent or to Codex, and taking in the result
// only when it can be shown to be theirs.

import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import type { BatchView } from '@relay/shared';
import { hostExec, readDetached } from '../runners/detached.js';
import { pollCodex } from '../runners/codex-exec.js';
import { tookIn } from '../scheduler/chat-steps.js';
import { ask, batchWorld, both, records, type Codex } from './batch-world.js';
import { Chat, type World } from './flow-world.js';

let w: World;
let codex: Codex;
afterEach(async () => { await w?.close(); vi.unstubAllEnvs(); });

const view = (id: string) => w.get(`/api/batches/${id}`) as Promise<BatchView>;
const until = (id: string, fn: (v: BatchView) => boolean) => vi.waitFor(async () => {
  const v = await view(id);
  if (!fn(v)) throw new Error(`still waiting: ${JSON.stringify(v.steps.map((x) => [x.id, x.state, x.attempts.at(-1)?.error]))}`);
  return v;
}, { timeout: 10_000, interval: 25 });

const claude = (id: string) => ask(id, { agent: 'same' });
async function begin(plan = [both(claude('甲'), ask('乙'), 'same')], engine: object = {}) {
  const made = await batchWorld({ app: { engine: { confirmMs: 600, graceMs: 200, ...engine } } });
  ({ w, codex } = made);
  vi.stubEnv('CLAUDE_CONFIG_DIR', `${w.home}/.claude`);
  made.define(plan);
  const chat = (await w.post('/api/sessions', { project_id: w.projectId, prompt: '看看' })).json().session.id as string;
  w.chat.say(chat, '看过了');
  const id = (await w.post('/api/batches', { sessionId: chat, request: '加进度条' })).json().id as string;
  return { id, chat, cc: records(w, chat) };
}

it('asks the person\'s own chat for read-only subagents, and takes the result from the subagent\'s own record', async () => {
  const { id, chat, cc } = await begin();
  const [sent] = await w.wait(() => (cc.dispatched().length ? cc.dispatched() : null), 30_000);
  expect(sent.type).toBe('saidone-readonly');
  expect(w.chat.starts).toHaveLength(1); // No session of its own.
  // Codex is at work meanwhile.
  expect(codex.jobs.size).toBe(1);
  cc.took(sent.text);
  cc.call(sent);
  // The chat writing the answer itself is not the subagent's answer.
  w.chat.say(chat, '甲的结果：我替它写好了');
  await new Promise((r) => setTimeout(r, 500));
  expect((await view(id)).steps[0]).toMatchObject({ state: 'running' });
  cc.finish(sent, '甲：子代理自己查到的');
  await until(id, (v) => v.steps[0].state === 'passed');
  expect((await view(id)).steps[0].attempts[0].result).toBe('甲：子代理自己查到的');
  codex.finish('请做乙', '乙好');
  const [, gather] = await w.wait(() => (cc.dispatched().length > 1 ? cc.dispatched() : null));
  cc.took(gather.text); cc.call(gather); cc.finish(gather, '合好了\n## 分歧\n无');
  await until(id, (v) => v.status === 'done');
}, 60_000);

it('lets Codex go first while the chat is busy', async () => {
  const made = await batchWorld();
  ({ w, codex } = made);
  vi.stubEnv('CLAUDE_CONFIG_DIR', `${w.home}/.claude`);
  made.define([both(claude('甲'), ask('乙'), 'same')]);
  const chat = (await w.post('/api/sessions', { project_id: w.projectId, prompt: '忙着' })).json().session.id as string;
  const id = (await w.post('/api/batches', { sessionId: chat, request: '加进度条' })).json().id as string;
  await w.wait(() => codex.jobs.size === 1);
  codex.finish('请做乙', '乙好');
  await until(id, (v) => v.steps[1].state === 'passed');
  expect(w.chat.to(chat)).toHaveLength(1);
  w.chat.say(chat, '忙完了');
  await w.wait(() => w.chat.to(chat).some((x) => x.includes('[saidone-send:')), 30_000);
}, 60_000);

it('asks the person when the message never showed up, and does not send it again', async () => {
  const { id, chat } = await begin([claude('甲')]);
  const failed = await until(id, (v) => v.steps[0].state === 'failed');
  expect(failed.steps[0].attempts[0].error).toContain('粘贴了没有回车');
  await w.restart();
  await new Promise((r) => setTimeout(r, 400));
  expect(w.chat.to(chat)).toHaveLength(0);
  expect((await view(id)).steps[0].attempts).toHaveLength(1);
}, 60_000);

it('knows a message was taken in however the record has it', () => {
  const mark = '[saidone-send:att_1]';
  expect(tookIn([{ type: 'user', message: { content: `派 ${mark}` } }], mark)).toBe(true);
  expect(tookIn([{ type: 'user', message: { content: [{ type: 'text', text: mark }] } }], mark)).toBe(true);
  expect(tookIn([{ type: 'queue-operation', operation: 'enqueue', content: mark }], mark)).toBe(true);
  expect(tookIn([{ type: 'attachment', attachment: { type: 'queued_command', prompt: mark } }], mark)).toBe(true);
  // A file that was read, or something said about it, is not the message.
  expect(tookIn([{ type: 'user', message: { content: [{ type: 'tool_result', content: mark }] } }, { type: 'assistant', message: { content: [{ type: 'text', text: mark }] } }], mark)).toBe(false);
});

it.each(['queue-operation', 'attachment'])('counts a message it finds only as %s, also after a restart', async (type) => {
  // As with tmux: the chat goes on while Saidone is away.
  Object.defineProperty(Chat.prototype, 'persistent', { value: true, configurable: true });
  onTestFinished(() => { delete (Chat.prototype as { persistent?: boolean }).persistent; });
  const { id, cc } = await begin([claude('甲')], { confirmMs: 5_000 });
  const [sent] = await w.wait(() => (cc.dispatched().length ? cc.dispatched() : null), 30_000);
  cc.line(type === 'queue-operation' ? { type, operation: 'enqueue', content: sent.text } : { type, attachment: { type: 'queued_command', prompt: sent.text } });
  await w.restart();
  await new Promise((r) => setTimeout(r, 500));
  expect((await view(id)).steps[0].state).toBe('running');
  cc.call(sent); cc.finish(sent, '好');
  await until(id, (v) => v.status === 'done');
}, 60_000);

it.each([
  ['another type was used', 'general-purpose', /不是要求的 saidone-readonly/],
  ['the type was not found', null, /not found/],
  ['no subagent was started', '', /没有开子代理/],
])('stops and says why when %s', async (_case, type, why) => {
  const { id, chat, cc } = await begin([claude('甲')]);
  const [sent] = await w.wait(() => (cc.dispatched().length ? cc.dispatched() : null), 30_000);
  cc.took(sent.text);
  if (type === null) { cc.call(sent); cc.refuse(sent, "Agent type 'saidone-readonly' not found"); }
  else if (type) { cc.call(sent, type); cc.finish({ ...sent, type }, '我写了'); }
  w.chat.say(chat, '已派出');
  const failed = await until(id, (v) => v.steps[0].state === 'failed');
  expect(failed.steps[0].attempts[0].error).toMatch(why);
  expect(failed.steps[0].attempts[0].result).toBeNull();
}, 60_000);

it('does not take a subagent record whose type or call is another', async () => {
  const { id, cc } = await begin([claude('甲')]);
  const [sent] = await w.wait(() => (cc.dispatched().length ? cc.dispatched() : null), 30_000);
  cc.took(sent.text); cc.call(sent);
  cc.finish(sent, '别人写的', { agentType: 'general-purpose' });
  const failed = await until(id, (v) => v.steps[0].state === 'failed');
  expect(failed.steps[0].attempts[0].error).toContain('对不上');
}, 60_000);

it('says a Codex job whose folder was made and never ran did not start', async () => {
  const fs = await import('node:fs');
  const made = await batchWorld();
  ({ w } = made);
  const dir = `${w.home}/.relay/jobs/plan-att_x`;
  fs.mkdirSync(dir, { recursive: true });
  expect((await readDetached(hostExec(null), 'plan-att_x')).state).toBe('running'); // Just made: it may be about to.
  const old = new Date(Date.now() - 5 * 60_000);
  fs.utimesSync(dir, old, old);
  expect(await readDetached(hostExec(null), 'plan-att_x')).toMatchObject({ state: 'unknown', unstarted: true });
  expect(await pollCodex(hostExec(null), 'plan-att_x')).toMatchObject({ state: 'unknown', error: expect.stringContaining('没有启动成') });
});
