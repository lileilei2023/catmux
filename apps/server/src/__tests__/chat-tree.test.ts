// Lane chats under the chat they were sent out from.

import { afterEach, expect, it } from 'vitest';
import type { Session, SseEnvelope } from '@relay/shared';
import { world, type World } from './flow-world.js';

let w: World;
afterEach(async () => { await w?.close(); });

const chat = async (title: string): Promise<Session> =>
  (await w.post('/api/sessions', { project_id: w.projectId, title })).json().session;
const patch = (id: string, payload: object) => w.handle.app.inject({ method: 'PATCH', url: `/api/sessions/${id}`, payload });
const origin = (id: string) => w.db.getSession(id)?.origin_session_id ?? null;
const need = (session_id: string | null, title = '加一个按钮') => w.flow.createItem({ project_id: w.projectId, title, accept: ['能点'], session_id, source: 'chat' });

it('puts a chat opened for the requirements of another chat under that chat, by itself', async () => {
  w = await world();
  const before = await chat('早就有的对话');
  await new Promise((r) => setTimeout(r, 5));
  const lead = await chat('发起的对话');
  // A chat that cannot build them any more: a new one is opened, and goes under the chat they came from.
  const first = need(lead.id, '第一项');
  await patch(lead.id, { archived: true });
  const res = await w.post('/api/items/start', { ids: [first.id] });
  expect(res.statusCode, res.body).toBe(202);
  const opened = (res.json() as { session: Session }).session;
  expect(opened.id).not.toBe(lead.id);
  expect(origin(opened.id)).toBe(lead.id);
  await patch(lead.id, { archived: false });

  // A chat made for them afterwards and chosen to build them goes under it too.
  await new Promise((r) => setTimeout(r, 5));
  const second = need(lead.id, '第二项');
  await new Promise((r) => setTimeout(r, 5));
  const lane = await chat('lane A');
  expect((await w.post('/api/items/start', { ids: [second.id], session_id: lane.id })).statusCode).toBe(202);
  expect(origin(lane.id)).toBe(lead.id);

  // One that was in use before stays where it is.
  const third = need(lead.id, '第三项');
  expect((await w.post('/api/items/start', { ids: [third.id], session_id: before.id })).statusCode).toBe(202);
  expect(origin(before.id)).toBeNull();

  // Without a chat they came from, a new chat stays on top.
  const loose = need(null, '没有来源的');
  const alone = (await w.post('/api/items/start', { ids: [loose.id] })).json() as { session: Session };
  expect(origin(alone.session.id)).toBeNull();
}, 30_000);

it('moves a chat under another one and back, but never under itself or its own lanes', async () => {
  w = await world();
  const a = await chat('A'); const b = await chat('B'); const c = await chat('C');
  expect((await patch(b.id, { origin_session_id: a.id })).json().origin_session_id).toBe(a.id);
  expect((await patch(c.id, { origin_session_id: b.id })).statusCode).toBe(200);
  const refused = async (id: string, to: string, why: string) => {
    const res = await patch(id, { origin_session_id: to });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe(why);
  };
  await refused(a.id, a.id, '不能放在自己下面');
  await refused(a.id, c.id, '不能放在它自己的子对话下面');
  await refused(a.id, 'ses_nothere', '要放到的那条对话不存在');
  const other = w.db.createProject({ name: 'Q', cwd: `${w.cwd}/q` });
  const elsewhere = w.db.createSession({ project_id: other.id, runner_mode: 'native', title: 'X', cwd: w.cwd });
  await refused(a.id, elsewhere.id, '要放到的那条对话不存在');
  expect((await patch(a.id, { origin_session_id: 42 })).statusCode).toBe(400);
  expect(origin(a.id)).toBeNull();
  // Out again, and the rest of a change still applies.
  const out = (await patch(c.id, { origin_session_id: null, title: 'C2' })).json() as Session;
  expect([out.origin_session_id, out.title]).toEqual([null, 'C2']);
  // Asked for at creation.
  expect((await w.post('/api/sessions', { project_id: w.projectId, title: 'D', origin_session_id: a.id })).json().session.origin_session_id).toBe(a.id);
  expect((await w.post('/api/sessions', { project_id: w.projectId, title: 'E', origin_session_id: elsewhere.id })).statusCode).toBe(400);
});

it('hands the lanes of a deleted chat to the chat above it, and tells the page', async () => {
  w = await world();
  const top = await chat('top'); const mid = await chat('mid'); const leaf = await chat('leaf'); const other = await chat('other');
  await patch(mid.id, { origin_session_id: top.id });
  await patch(leaf.id, { origin_session_id: mid.id });
  await patch(other.id, { origin_session_id: mid.id });
  const seen: SseEnvelope[] = [];
  w.handle.sse.listen((e) => seen.push(e));
  expect((await w.handle.app.inject({ method: 'DELETE', url: `/api/sessions/${mid.id}` })).statusCode).toBe(200);
  expect([origin(leaf.id), origin(other.id)]).toEqual([top.id, top.id]);
  const told = seen.filter((e) => e.type === 'session').map((e) => (e.data as Session));
  expect(told.map((x) => [x.id, x.origin_session_id]).sort()).toEqual([[leaf.id, top.id], [other.id, top.id]].sort());
  await w.handle.app.inject({ method: 'DELETE', url: `/api/sessions/${top.id}` });
  expect([origin(leaf.id), origin(other.id)]).toEqual([null, null]);
  // Kept across a restart.
  await patch(leaf.id, { origin_session_id: other.id });
  await w.restart();
  expect(origin(leaf.id)).toBe(other.id);
}, 30_000);
