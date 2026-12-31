import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { descendantIds, originProblem, type Project, type Session } from '@relay/shared';
import { ProjectTree, type TreeActions } from '../components/ProjectTree';
import { buildProjectTree, laneSummary } from '../utils/projects';

const NOW = Date.now();
let clock = 0;
const chat = (id: string, extra: Partial<Session> = {}): Session => ({
  id, project_id: 'p', task_id: null, runner_mode: 'native', claude_session_id: null, parent_session_id: null, title: id, cwd: '/w',
  status: 'idle', active_subagents: 0, context_pct: 0, cache_ttl_sec: 3600, last_active_at: NOW - (clock += 1000), last_cache_hit_rate: 0,
  total_input_tokens: 0, total_cache_read: 0, total_cache_create: 0, total_output_tokens: 0, total_cost_usd: 0, created_at: NOW, updated_at: NOW, ...extra,
} as Session);
const project = { id: 'p', name: 'relay', cwd: '/w', config: {} } as Project;
const tree = (sessions: Session[], query = '', waiting = new Set<string>()) =>
  buildProjectTree({ projects: [project], hosts: [], sessions, waiting, waitingProjects: new Set(), news: new Set(), pinned: [], hidden: [], query }).machines[0].projects[0];
const ids = (list: Session[]) => list.map(s => s.id);
const noop = () => {};
const actions: TreeActions = { toggle: noop, pickProject: noop, newChat: noop, pickSession: noop, projectMenu: noop, sessionMenu: noop, groupMenu: noop };
const render = (sessions: Session[], open: Record<string, boolean>, active: string | null = null, waiting = new Set<string>()) => {
  const machines = buildProjectTree({ projects: [project], hosts: [], sessions, waiting, waitingProjects: new Set(), news: new Set(), pinned: [], hidden: [], query: '' }).machines;
  return renderToStaticMarkup(<ProjectTree machines={machines} hidden={[]} activeProjectId="p" activeSessionId={active} waiting={waiting} news={new Set()}
    open={{ p: true, ...open }} pinned={[]} searching={false} git={{}} actions={actions} />);
};
const rows = (html: string) => [...html.matchAll(/<li class="tree-chat([^"]*)"(?: style="--depth:(\d+)")?[^>]*>[\s\S]*?<span class="cut grow[^"]*">([^<]*)<\/span>/g)]
  .map(m => `${'  '.repeat(Number(m[2] ?? 0))}${m[3]}`);

describe('lane chats in the side bar', () => {
  const lead = chat('lead');
  const a = chat('laneA', { origin_session_id: 'lead', status: 'running' });
  const b = chat('laneB', { origin_session_id: 'lead', status: 'needs_you' });
  const deep = chat('deep', { origin_session_id: 'laneA', status: 'running' });
  const loose = chat('loose');

  it('lists lane chats under the chat they came from, not next to it', () => {
    const node = tree([lead, a, b, deep, loose]);
    expect(ids(node.chats)).toEqual(['lead', 'loose']);
    expect(ids(node.kids.get('lead')!)).toEqual(['laneA', 'laneB']);
    expect(ids(node.kids.get('laneA')!)).toEqual(['deep']);
    expect(laneSummary('lead', node.kids, new Set())).toMatchObject({ total: 3, running: 2, waiting: 1 });
  });

  it('shows them indented when unfolded, and only the count when folded', () => {
    expect(rows(render([lead, a, b, deep, loose], { lead: true, laneA: true }))).toEqual(['lead', '  laneA', '    deep', '  laneB', 'loose']);
    const folded = render([lead, a, b, deep, loose], { lead: false });
    expect(rows(folded)).toEqual(['lead', 'loose']);
    expect(folded).toContain('aria-label="3 条子对话，2 条在做，1 条需要你"');
    expect(folded).toContain('aria-expanded="false" aria-label="展开「lead」的子对话"');
    // Nobody chose yet: open while something under it waits for you, folded while all is quiet.
    expect(rows(render([lead, a, b], {}))).toEqual(['lead', '  laneA', '  laneB']);
    const quiet = render([lead, chat('done', { origin_session_id: 'lead', status: 'done' })], {});
    expect(rows(quiet)).toEqual(['lead']);
    expect(quiet).toContain('aria-label="1 条子对话"');
    // The one that is open in the work area is never hidden by a choice made before, unless folded by hand.
    expect(rows(render([lead, chat('done', { origin_session_id: 'lead', status: 'done' })], {}, 'done'))).toEqual(['lead', '  done']);
    expect(render([lead, chat('done', { origin_session_id: 'lead', status: 'done' })], { lead: false }, 'done')).toContain('has-sel');
  });

  it('keeps lanes in sight when their chat is archived or gone, and searches flat', () => {
    const archived = { ...lead, archived: true };
    const node = tree([archived, a, b, deep]);
    expect(ids(node.chats)).toEqual(['laneA', 'laneB']);
    expect(ids(node.archived)).toEqual(['lead']);
    expect(ids(node.kids.get('laneA')!)).toEqual(['deep']);
    // An archived lane goes with the archived ones, under its chat when that is archived too.
    const both = tree([archived, { ...a, archived: true }, b]);
    expect(ids(both.archived)).toEqual(['lead']);
    expect(ids(both.kids.get('lead')!)).toEqual(['laneA']);
    expect(ids(both.chats)).toEqual(['laneB']);
    // Deleted: the lane comes to the top.
    expect(ids(tree([a, loose]).chats)).toEqual(['laneA', 'loose']);
    // A search finds lanes by themselves.
    const found = tree([lead, a, b, deep], 'lane');
    expect(ids(found.chats)).toEqual(['laneA', 'laneB']);
    expect(found.kids.size).toBe(0);
  });

  it('keeps groups and pins working, and never loses chats to a loop', () => {
    const grouped = tree([{ ...lead, group_name: '后端' }, a, { ...loose, pinned: true }]);
    expect(grouped.groups.map(([name, list]) => [name, ids(list)])).toEqual([['后端', ['lead']]]);
    expect(ids(grouped.kids.get('lead')!)).toEqual(['laneA']);
    expect(ids(grouped.chats)).toEqual(['loose']);
    const pinnedLane = tree([lead, chat('x', { origin_session_id: 'lead' }), chat('y', { origin_session_id: 'lead', pinned: true })]);
    expect(ids(pinnedLane.kids.get('lead')!)).toEqual(['y', 'x']);
    const looped = tree([chat('l1', { origin_session_id: 'l2' }), chat('l2', { origin_session_id: 'l1' }), chat('l3', { origin_session_id: 'l1' })]);
    expect(ids(looped.chats).sort()).toEqual(['l1', 'l2']);
    expect(ids(looped.kids.get('l1')!)).toEqual(['l3']);
  });

  it('refuses a move that would make a loop', () => {
    const list = [lead, a, deep, loose, chat('far', { project_id: 'q' })];
    expect(originProblem(list, 'loose', 'deep')).toBeNull();
    expect(originProblem(list, 'laneA', null)).toBeNull();
    expect(originProblem(list, 'lead', 'lead')).toBe('不能放在自己下面');
    expect(originProblem(list, 'lead', 'deep')).toBe('不能放在它自己的子对话下面');
    expect(originProblem(list, 'lead', 'far')).toBe('只能放在同一个项目的对话下面');
    expect(originProblem(list, 'lead', 'gone')).toBe('要放到的那条对话不存在');
    expect([...descendantIds(list, 'lead')].sort()).toEqual(['deep', 'laneA']);
  });
});
