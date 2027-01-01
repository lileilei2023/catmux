import { afterEach, expect, it } from 'vitest';
import { rootOf, sidesOf } from '@relay/shared';
import { claudeSettingsArg } from '../runners/claude-settings.js';
import { world, type World } from './flow-world.js';

let w: World;
afterEach(async () => { await w?.close(); });
const open = async (body: object = {}) => (await w.post('/api/sessions', { project_id: w.projectId, ...body }));
const list = () => w.db.listSessions({ projectId: w.projectId });

it('opens a chat next to another one, never next to a tab of it, and keeps it when that one goes', async () => {
  w = await world();
  const root = (await open({ title: '主' })).json().session;
  expect(root.side).toBe(false);
  const a = (await open({ agent_cli: 'codex', side: true, origin_session_id: root.id })).json().session;
  const b = (await open({ agent_cli: 'agy', side: true, origin_session_id: a.id })).json().session;
  expect([a, b].map((x) => [x.side, x.origin_session_id])).toEqual([[true, root.id], [true, root.id]]);
  expect(sidesOf(list(), list().find((x) => x.id === root.id)!).map((x) => x.id)).toEqual([a.id, b.id]);
  expect((await open({ side: true })).statusCode).toBe(400);
  // Sent out from a chat, without being a tab of it.
  const lane = (await open({ origin_session_id: root.id })).json().session;
  expect(rootOf(list(), lane).id).toBe(lane.id);

  const patch = await w.handle.app.inject({ method: 'PATCH', url: `/api/sessions/${b.id}`, payload: { origin_session_id: null } });
  expect(patch.json()).toMatchObject({ side: false, origin_session_id: null });
  await w.restart();
  expect(w.db.getSession(a.id)!.side).toBe(true);
  await w.handle.app.inject({ method: 'DELETE', url: `/api/sessions/${root.id}` });
  expect(w.db.getSession(a.id)).toMatchObject({ side: false, origin_session_id: null });
}, 20_000);

it('lets Claude read and write only the files of its folder for deliverables', () => {
  const allow = (relayOut?: string) => JSON.parse(claudeSettingsArg({ relayOut, fastMode: false })!).permissions?.allow;
  expect(allow('/h/.relay/out/ses_1')).toEqual(['Read(//h/.relay/out/ses_1/**)', 'Edit(//h/.relay/out/ses_1/**)']);
  expect(allow()).toBeUndefined();
  expect(allow('/h/*/out')).toBeUndefined();
});
