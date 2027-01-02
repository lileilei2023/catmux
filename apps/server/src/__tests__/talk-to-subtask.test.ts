import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { canTalkTo, isLaneModel, laneAgentName, laneHelper, toSubtaskPrompt } from '@relay/shared';
import { hostExec } from '../runners/detached.js';
import { claudeEntries } from '../runners/run-log.js';
import { prepareLaneAgents } from '../scheduler/lane-agents.js';
import { world, type World } from './flow-world.js';

let w: World | undefined;
const old = process.env.CLAUDE_CONFIG_DIR;
afterEach(async () => { await w?.close(); w = undefined; if (old === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = old; });
const item = (title: string, lane: string) => ({ title, accept: [], lane });

it('gets exactly the version that was picked', () => {
  const chat = (model: string) => ({ agent_cli: 'claude' as const, model });
  expect(laneHelper(undefined, { laneModel: 'opus' }, chat('opus'))).toEqual({ model: 'opus', effort: 'medium' });
  // By family name it would run on the chat's 5.5.
  expect(laneHelper(undefined, { laneModel: 'opus' }, chat('claude-opus-5-5'))).toMatchObject({ exact: 'claude-opus-5-6' });
  expect(laneHelper(undefined, { laneModel: 'claude-sonnet-5' }, chat('opus'))).toMatchObject({ exact: 'claude-sonnet-5' });
  expect(['claude-opus-5-5', 'claude-opus-5-6[1m]', 'opus', 'same'].every(isLaneModel)).toBe(true);
  expect(['gpt-6', 'claude-', 'claude-x\nname: y', "claude-'x"].some(isLaneModel)).toBe(false);
});

it('puts a subagent type for the version on the executor before the lane goes out', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-agents-'));
  process.env.CLAUDE_CONFIG_DIR = dir;
  await prepareLaneAgents(hostExec(null), ['claude-opus-5-5', 'claude-opus-5-5'], 0);
  const file = path.join(dir, 'agents', `${laneAgentName('claude-opus-5-5')}.md`);
  expect(fs.readFileSync(file, 'utf8')).toContain('name: saidone-claude-opus-5-5\n');
  expect(fs.readFileSync(file, 'utf8')).toContain('model: "claude-opus-5-5"\n');
  const at = Date.now();
  await prepareLaneAgents(hostExec(null), ['claude-opus-5-5']);
  expect(Date.now() - at).toBeLessThan(3_500); // Nothing new, nothing to wait for.
  expect(fs.readdirSync(path.join(dir, 'agents'))).toHaveLength(1);

  w = await world({ config: { laneModel: 'claude-opus-5-5', laneEffort: 'low' } });
  const chat = await w.begin([item('甲', 'A')]);
  expect(w.chat.to(chat)[1]).toMatch(/subagent_type 参数写 saidone-claude-opus-5-5，effort 参数写 low，不要写 model 参数/);
  fs.rmSync(dir, { recursive: true, force: true });
}, 30_000);

it('passes a message on to one subagent by way of its chat', async () => {
  w = await world();
  const chat = await w.begin([item('甲', 'A')]);
  const run = w.db.flow.createRun({ project_id: w.projectId, session_id: chat, kind: 'subagent', agent: 'claude', title: 'lane A', external_id: 'a1b2', status: 'passed' });
  const before = w.chat.to(chat).length;
  expect((await w.post(`/api/runs/${run.id}/message`, { text: ' ' })).statusCode).toBe(400);
  expect((await w.post(`/api/runs/${run.id}/message`, { text: '再补一个测试' })).statusCode).toBe(200);
  const said = w.chat.to(chat);
  expect(said).toHaveLength(before + 1);
  expect(said.at(-1)).toMatch(/to 写 a1b2[\s\S]*<to-subtask>\n再补一个测试\n<\/to-subtask>/);
  expect(w.db.listEvents(chat).at(-1)!.payload).toMatchObject({ relay: true, subtask: { run_id: run.id, text: '再补一个测试' } });
  w.db.updateSession(chat, { status: 'needs_you' });
  expect((await w.post(`/api/runs/${run.id}/message`, { text: 'x' })).statusCode).toBe(409);
  expect(w.chat.to(chat)).toHaveLength(before + 1);
}, 30_000);

it('knows who can be talked to, and how', () => {
  const session = { archived: false, status: 'idle', runner_mode: 'native' } as const;
  expect(canTalkTo({ kind: 'subagent', external_id: 'a' }, session)).toBeNull();
  expect(canTalkTo({ kind: 'agent', external_id: 'a' }, session)).toBeTruthy();
  expect(canTalkTo({ kind: 'subagent', external_id: 'a' }, { ...session, archived: true })).toContain('归档');
  expect(toSubtaskPrompt({ title: 't', external_id: 'x', agent: 'codex' }, 'claude', 'hi')).toContain('codex exec resume x -');
});

it('shows what the subagent handed in as its answer', () => {
  const at = '2027-01-01T00:00:00.000Z';
  expect(claudeEntries({ type: 'assistant', timestamp: at, message: { content: [{ type: 'tool_use', id: 't', name: 'SubagentHandback', input: { message: '香蕉' } }] } }))
    .toMatchObject([{ kind: 'text', text: '香蕉' }]);
  expect(claudeEntries({ type: 'user', timestamp: at, message: { content: [{ type: 'tool_result', tool_use_id: 't', content: [{ type: 'text', text: '{"success":true,"message":"Report delivered to your caller."}' }] }] } })).toEqual([]);
  expect(claudeEntries({ type: 'user', isMeta: true, origin: { kind: 'coordinator' }, timestamp: at, message: { content: 'The coordinator sent a message while you were working:\n换一种\n\nAddress this before completing your current task.' } }))
    .toMatchObject([{ kind: 'task', text: '换一种' }]);
});
