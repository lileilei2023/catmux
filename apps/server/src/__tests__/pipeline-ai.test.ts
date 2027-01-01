import { afterEach, expect, it } from 'vitest';
import { asTemplate, diffBlocks, fillTemplate, riskyCommand, type Pipeline, type PipelineBlock, type PipelineProposal, type Trial } from '@relay/shared';
import { world, type World } from './flow-world.js';

let w: World;
afterEach(async () => { await w?.close(); });
const answer = (x: object) => '看完了。\n\n```relay-pipeline\n' + JSON.stringify({ commands: {}, notes: [], ...x }) + '\n```';
const step = (name: string, command: string, extra: object = {}): PipelineBlock => ({ kind: 'custom', on: true, name, command, onFail: 'stop', ...extra });
const proposal = () => w.cards('pipeline_ready').at(-1)?.payload.proposal as PipelineProposal | undefined;
const list = async (): Promise<Pipeline[]> => (await w.get(`/api/pipelines?projectId=${w.projectId}`)).pipelines;
const assist = (body: object) => w.post(`/api/projects/${w.projectId}/pipelines/assist`, body);
const apply = (body: object) => w.post(`/api/projects/${w.projectId}/pipelines/apply`, { need_id: w.cards('pipeline_ready').at(-1)?.id, ...body });
const project = () => w.db.getProject(w.projectId)!;

it('makes pipelines for a project, which count once the user has picked them', async () => {
  w = await world({ files: { 'package.json': '{"scripts":{"test":"true"}}' } });
  const res = await assist({ text: '改数据库先问我', agent_cli: 'codex' });
  expect(res.statusCode).toBe(202);
  const { session_id } = res.json();
  expect(w.db.getSession(session_id)).toMatchObject({ agent_cli: 'codex', title: '生成流水线' });
  expect(w.chat.to(session_id)[0]).toMatch(/改数据库先问我[\s\S]*testCmd（测试）：npm run test/);
  expect((await assist({ text: '' })).statusCode).toBe(409);
  const before = (await list()).length;
  w.chat.say(session_id, answer({
    commands: { testCmd: 'npm test', releaseCmd: 'npm publish' }, notes: ['没有端到端测试'],
    pipelines: [
      { name: '快速', why: '小改动', lane: ['prepare', 'develop', 'check', 'open_pr'] },
      // Out of order, and without the merge the train relies on.
      { name: '日常', why: '平时', lane: [{ kind: 'check' }, { kind: 'prepare' }, { kind: 'develop' }, { kind: 'custom', command: 'npm run web', paths: ['web/**'] }], train: ['merge', 'confirm'] },
      { name: '坏的', lane: [{ kind: 'dance' }] },
    ],
  }));
  await w.wait(proposal);
  expect(proposal()).toMatchObject({ base: null, commands: { testCmd: 'npm test' }, pipelines: [{ name: '快速' }, { name: '日常' }] });
  expect(proposal()!.commands.releaseCmd).toBeUndefined();
  expect(proposal()!.notes.join()).toContain('坏的');
  expect(proposal()!.pipelines[1].lane.map((x) => x.kind)).toEqual(['prepare', 'develop', 'check', 'custom', 'merge']);
  expect(proposal()!.pipelines[1].train.map((x) => x.kind)).toEqual(['confirm', 'merge']);
  expect(await list()).toHaveLength(before);
  expect(project().config.testCmd).toBeFalsy();

  const out = await apply({ keep: [0], use: 1, commands: true });
  expect(out.statusCode).toBe(200);
  expect((await list()).slice(before).map((x) => x.name)).toEqual(['快速', '日常']);
  expect(project()).toMatchObject({ pipeline_id: out.json().pipeline_id, config: { testCmd: 'npm test' } });
  expect((await apply({ keep: [0], use: null })).statusCode).toBe(409);
}, 30_000);

