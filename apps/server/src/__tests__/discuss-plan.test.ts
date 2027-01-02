import { afterEach, expect, it } from 'vitest';
import { BUILTIN_PIPELINES, discussBrief, discussNote, laneSteps, parsePipelineAnswer, validatePipeline, type Pipeline } from '@relay/shared';
import { draftOf } from '../scheduler/pipeline-draft.js';
import { world, type World } from './flow-world.js';

let w: World | undefined;
afterEach(async () => { await w?.close(); w = undefined; });
const shipped = () => structuredClone(BUILTIN_PIPELINES.find((x) => x.id === 'builtin:discuss')!);
const claude = { agent_cli: 'claude' as const, model: 'opus' };
const send = (chat: string, text: string, flow: string) => w!.post(`/api/sessions/${chat}/messages`, { text, flow });

it('tells a Claude chat to have the plan talked over, and again only when that changed', async () => {
  w = await world();
  const chat = await w.begin([{ title: '甲', accept: [], lane: 'A' }]);
  const last = () => w!.chat.to(chat).at(-1)!;
  w.db.updateProject(w.projectId, { pipeline_id: 'builtin:discuss' });
  await send(chat, '加个登录页', 'auto');
  expect(last()).toContain('一个独立的 Claude 和一个独立的 Codex');
  expect(last()).toContain('再用提问工具问');
  const stored = w.db.listEvents(chat).filter((e) => e.kind === 'user').at(-1)!.payload;
  expect(stored).toMatchObject({ text: '加个登录页', flow: 'auto', discuss: { rounds: 3, ask: true } });
  await send(chat, '再加一个', 'auto');
  expect(last()).toBe('再加一个');
  // Called off once, when the project goes back to a pipeline without it.
  w.db.updateProject(w.projectId, { pipeline_id: 'builtin:train' });
  await send(chat, '换颜色', 'auto');
  expect(last()).toContain('不再需要');
  await send(chat, '换字体', 'auto');
  expect(last()).toBe('换字体');
}, 30_000);

it('is no step of a lane, which starts with its worktree as before', async () => {
  w = await world();
  w.db.updateProject(w.projectId, { pipeline_id: 'builtin:discuss' });
  await w.begin([{ title: '甲', accept: [], lane: 'A' }]);
  expect(w.lane('A').worktree_path).toBeTruthy();
  expect(w.handle.engine.blockOf(w.lane('A'))?.kind).toBe('develop');
  expect(laneSteps(shipped().lane).map((x) => x.kind)).toEqual(['prepare', 'develop', 'check', 'open_pr', 'merge']);
}, 30_000);

it('writes commands both sides can be started with', () => {
  const note = discussNote(discussBrief({ kind: 'discuss', on: true, model: 'claude-opus-5-5', effort: 'max', codexModel: 'gpt-6.3-astra', codexEffort: 'xhigh', rounds: 2, ask: false, prompt: '老数据能用' }, claude)!);
  expect(note).toContain('subagent_type 参数写 saidone-claude-opus-5-5，effort 参数写 max');
  expect(note.match(/-m gpt-6\.3-astra -c model_reasoning_effort=xhigh/g)).toHaveLength(2);
  expect(note).toContain('最多 2 轮');
  expect(note).toContain('老数据能用');
  expect(note).not.toContain('按计划开始做、先改计划');
  expect(discussBrief(shipped().lane[0], { agent_cli: 'codex' })).toBeUndefined();
});

it('keeps only what is known, stands first and only once', () => {
  const p = shipped();
  const draft = draftOf({ ...p, lane: [{ ...p.lane[0], codexModel: 'x; rm -rf /', codexEffort: 'high', rounds: 99, ask: false, command: '' }, ...p.lane.slice(1)] })!;
  expect(draft.lane[0]).toEqual({ kind: 'discuss', on: true, model: 'opus', effort: 'high', codexEffort: 'high', rounds: 5, ask: false });
  expect(validatePipeline(p)).toEqual([]);
  const wrong = (lane: Pipeline['lane']) => validatePipeline({ ...p, lane });
  expect(wrong([...p.lane.slice(1, 3), p.lane[0], ...p.lane.slice(3)])).toContain('「讨论计划」要放在最前面');
  expect(wrong([p.lane[0], ...p.lane])).toContain('「讨论计划」只能有一个');
  const answer = '```relay-pipeline\n{"pipelines":[{"name":"x","lane":["prepare","develop","check",{"kind":"discuss","rounds":2}],"train":[]}]}\n```';
  expect(parsePipelineAnswer(answer, draftOf)!.pipelines[0].lane[0]).toMatchObject({ kind: 'discuss', rounds: 2, model: 'opus' });
});
