// The three templates: each is saved and put to use as it is, and walked from a message to the merge, in the
// order the page shows.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { BUILTIN_PIPELINES, TEMPLATE_IDS, outline, outlineText, validateDefinition, type BatchView, type Pipeline } from '@relay/shared';
import { batchWorld, records, type Codex } from './batch-world.js';
import { Chat, done, plan, report, world, type World } from './flow-world.js';

let w: World;
let codex: Codex;
afterEach(async () => { await w?.close(); vi.unstubAllEnvs(); delete (Chat.prototype as { persistent?: boolean }).persistent; });

const template = (id: string) => BUILTIN_PIPELINES.find((p) => p.id === id)!;
const use = (id: string) => w.handle.app.inject({ method: 'PATCH', url: `/api/projects/${w.projectId}`, payload: { pipeline_id: id } });

it.each(TEMPLATE_IDS)('saves %s as it is and puts it to use', async (id) => {
  w = await world();
  const { name, plan: before, lane, train } = template(id);
  expect(validateDefinition({ name, plan: before, lane, train })).toEqual([]);
  expect((await use(id)).statusCode).toBe(200);
  expect(w.flow.pipelineFor(w.db.getProject(w.projectId)!).id).toBe(id);
  // A copy of it, as the page makes one, is saved unchanged as well.
  const made = await w.post('/api/pipelines', { project_id: w.projectId, name, plan: before, lane, train });
  expect(made.statusCode, made.body).toBe(201);
  expect((made.json() as Pipeline).plan).toEqual(before);
  expect((await use(made.json().id)).statusCode).toBe(200);
});

it('says for each the order, what is side by side and where it stops', () => {
  expect(TEMPLATE_IDS.map((id) => `${template(id).name}：${outlineText(template(id))}`)).toEqual([
    '快速开发：准备 → 开发 → 检查 → 开 PR → 合并 → 合并 → 发布。不会停下来问你',
    '复杂需求拆解：拆解方案 → 看计划 → 拆成需求 → 准备 → 开发 → 检查 → 开 PR → 合并 → 检查 → 合并 → 发布。会停下来问你：看计划',
    '先调研再拆解：代码现状＋可选方案（同时做） → 计划 → 看计划 → 拆成需求 → 准备 → 开发 → 检查 → 开 PR → 合并 → 检查 → 合并 → 发布。会停下来问你：看计划',
  ]);
});