it('changes one step in the same chat, and nothing when it is turned down or nothing was asked', async () => {
  w = await world();
  const mine: Pipeline = (await w.post('/api/pipelines', { project_id: w.projectId, name: '我的', lane: [{ kind: 'prepare', on: true }, { kind: 'develop', on: true }, { kind: 'check', on: true }, step('网页', 'x')], train: [] })).json();
  const { session_id } = (await assist({ text: '只在改网页时跑', pipeline_id: mine.id, step: { column: 'lane', index: 3 } })).json();
  expect(w.chat.to(session_id)[0]).toMatch(/第 4 步「网页」/);
  const next = mine.lane.map((x) => (x.kind === 'custom' ? { ...x, paths: ['web/**'] } : x));
  w.chat.say(session_id, answer({ pipelines: [{ name: '我的', why: '加了条件', lane: next, train: [] }] }));
  await w.wait(proposal);
  const diff = diffBlocks(proposal()!.before!.lane, proposal()!.pipelines[0].lane);
  expect(diff.map((x) => x.how)).toEqual(['same', 'same', 'same', 'changed']);
  expect(w.flow.getPipeline(mine.id)!.lane[3].paths).toBeUndefined();
  expect((await apply({})).statusCode).toBe(200);
  // The step keeps its id, so its earlier runs stay its own.
  expect(w.flow.getPipeline(mine.id)!.lane[3]).toMatchObject({ id: mine.lane[3].id, paths: ['web/**'] });

  const again = await assist({ text: '删掉网页', pipeline_id: mine.id });
  expect(again.json().session_id).toBe(session_id);
  expect(w.chat.to(session_id)).toHaveLength(2);
  expect(w.chat.to(session_id)[1].length).toBeLessThan(w.chat.to(session_id)[0].length);
  w.chat.say(session_id, answer({ pipelines: [{ name: '我的', lane: w.flow.getPipeline(mine.id)!.lane, train: [] }] }));
  expect(w.cards('pipeline_ready')).toHaveLength(0);

  const other = await w.say('随便聊聊');
  w.chat.say(other, answer({ pipelines: [{ name: '混进来', lane: ['prepare', 'develop'] }] }));
  expect(w.cards('pipeline_ready')).toHaveLength(0);
  // A chat somebody works in can be asked as well.
  expect((await assist({ text: '加审查', pipeline_id: 'builtin:direct_pr', session_id: other })).json().session_id).toBe(other);
  w.chat.say(other, answer({ pipelines: [{ name: '独立 PR', lane: ['prepare', 'develop', 'check', 'review', 'open_pr'] }] }));
  await w.wait(proposal);
  w.db.updateProject(w.projectId, { pipeline_id: 'builtin:direct_pr' });
  const made = (await apply({})).json().pipeline_id;
  expect(w.flow.getPipeline('builtin:direct_pr')!.lane.some((x) => x.kind === 'review')).toBe(false);
  expect(project().pipeline_id).toBe(made);
}, 30_000);

it('shares a pipeline without the commands of its project, and tells copies about changes', async () => {
  w = await world();
  const lane = [{ kind: 'prepare', on: true }, { kind: 'develop', on: true }, { kind: 'check', on: true }, step('单元测试', 'npm test -w a'), step('截图', 'shot')];
  const mine: Pipeline = (await w.post('/api/pipelines', { project_id: w.projectId, name: '我的', lane, train: [] })).json();
  const shared: Pipeline = (await w.post(`/api/pipelines/${mine.id}/share`)).json();
  expect(shared).toMatchObject({ project_id: null });
  expect(JSON.stringify(shared.lane)).not.toMatch(/npm test|shot/);
  const other = (await w.post('/api/projects', { name: '另一个', cwd: w.home })).json();
  w.db.updateProject(other.id, { config: { testCmd: 'pytest' } });
  const used = (await w.post(`/api/pipelines/${shared.id}/use`, { project_id: other.id })).json();
  expect(used.open).toEqual(['截图']);
  expect(used.pipeline.lane.slice(3)).toMatchObject([{ name: '单元测试', command: 'pytest', on: true }, { name: '截图', on: false }]);
  expect(w.db.getProject(other.id)!.pipeline_id).toBe(used.pipeline.id);

  const extras = (id: string) => w.get(`/api/projects/${id}/pipeline-extras`);
  expect((await extras(other.id)).news).toEqual({});
  await new Promise((r) => setTimeout(r, 5));
  const put = await w.handle.app.inject({ method: 'PUT', url: `/api/pipelines/${shared.id}`, payload: { ...shared, lane: [...shared.lane, { kind: 'open_pr', on: true }] } });
  expect(put.statusCode).toBe(200);
  const { news } = await extras(other.id);
  expect(news[used.pipeline.id].draft.lane.map((x: PipelineBlock) => x.command ?? x.kind)).toEqual(['prepare', 'develop', 'check', 'pytest', 'custom', 'open_pr']);
  expect(w.flow.getPipeline(used.pipeline.id)!.lane).toHaveLength(5);
  await w.post(`/api/projects/${other.id}/template-seen`, { pipeline_id: used.pipeline.id });
  expect((await extras(other.id)).news).toEqual({});
}, 30_000);

