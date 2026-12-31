import { chmodSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { done, plan, report, world, type World, type WorldOptions } from './flow-world.js';
import { flowNote, parseFlowBlock, planLanes, type HomeEntry, type ItemDetail, type TrainDetail } from '@relay/shared';
import { codexProblem } from '../runners/codex-exec.js';
import { hostExec } from '../runners/detached.js';
import type { CodexRunner } from '../scheduler/index.js';

let w: World;
const open = async (o?: WorldOptions) => (w = await world(o));
afterEach(async () => { await w?.close(); });

const item = (title: string, lane = 'A', agent?: string) => ({ title, accept: [`${title}能用`], lane, ...(agent ? { agent } : {}) });

function fakeCodex(answer: (prompt: string, cwd: string, n: number) => string | null, problem?: () => string | null) {
  const jobs: Array<{ id: string; prompt: string; cwd: string; resumeThread?: string; message: string | null }> = [];
  const runner: CodexRunner = {
    ...(problem ? { problem: async () => problem() } : {}),
    async start(_exec, o) { if (!jobs.some((x) => x.id === o.id)) jobs.push({ ...o, message: answer(o.prompt, o.cwd, jobs.length + 1) }); },
    async poll(_exec, id) {
      const { message } = jobs.find((x) => x.id === id)!;
      return { state: 'exited', exitCode: message === null ? 1 : 0, threadId: 'th-1', message, error: message === null ? '用量到上限了' : null,
        usage: { input: 10, cacheRead: 80, cacheWrite: 10, output: 5, requests: 1 }, model: 'gpt-x', logRef: `~/.relay/jobs/${id}/out.log` };
    },
  };
  return { jobs, runner };
}

it('has one lane of a plan built by Codex and the other by the chat, and boards both', async () => {
  const codex = fakeCodex((_prompt, cwd, n) => { writeFileSync(join(cwd, 'b1.txt'), n === 1 ? 'bad\n' : 'good\n'); return report(done(2), 'B'); });
  await open({ config: { testCmd: '! grep -q bad b1.txt 2>/dev/null' }, app: { engine: { codex: codex.runner } } });
  const chat = await w.begin([item('甲'), item('乙', 'B', 'codex')]);
  await w.wait(() => w.lane('B').status === 'boarded');
  // The chat hears about its own lane only, and is told who has the other one.
  expect(w.chat.to(chat)[1]).toContain('#1 甲');
  expect(w.chat.to(chat)[1]).not.toContain('乙');
  expect(w.notes(chat).join()).toContain('lane B 交给 Codex');
  expect(codex.jobs[0]).toMatchObject({ cwd: expect.stringContaining(w.lane('B').id), prompt: expect.stringContaining('#2 乙') });
  // Failed checks go back to Codex, not to the chat.
  expect(codex.jobs[1]).toMatchObject({ resumeThread: 'th-1', prompt: expect.stringContaining('没有通过检查') });
  expect(w.chat.to(chat)).toHaveLength(2);
  expect(w.git('log', '--format=%B', w.train().branch_name)).toContain('乙\n\nRelay-Item: 2');

  const home: HomeEntry[] = (await w.get('/api/home')).entries;
  expect(home.map((x) => [x.item.number, x.builder?.agent]).sort()).toEqual([[1, 'claude'], [2, 'codex']]);
  const detail: ItemDetail = await w.get(`/api/items/${w.items()[1].id}`);
  expect(detail.entry.builder).toEqual({ agent: 'codex', model: 'gpt-x' });
  expect(detail.runs.filter((x) => x.kind === 'agent').map((x) => [x.agent, x.model, x.status])).toEqual([['codex', 'gpt-x', 'passed'], ['codex', 'gpt-x', 'passed']]);
  expect(detail.usage.tokens).toBe(210);
  expect(detail.task?.gate_report?.passed).toBe(true);

  w.commit(w.lane('A'), 'a1.txt', '1\n', 1);
  w.chat.say(chat, report(done(1), 'A'));
  await w.confirmed();
  const view: TrainDetail = await w.get(`/api/trains/${w.train().id}`);
  expect(view.lanes.find((x) => x.key === 'B')!.builder).toMatchObject({ agent: 'codex', model: 'gpt-x', tokens: 210, run_id: expect.any(String) });
  expect(view.lanes.find((x) => x.key === 'A')!.builder).toMatchObject({ agent: 'claude', run_id: null });
  await w.depart();
  await w.wait(() => w.onMain('b1.txt') === 'good' && w.onMain('a1.txt') === '1');
}, 40_000);

it('stops when Codex is missing or signed out, says so, and gives the lane to nobody else', async () => {
  let problem: string | null = '这台设备上没有 Codex，请先装好再重试';
  const codex = fakeCodex((_prompt, cwd) => { writeFileSync(join(cwd, 'a1.txt'), '1\n'); return report(done(1)); }, () => problem);
  await open({ app: { engine: { codex: codex.runner } } });
  const chat = await w.say('做'); w.chat.say(chat, plan([item('甲', 'A', 'codex')]));
  const card = await w.wait(() => w.cards('lane_blocked')[0]);
  expect(card.payload.detail).toBe(problem);
  expect(w.items()[0]).toMatchObject({ status: 'blocked', note: problem });
  expect(codex.jobs).toHaveLength(0);
  expect(w.chat.to(chat)).toHaveLength(1);
  expect(w.flow.listRuns({ taskId: w.lane('A').id }).filter((x) => ['running', 'waiting'].includes(x.status))).toEqual([]);
  problem = null;
  await w.post(`/api/tasks/${w.lane('A').id}/retry`);
  await w.confirmed();
  // Started late, it still got the whole brief.
  expect(codex.jobs[0].prompt).toContain('验收：甲能用');
  expect(w.chat.to(chat)).toHaveLength(1);
}, 30_000);

it('goes on with the open requirement when Codex broke off, and takes one that joins its lane', async () => {
  let broken = true;
  const codex = fakeCodex((prompt, cwd) => {
    const n = Number(/^#(\d+)/m.exec(prompt)![1]);
    if (n === 2 && broken) return null;
    writeFileSync(join(cwd, `f${n}.txt`), `${n}\n`);
    return report(done(n));
  });
  await open({ app: { engine: { codex: codex.runner } } });
  const chat = await w.say('做'); w.chat.say(chat, plan([item('甲', 'A', 'codex'), item('乙', 'A', 'codex')]));
  const card = await w.wait(() => w.cards('lane_blocked')[0]);
  expect(card.payload.detail).toContain('用量到上限了');
  broken = false;
  await w.post(`/api/tasks/${w.lane('A').id}/retry`);
  await w.confirmed();
  expect(codex.jobs.map((x) => /^#(\d+)/m.exec(x.prompt)![1])).toEqual(['1', '2', '2']);
  expect(w.items().every((x) => x.status === 'ready' && x.commit_sha)).toBe(true);
}, 30_000);

it('does not leave the chat waiting for a lane whose preparation failed', async () => {
  await open({ config: { setupCmd: 'case "$PWD" in *"$(cat "$HOME/bad" 2>/dev/null || echo none)") sleep 0.3; exit 3;; esac' } });
  const chat = await w.say('做');
  w.chat.say(chat, plan([item('甲'), item('乙', 'B')]));
  writeFileSync(join(w.home, 'bad'), w.lane('B').id);
  await w.wait(() => w.lane('B').status === 'frozen');
  await w.wait(() => w.chat.to(chat).length === 2);
  expect(w.chat.to(chat)[1]).not.toContain('乙');
}, 20_000);

it('reads who builds a lane from the plan and never mixes builders to save a lane', () => {
  expect(flowNote('train')).toContain('"agent":"codex"');
  const read = (items: object[]) => { const block = parseFlowBlock(plan(items)); return block?.kind === 'plan' ? block.items : []; };
  expect(read([item('甲', 'A', 'Codex'), item('乙', 'B', 'gemini')]).map((x) => x.agent)).toEqual(['codex', undefined]);
  // One lane, one builder: the first that is named counts for all of it.
  expect(planLanes(read([item('甲'), item('乙', 'A', 'codex')]), 3)).toMatchObject([{ key: 'A', agent: 'codex', items: [{}, {}] }]);
  // Past the limit, work that shares files joins a lane of its own builder, never one of the other.
  const files = (x: object, ...f: string[]) => ({ ...x, files: f });
  expect(planLanes(read([files(item('甲'), 'a'), files(item('乙', 'B', 'codex'), 'b'), files(item('丙', 'C'), 'a', 'b'), files(item('丁', 'D', 'codex'), 'a', 'b')]), 1).map((x) => [x.key, x.agent, x.items.length]))
    .toEqual([['A', undefined, 2], ['B', 'codex', 2]]);
});

it('tells a missing or signed-out Codex from one with a provider of its own', async () => {
  await open();
  const bin = join(w.home, 'bin/codex');
  const problem = () => codexProblem(hostExec(null));
  const install = (script: string) => { writeFileSync(bin, `#!/bin/sh\n${script}\n`); chmodSync(bin, 0o755); };
  install('echo "Logged in using ChatGPT"');
  expect(await problem()).toBeNull();
  install('echo "Not logged in" >&2; exit 1');
  expect(await problem()).toContain('codex login');
  mkdirSync(join(w.home, '.codex'));
  writeFileSync(join(w.home, '.codex/config.toml'), 'model = "x"\n[profiles.a]\nmodel_provider = "mine"\n');
  expect(await problem()).toContain('codex login');
  writeFileSync(join(w.home, '.codex/config.toml'), 'model = "x"\nmodel_provider = "mine"\n[a]\nb = 1\n');
  expect(await problem()).toBeNull();
  rmSync(bin);
  // Whatever else the machine has on its path must not answer for the missing one.
  writeFileSync(join(w.home, '.profile'), `export PATH="${join(w.home, 'bin')}:/usr/bin:/bin"\n`);
  expect(await problem()).toContain('没有 Codex');
}, 20_000);
