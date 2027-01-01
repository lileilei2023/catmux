import { expect, it } from 'vitest';
import type { Artifact, Session } from '@relay/shared';
import { artifactSections } from '../utils/artifacts';
import { buildProjectTree } from '../utils/projects';

const art = (path_or_ref: string, more: Partial<Artifact> = {}) => ({ id: Math.random(), kind: 'file_edit', path_or_ref, summary: null, meta: {}, created_at: 1, ...more }) as unknown as Artifact;

it('sorts what a chat left behind by what it is for, then by folder', () => {
  const list = artifactSections([
    art('/private/tmp/x/scratchpad/shots/1.png'), art('/tmp/relay-upload.AbC/image.png'), art('/tmp/relay-upload.DeF/image.png'),
    art('/work/app/src/a.ts'), art('/work/app/src/b.ts'), art('/work/app/README.md'), art('docs/plan.md'),
    art('/Users/me/.relay/out/ses_1/报告.pdf'), art('/Users/me/.relay/out/ses_1/图/1.png'), art('/work/app/x.md', { meta: { group: '设计' } } as never),
    art('abc', { kind: 'gate_report' }),
  ], ['/work/app']);
  expect(list.map(s => [s.label, s.count, s.folders.map(f => `${f.name}:${f.items.length}`)])).toEqual([
    ['给你看的', 2, [':1', '图:1']], ['设计', 1, [':1']], ['改过的文件', 4, ['项目根目录:1', 'docs:1', 'src:2']],
    ['检查报告', 1, [':1']], ['你发的附件', 2, [':2']], ['临时文件', 1, ['scratchpad/shots:1']]]);
});

it('keeps chats opened next to another one on its row', () => {
  const chat = (id: string, more: Partial<Session> = {}) => ({ id, project_id: 'p', title: id, status: 'idle', created_at: 1, last_active_at: 1, ...more }) as Session;
  const sessions = [chat('root'), chat('side', { origin_session_id: 'root', side: true }), chat('lane', { origin_session_id: 'side' }),
    chat('left', { origin_session_id: 'gone', side: true }), chat('away', { origin_session_id: 'root', side: true, archived: true })];
  const tree = (query = '') => buildProjectTree({ projects: [{ id: 'p', name: 'P' } as never], hosts: [], sessions, waiting: new Set(), waitingProjects: new Set(), news: new Set(), pinned: [], hidden: [], query }).machines[0].projects[0];
  const node = tree();
  expect(node.chats.map(s => s.id).sort()).toEqual(['left', 'root']);
  expect(node.sides.get('root')!.map(s => s.id)).toEqual(['side']);
  // What the side chat sent out is under the row both share.
  expect(node.kids.get('root')!.map(s => s.id)).toEqual(['lane']);
  expect(node.archived.map(s => s.id)).toEqual(['away']);
  expect(tree('side').chats.map(s => s.id)).toEqual(['side']);
});