it('tries commands in a checkout of their own, and never one that publishes', async () => {
  w = await world();
  const start = await w.post(`/api/projects/${w.projectId}/trial`, { commands: [{ command: 'test -f a.txt && echo x > made', label: '好' }, { command: 'echo 坏了; exit 3', label: '坏' }, { command: 'npm publish', label: '发' }] });
  expect(start.statusCode).toBe(202);
  let trial!: Trial;
  for (let i = 0; i < 200; i += 1) { trial = (await w.get(`/api/projects/${w.projectId}/pipeline-extras`)).trial; if (!trial.running) break; await new Promise((r) => setTimeout(r, 50)); }
  expect(trial).toMatchObject({ problem: null, steps: [{ state: 'passed' }, { state: 'failed', tail: '坏了' }, { state: 'skipped' }] });
  expect(w.git('status', '--porcelain')).toBe('');
  expect(w.git('worktree', 'list').split('\n')).toHaveLength(1);
  expect(['npm run deploy', 'git push', 'ssh x', 'npx prisma migrate deploy'].every(riskyCommand)).toBe(true);
  expect(['npm test', 'npm run lint && npm run typecheck'].some(riskyCommand)).toBe(false);
}, 30_000);

const quota = (agent: string, five: number, week = 1) => w.handle.engine.ctx.limits['stored'].set(`/${agent}`, {
  plan: null, five_hour: { used_pct: five, resets_at: Date.now() + 3_600_000 }, seven_day: { used_pct: week, resets_at: Date.now() + 9e7 }, updated_at: Date.now(), since: Date.now() });

it('begins nothing new past the quota, and goes on when told to', async () => {
  w = await world();
  quota('claude', 93);
  const chat = await w.say('做这个');
  const plan = (title: string, lane: string) => '```relay-plan\n' + JSON.stringify({ items: [{ title, accept: [], lane }] }) + '\n```';
  w.chat.say(chat, plan('甲', 'A'));
  const entry = async () => (await w.get('/api/home')).entries[0];
  await w.wait(() => w.lane('A') && w.flow.outbox(w.lane('A').id));
  expect((await entry()).hold).toMatchObject({ window: 'five_hour', used_pct: 93, limit_pct: 90 });
  expect((await entry()).step).toContain('重置后自动继续');
  const sent = w.chat.to(chat).length;
  await w.post(`/api/projects/${w.projectId}/quota-go`);
  await w.wait(() => w.chat.to(chat).length === sent + 1);
  expect((await entry()).hold).toBeUndefined();

  // The week is for a person to decide.
  quota('claude', 1, 97);
  w.commit(w.lane('A'), 'a.txt', 'x\n', 1);
  w.chat.say(chat, plan('乙', 'B'));
  const card = await w.wait(() => w.cards('lane_blocked')[0]);
  expect(card.payload).toMatchObject({ quota: true });
  const before = w.chat.to(chat).length;
  await w.post(`/api/tasks/${card.task_id}/retry`);
  await w.wait(() => w.chat.to(chat).length === before + 1);
  expect(w.cards('lane_blocked')).toEqual([]);
}, 40_000);

it('a template keeps the order, and a step finds the command of the project', () => {
  const p = { name: 'x', lane: [step('类型检查', 'tsc', { paths: ['a/**'] }), step('端到端测试', 'e2e')], train: [] };
  const t = asTemplate(p);
  expect(t.lane.every((x) => !x.command && !x.paths)).toBe(true);
  const { draft, open } = fillTemplate(t, [], { typecheckCmd: 'mypy .', testCmd: 'pytest' });
  expect(draft.lane.map((x) => x.command)).toEqual(['mypy .', undefined]);
  expect(open).toEqual(['端到端测试']);
});