it.each([['builtin:quick', 0], ['builtin:breakdown', 1], ['builtin:research_split', 2]] as const)('walks %s from a message to the merge in the order shown', async (id, sides) => {
  Object.defineProperty(Chat.prototype, 'persistent', { value: true, configurable: true });
  ({ w, codex } = await batchWorld({ config: { releaseCmd: 'cat x.txt >> "$HOME/released"' }, app: { engine: { confirmMs: 5_000, graceMs: 2_000 } } }));
  vi.stubEnv('CLAUDE_CONFIG_DIR', `${w.home}/.claude`);
  expect((await use(id)).statusCode).toBe(200);
  const chat = (await w.post('/api/sessions', { project_id: w.projectId, prompt: '给导出加进度条', flow: 'auto' })).json().session.id as string;
  w.chat.say(chat, '要改。\n\n```relay-brief\n{"task":""}\n```');
  const cc = records(w, chat);
  const batches = async () => (await w.get(`/api/batches?projectId=${w.projectId}`)).batches as BatchView[];

  const planned = plan([{ title: '进度条', accept: ['能看到进度'], lane: 'A' }]);
  if (!sides) {
    // Nothing comes before the split: the chat writes the requirements down itself.
    w.chat.say(chat, planned);
  } else {
    // The research: Claude's side through a subagent of the chat, Codex's as a job of its own, both at once.
    const answer = async (n: number, text: string) => {
      const sent = await w.wait(() => cc.dispatched()[n], 30_000);
      cc.took(sent.text); cc.call(sent); cc.finish(sent, text);
      // The chat ends its turn, as it does once the subagent has reported.
      w.chat.say(chat, '子代理交了。');
    };
    if (sides === 2) await w.wait(() => codex.jobs.size === 1 && cc.dispatched().length === 1, 30_000);
    await answer(0, '代码是这样的');
    if (sides === 2) { codex.finish('调研可选方案', '有两种做法'); await answer(1, '计划定稿\n\n## 分歧\n无'); }

    const card = await w.wait(() => w.cards('batch_approve')[0], 30_000);
    expect(w.lanes()).toHaveLength(0);
    await w.post(`/api/needs-you/${card.id}/resolve`, { resolution: { decision: 'accept' } });
    const sent = await w.wait(() => w.chat.to(chat).find((x) => x.includes('计划已经由用户点头')), 30_000);
    cc.took(sent);
    w.chat.say(chat, planned);
  }
  await w.wait(() => w.chat.to(chat).some((x) => x.includes('工作树：')), 30_000);
  const planSteps = (await batches())[0]?.steps ?? [];
  w.commit(w.lane('A'), 'x.txt', 'x\n', 1);
  w.chat.say(chat, report(done(1)));
  // Nobody is asked: it merges and publishes by itself.
  await w.wait(() => w.onMain('x.txt') === 'x', 30_000);
  await w.wait(() => w.handle.engine.trainOver(w.train()), 30_000);
  expect(readFileSync(join(w.home, 'released'), 'utf8')).toBe('x\n');
  expect(w.db.listNeedsYou({}).filter((x) => x.payload.reason === 'confirm_departure')).toEqual([]);
  expect(w.db.listNeedsYou({}).filter((x) => x.payload.reason === 'batch_approve')).toHaveLength(sides ? 1 : 0);

  const shown = outline(template(id)).map((x) => x.label);
  // Before the split, in the order of the batch; side by side stands in one place on the page.
  const before = planSteps.map((x) => x.label);
  expect(sides === 2 ? [before.slice(0, 2).join('＋'), ...before.slice(2)] : before).toEqual(shown.slice(0, sides === 2 ? before.length - 1 : before.length));
  expect(before.length).toBe([0, 3, 5][sides]);
  expect(planSteps.every((x) => x.state === 'passed')).toBe(true);
  // The lane and the train, in the order their steps started.
  const ran = (runs: ReturnType<World['flow']['listRuns']>) => runs.filter((x) => x.kind === 'block' || x.block).sort((a, b) => a.started_at - b.started_at).map((x) => x.block);
  const kinds = template(id);
  const order = (list: Array<string | null | undefined>) => list.filter((x, i) => x && list.indexOf(x) === i);
  expect(order(ran(w.flow.listRuns({ taskId: w.lane('A').id })))).toEqual(kinds.lane.map((x) => x.kind));
  expect(order(ran(w.flow.listRuns({ trainId: w.train().id }).filter((x) => !x.task_id)))).toEqual(kinds.train.map((x) => x.kind));
}, 120_000);

it('does not offer a lane begun with a replaced pipeline the one in its place as a newer version', async () => {
  w = await world();
  const chat = await w.begin([{ title: '甲', accept: ['甲能用'], lane: 'A' }]);
  const lane = w.lane('A');
  // As a lane from before holds it: the old id, with the confirmation it had.
  const { lane: steps, train } = template('builtin:train');
  w.flow.pinPipeline('tasks', lane.id, { ...template('builtin:train'), id: 'builtin:research', name: '先调研再做', lane: steps, train });
  await use('builtin:research');
  expect(w.db.getProject(w.projectId)!.pipeline_id).toBe('builtin:research_split');
  const newer = async () => JSON.stringify((await w.get('/api/home')).entries).includes('"newer"');
  expect(await newer()).toBe(false);
  expect(w.flow.pinnedPipeline('tasks', lane.id)).toMatchObject({ id: 'builtin:research', name: '先调研再做', train });
  // Another pipeline chosen since is still said.
  await use('builtin:direct_pr');
  expect(await newer()).toBe(true);
  expect(w.chat.to(chat).length).toBeGreaterThan(0);
});
