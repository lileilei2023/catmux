import { describe, expect, it } from 'vitest';
import { BUILTIN_PIPELINES, TEMPLATE_IDS, pipelineCautions, validatePipeline, type Train, type TrainLane, type HomeEntry, type Item, type NeedsYouItem, type Project, type PullRequest, type RemoteHost, type Run, type Session, type SessionEvent } from '@relay/shared';
import { contextTokens, dueCacheReminders, hasNews, onceStore } from '../utils/attention';
import { parseDiff } from '../utils/diff';
import { formatAgo, formatDay, formatWan } from '../utils/format';
import { deletionText, departs, fromDeletedSession, fromDeletedTask, groupHome, homeSnapshots, needsAbout, needTasks, splitIntake, statusGroups, withoutNeeds } from '../utils/home';
import { COLUMN_KINDS, addBlock, canAdd, moveBlock } from '../utils/pipeline';
import { contextUse, limitView, limitsOf } from '../utils/limits';
import { buildProjectTree, projectBadge } from '../utils/projects';
import { groupSteps, joinSubagents } from '../utils/steps';
import { foldLog, modelName, repeatsLastReply } from '../utils/runLog';
import { buildTimeline, buildTrainTimeline } from '../utils/timeline';
import { moveTo } from '../utils/batch';
import { cronText, fromCron, toCron } from '../utils/clock';
import { filterPool } from '../utils/pool';
import { stepTo } from '../utils/trail';
import { offeredPipelines, pipelineInUse } from '../utils/pipeline-in-use';

const item = (number: number, extra: Partial<Item> = {}): Item => ({
  id: `i${number}`, number, project_id: 'p', title: `t${number}`, accept: [], session_id: 's', task_id: null, train_id: null, status: 'doing',
  note: null, verify: null, commit_sha: null, seen_at: 0, created_at: 100, updated_at: number, closed_at: null,
  priority: 'P2', priority_by: 'default', source: 'manual', issue_number: null, issue_url: null, issue_author: null, labels: [], external: false, confirmed_at: null, ...extra,
});
const entry = (it: Item, group: HomeEntry['group'], needs: NeedsYouItem[] = []): HomeEntry => ({ item: it, group, step: '', unseen: false, needs_you: needs });
const need = (id: string, payload: Record<string, unknown>, extra: Partial<NeedsYouItem> = {}): NeedsYouItem => ({
  id, session_id: 's', task_id: null, kind: 'blocked', title: id, payload, status: 'pending', resolution: null, created_at: 1, resolved_at: null, ...extra,
});
const ids = (list: HomeEntry[]) => list.map(e => e.item.id);

it('shows what was done by hand between everything else', () => {
  const it8 = item(8, { created_at: 1 });
  const rows = buildTimeline({ item: it8, runs: [], pull_requests: [], train: null, entry: entry(it8, 'active'),
    log: [{ id: 1, item_id: 'i8', at: 5, action: 'pool', note: '先不做', detail: '分支都留着' }] });
  expect(rows.map(r => r.kind)).toEqual(['state', 'action']);
});

it('names the requirements that stop when their chat is deleted', () => {
  expect(deletionText('登录', [])).not.toContain('需求');
  expect(deletionText('登录', null)).toContain('没能读到');
  const text = deletionText('登录', [item(8), item(11)]);
  expect(text).toContain('有 2 项需求还没做完');
  expect(text.split('\n').slice(-2)).toEqual(['#8 t8', '#11 t11']);
});

describe('groups of the home page', () => {
  const asks = need('go', { reason: 'confirm_departure', trainId: 'T' }, { kind: 'review', created_at: 2 });
  const stuck = need('stuck', { reason: 'lane_blocked', taskId: 'L' });

  it('asks once for a train and once for a lane, however many requirements they carry', () => {
    const out = groupHome([
      entry(item(1, { task_id: 'A', train_id: 'T', status: 'ready' }), 'needs_you', [asks]),
      entry(item(2, { task_id: 'A', train_id: 'T', status: 'ready' }), 'needs_you', [asks]),
      entry(item(3, { task_id: 'L', status: 'blocked' }), 'needs_you', [stuck]),
      entry(item(4, { task_id: 'L', status: 'blocked' }), 'needs_you', [stuck]),
      entry(item(5), 'active'), entry(item(6, { status: 'todo' }), 'active'), entry(item(7, { status: 'done' }), 'done'),
    ], []);
    expect(out.needs.map(b => [b.key, ids(b.entries)])).toEqual([['go', ['i1', 'i2']], ['stuck', ['i4', 'i3']]]);
    expect(ids(out.ready)).toEqual(['i2', 'i1']);
    expect(ids(out.active)).toEqual(['i5']);
    expect(ids(out.todo)).toEqual(['i6']);
    expect(ids(out.done)).toEqual(['i7']);
  });
  it('lists the same groups in one column, without empty ones', () => {
    const elsewhere = need('elsewhere', { reason: 'lane_blocked', taskId: 'Z' });
    const permission = need('perm', { toolName: 'Bash' }, { kind: 'permission' });
    const list = [
      entry(item(1, { task_id: 'A', train_id: 'T', status: 'ready' }), 'needs_you', [asks]),
      entry(item(3, { task_id: 'L', status: 'blocked' }), 'needs_you', [stuck]),
      entry(item(5, { status: 'doing' }), 'active'), entry(item(6, { status: 'todo' }), 'active'),
      entry(item(7, { status: 'done' }), 'done'), entry(item(8, { status: 'cancelled' }), 'done'),
    ];
    const shown = (entries: HomeEntry[]) => statusGroups(groupHome(entries, needsAbout(entries, [asks, stuck, elsewhere, permission])))
      .map(g => [g.title, ids(g.entries), g.trains.map(n => n.id)]);
    expect(shown(list)).toEqual([
      ['需要你', ['i3'], ['go']], ['进行中', ['i5'], []], ['等发车', ['i1'], []], ['已计划（还没开始）', ['i6'], []], ['已关闭', ['i8', 'i7'], []],
    ]);
    expect(shown(list.slice(2, 3))).toEqual([['进行中', ['i5'], []]]);
    expect(shown([])).toEqual([]);
  });
  it('keeps every open question that no requirement explains', () => {
    const permission = need('perm', { toolName: 'Bash' }, { kind: 'permission', session_id: 'other' });
    const out = groupHome([entry(item(1), 'needs_you', [permission])], [permission]);
    expect(out.needs.map(b => [b.need?.id, ids(b.entries)])).toEqual([['perm', []]]);
    expect(ids(out.active)).toEqual(['i1']);
  });
  it('puts all lanes of an interrupted chat into one block', () => {
    const cut = need('cut', { reason: 'lane_blocked', taskId: 'A', taskIds: ['A', 'B'] }, { task_id: 'A' });
    const out = groupHome([entry(item(1, { task_id: 'A' }), 'needs_you', [cut]), entry(item(2, { task_id: 'B' }), 'needs_you', [cut])], []);
    expect(out.needs.map(b => ids(b.entries))).toEqual([['i2', 'i1']]);
    expect(needTasks(cut)).toEqual(['A', 'B']);
  });
  it('tells a train that is ready from one that got stuck', () => {
    expect(departs(asks)).toBe(true);
    expect(departs({ ...asks, payload: { ...asks.payload, stopped: true } })).toBe(false);
  });
  it('believes the stream over the older list', () => {
    const list = [entry(item(1, { task_id: 'L', status: 'blocked' }), 'needs_you', [stuck])];
    const out = groupHome(list, [{ ...stuck, status: 'resolved' }]);
    expect(out.needs).toEqual([{ key: 'L', need: null, entries: list }]);   // still blocked, so it is not lost
    const fresh = groupHome([entry(item(1, { task_id: 'L' }), 'active')], [stuck]);
    expect(fresh.needs.map(b => ids(b.entries))).toEqual([['i1']]);
    expect(fresh.active).toEqual([]);
  });
  it('drops old home and card responses during a burst of notifications or a reconnect', async () => {
    const snapshots = homeSnapshots();
    let shown = 'running';
    const read = (value: string) => {
      const current = snapshots.request();
      return () => { if (current()) shown = value; };
    };
    const beforeStop = read('running');
    snapshots.invalidate(); // task stopped, before the debounced refresh starts
    beforeStop();
    const beforeDelete = read('needs you');
    snapshots.invalidate(); // task and session deleted
    snapshots.invalidate(); // disconnect/reconnect
    const afterReconnect = read('pool');
    afterReconnect();
    beforeDelete();
    beforeStop();
    expect(shown).toBe('pool');
  });
  it('clears deleted session and task cards from cached entries before the next snapshot', () => {
    const permission = need('perm', {}, { kind: 'permission', session_id: 'deleted' });
    const second = need('safe', {}, { kind: 'question', session_id: 'live' });
    const blocked = need('stopped', { reason: 'lane_blocked', taskId: 'L' }, { task_id: 'L', session_id: 'task:L' });
    const pool = entry(item(3, { status: 'todo', task_id: null }), 'active');
    const list = [entry(item(1), 'needs_you', [permission]), entry(item(2, { task_id: 'L' }), 'needs_you', [blocked, second]), pool];
    const removed = (card: NeedsYouItem) => fromDeletedSession(card, 'deleted') || fromDeletedTask(card, 'L');
    const out = groupHome(withoutNeeds(list, removed), [permission, blocked, second].filter(card => !removed(card)));
    expect(out.needs.map(b => b.need?.id)).toEqual(['safe']);
    expect(ids(out.active).sort()).toEqual(['i1', 'i2']);
    expect(ids(out.todo)).toEqual(['i3']);
  });
  it('takes one requirement per line, without list marks but with numbers that belong to it', () => {
    expect(splitIntake('- 一\n\n2. 二\n 3、三\n404 页面要改\n* 五')).toEqual(['一', '二', '三', '404 页面要改', '五']);
  });
});

const run = (id: string, at: number, extra: Partial<Run> = {}): Run => ({
  id, project_id: 'p', session_id: null, task_id: null, train_id: null, kind: 'block', block: 'check', agent: null, model: null, title: '', status: 'passed', summary: null,
  log_ref: null, tool_use_id: null, external_id: null, input_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, output_tokens: 0, requests: 0, cost_usd: null, started_at: at, ended_at: null, ...extra,
});

describe('timeline of a requirement', () => {
  const pr = { id: 'pr', kind: 'lane', created_at: 300, merged_at: 500 } as PullRequest;
  it('is in order of time, starts with the note and ends with the result', () => {
    const it1 = item(1, { status: 'done', closed_at: 500 });
    const rows = buildTimeline({ item: it1, entry: entry(it1, 'done'), train: null, runs: [run('late', 400), run('first', 100), run('opened', 299, { block: 'open_pr' })], pull_requests: [pr] });
    expect(rows.map(r => r.key)).toEqual(['created', 'first', 'pr', 'late', 'pr:merged', 'closed']);
  });
  it('shows a pull request that could not be opened, and what waits for an answer', () => {
    const it1 = item(1);
    const waiting = need('q', {}, { created_at: 350 });
    const rows = buildTimeline({ item: it1, train: null, pull_requests: [], entry: entry(it1, 'needs_you', [waiting, need('old', {}, { status: 'resolved' })]), runs: [run('opened', 299, { block: 'open_pr', status: 'failed' })] });
    expect(rows.map(r => r.key)).toEqual(['created', 'opened', 'q']);
  });
});

describe('timeline of a train', () => {
  const train = { id: 'T', created_at: 100, released_at: null } as Train;
  const lane = { task_id: 'L', state: 'aboard', stages: [{ kind: 'merge', state: 'passed', ended_at: 300 }] } as unknown as TrainLane;
  const none = { train, lanes: [], runs: [], pull_request: null, needs: [], ended_at: null };
  it('keeps the times it stopped, and says "go" when it was said', () => {
    const rows = buildTrainTimeline({
      ...none, phase: 'done', lanes: [lane, { ...lane, task_id: 'late', state: 'left' }], ended_at: 900,
      runs: [run('asked', 310, { block: 'confirm', ended_at: 600 }), run('again', 305, { block: 'confirm', status: 'interrupted' }), run('merge', 610, { block: 'merge' })],
      needs: [need('go', { reason: 'confirm_departure', trainId: 'T' }, { status: 'resolved', created_at: 310 }),
        need('halt', { reason: 'confirm_departure', trainId: 'T', stopped: true }, { status: 'resolved', created_at: 620, resolved_at: 700 })],
      pull_request: { id: 'pr', kind: 'train', created_at: 304, merged_at: 650 } as PullRequest,
    });
    expect(rows.map(r => [r.key, r.kind])).toEqual([['opened', 'state'], ['L', 'lane'], ['pr', 'pr'], ['asked', 'run'], ['merge', 'run'], ['halt', 'stop'], ['closed', 'state']]);
  });
  it('shows an open question once', () => {
    const rows = buildTrainTimeline({ ...none, phase: 'asking', runs: [run('asked', 310, { block: 'confirm', status: 'waiting' })], needs: [need('go', { reason: 'confirm_departure', trainId: 'T' }, { created_at: 311 })] });
    expect(rows.map(r => r.key)).toEqual(['opened', 'go']);
  });
});

describe('going from a train to a requirement and back', () => {
  it('returns to a page that is already behind instead of stacking it again', () => {
    const a = { kind: 'train' as const, id: 'T' }; const b = { kind: 'item' as const, id: 'i' };
    expect(stepTo(stepTo([], a), b)).toEqual([a, b]);
    expect(stepTo([a, b], { ...a })).toEqual([a]);
    expect(stepTo([a], { kind: 'item', id: 'T' })).toHaveLength(2);
  });
  it('names days the way people do', () => {
    const now = new Date(2027, 0, 1, 9).getTime();
    expect([0, 10, 48].map(h => formatDay(now - h * 3_600_000, now))).toEqual(['今天', '昨天', '2026年12月30日']);
  });
});

describe('what a pipeline does that may surprise', () => {
  const of = (id: string, project = {}) => pipelineCautions(BUILTIN_PIPELINES.find(p => p.id === id)!, { hasChecks: true, releaseCmd: 'ship', branch: 'main', ...project });
  it('has nothing to say about a train that checks, asks and publishes', () => expect(of('builtin:train')).toEqual([]));
  it.each(TEMPLATE_IDS)('says that %s merges and publishes without asking', id =>
    expect(of(id).map(c => [c.level, c.text])).toEqual([['warn', '没有「确认」，全部上车后会自动合进 main 并运行发布命令，不会先问你']]));
  it.each(TEMPLATE_IDS)('has no review, whole test suite or confirmation in %s', id => {
    const { lane, train } = BUILTIN_PIPELINES.find(p => p.id === id)!;
    expect([...lane, ...train].filter(b => b.kind === 'review' || b.kind === 'confirm' || b.kind === 'custom' || b.command)).toEqual([]);
    expect([lane, train].map(list => list.filter(b => b.kind === 'check').length)).toEqual([1, id === 'builtin:quick' ? 0 : 1]);
  });
  it('warns when nobody is asked before the main branch changes', () => {
    const train = BUILTIN_PIPELINES.find(p => p.id === 'builtin:train')!;
    const silent = { ...train, train: train.train.map(b => (b.kind === 'confirm' ? { ...b, on: false } : b)) };
    expect(pipelineCautions(silent, { hasChecks: true, releaseCmd: null, branch: 'main' }).map(c => [c.level, c.text])).toEqual([
      ['warn', '没有「确认」，全部上车后会自动合进 main，不会先问你'], ['info', '没有配置发布命令，走到「发布」会跳过，只合进 main']]);
  });
  it('warns about checks without a command', () => expect(of('builtin:changes_only', { hasChecks: false }).map(c => c.level)).toEqual(['warn', 'info']));
});

describe('calling the user back', () => {
  const HOUR = 3_600_000;
  const now = 100 * HOUR;
  const session = (extra: Partial<Session> = {}) => ({ id: 's', status: 'needs_you', cache_ttl_sec: 3600, last_active_at: now - HOUR + 5 * 60_000, archived: false, agent_cli: 'claude', ...extra }) as Session;
  it('reminds in the last eight minutes of the hour, only for a chat that waits', () => {
    const due = (s: Session, needs: NeedsYouItem[] = []) => dueCacheReminders([s], needs, now).map(r => r.minutes);
    expect(due(session())).toEqual([5]);
    expect(due(session({ last_active_at: now - HOUR + 9 * 60_000 }))).toEqual([]);   // too early
    expect(due(session({ last_active_at: now - HOUR - 1 }))).toEqual([]);            // too late, the cache is gone
    expect(due(session({ status: 'idle' }))).toEqual([]);
    expect(due(session({ status: 'idle' }), [need('q', {})])).toEqual([5]);
    expect(due(session({ status: 'running' }), [need('q', {})])).toEqual([]);
    expect(due(session({ cache_ttl_sec: 300 }))).toEqual([]);
    expect(due(session({ agent_cli: 'codex' }))).toEqual([]);
    expect(due(session({ archived: true }))).toEqual([]);
  });
  it('says a thing once, again only after a new pause, and remembers it over a reload', () => {
    const kept = new Map<string, string>();
    const storage = { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v) };
    const key = (s: Session) => dueCacheReminders([s], [], now)[0].key;
    const once = onceStore('x', storage);
    expect([once(key(session())), once(key(session())), once(key(session({ last_active_at: now - HOUR + 6 * 60_000 })))]).toEqual([true, false, true]);
    expect(onceStore('x', storage)(key(session()))).toBe(false);
    const broken = onceStore('x', { getItem: () => { throw new Error(); }, setItem: () => { throw new Error(); } });
    expect([broken('a'), broken('a')]).toEqual([true, false]);
  });
  it('marks news only after the last look, and not on the first visit', () => {
    const s = session({ status: 'idle', last_active_at: 500 });
    expect(hasNews(s, {}, 1000)).toBe(false);
    expect(hasNews(s, { s: 400 }, 1000)).toBe(true);
    expect(hasNews(s, { s: 500 }, 0)).toBe(false);
    expect(hasNews({ ...s, status: 'running' }, { s: 400 }, 0)).toBe(false);
  });
  it('knows no context size when the server does not send one', () => {
    expect(contextTokens(session())).toBeNull();
    expect(contextTokens({ ...session(), context_tokens: 210_000 } as Session)).toBe(210_000);
  });
});

describe('the pool', () => {
  it('lists the urgent first and filters by priority and source', () => {
    const list = [item(1), item(2, { priority: 'P0', source: 'chat' }), item(3, { priority: 'P00', source: 'issue' }), item(4, { priority: 'P0', created_at: 50 })].map(x => entry(x, 'active'));
    expect(ids(filterPool(list, { priority: null, source: null }))).toEqual(['i3', 'i4', 'i2', 'i1']);
    expect(ids(filterPool(list, { priority: 'P0', source: null }))).toEqual(['i4', 'i2']);
    expect(ids(filterPool(list, { priority: 'P0', source: 'chat' }))).toEqual(['i2']);
    expect(ids(filterPool(list, { priority: 'P1', source: null }))).toEqual([]);
  });
});

describe('departure times', () => {
  it('writes a time of day as cron and reads it back', () => {
    expect(toCron({ days: '1-5', time: '09:05' })).toBe('5 9 * * 1-5');
    expect(fromCron('5 9 * * 1-5')).toEqual({ days: '1-5', time: '09:05' });
    expect(cronText('0 18 * * 0')).toBe('每周日 18:00');
    expect(fromCron('0 */2 * * *')).toBeNull();
    expect(fromCron('99 9 * * *')).toBeNull();
    expect(cronText('0 9 1 * *')).toBe('0 9 1 * *');
  });
});

describe('arranging a batch', () => {
  it('moves a requirement and drops a chat that is left empty', () => {
    const groups = [['a', 'b'], ['c']];
    expect(moveTo(groups, 'c', 0)).toEqual([['a', 'b', 'c']]);
    expect(moveTo(groups, 'a', 1)).toEqual([['b'], ['c', 'a']]);
    expect(moveTo(groups, 'a', 'new')).toEqual([['b'], ['c'], ['a']]);
    expect(moveTo(groups, 'c', 'later')).toEqual([['a', 'b']]);
    expect(moveTo([['a', 'b']], 'x', 0)).toEqual([['a', 'b', 'x']]);
    expect(moveTo(groups, 'a', 0)).toBe(groups);
  });
});

describe('pipelines there are to choose from', () => {
  const own = { ...BUILTIN_PIPELINES[0], id: 'pip_1', project_id: 'p' };
  const shared = { ...BUILTIN_PIPELINES[0], id: 'pip_2' };
  const all = [...BUILTIN_PIPELINES, own, shared];
  const ids = (inUse: string | undefined) => offeredPipelines(all, inUse).map(p => p.id);
  it('offers of the shipped ones only the three, beside those users saved', () => {
    for (const inUse of [undefined, 'pip_1', 'builtin:quick']) expect(ids(inUse)).toEqual([...TEMPLATE_IDS, 'pip_1', 'pip_2']);
  });
  it('keeps an older one listed only while the project uses it', () => {
    for (const template of ['train', 'direct_pr', 'custom'] as const) {
      const used = pipelineInUse(all, { pipeline_id: null, workflow_template: template })!.id;
      expect(ids(used)).toEqual([used, ...TEMPLATE_IDS, 'pip_1', 'pip_2']);
    }
    expect(ids('builtin:discuss')).toEqual(['builtin:discuss', ...TEMPLATE_IDS, 'pip_1', 'pip_2']);
  });
});

describe('pipeline editing', () => {
  it('puts every block that can be added where the pipeline stays valid', () => {
    for (const p of BUILTIN_PIPELINES.filter(x => x.train.length)) for (const column of ['lane', 'train'] as const) {
      for (const kind of COLUMN_KINDS[column].filter(k => canAdd(column, p[column], k) && !(column === 'train' && k === 'merge'))) {
        const next = { ...p, [column]: addBlock(column, p[column], kind) };
        // Merging into the train is only right together with a merge of the train.
        if (p.id === 'builtin:project_train' && kind === 'merge') continue;
        // A step of one's own still has to be filled in; its place is right already.
        for (const b of next[column]) if (b.kind === 'custom') Object.assign(b, { name: '测', command: 'x' });
        expect([p.id, column, kind, validatePipeline(next)]).toEqual([p.id, column, kind, []]);
      }
    }
  });
  it('allows one of each except checks, reviews and steps of one\'s own', () => {
    const { lane } = BUILTIN_PIPELINES[0];
    expect(COLUMN_KINDS.lane.filter(k => canAdd('lane', lane, k))).toEqual(['discuss', 'check', 'review', 'custom']);
    expect(canAdd('lane', [], 'release')).toBe(false);
  });
  it('moves without changing the list it was given', () => {
    const list = ['a', 'b', 'c'];
    expect(moveBlock(list, 0, 2)).toEqual(['b', 'c', 'a']);
    expect(moveBlock(list, 2, 0)).toEqual(['c', 'a', 'b']);
    expect(moveBlock(list, 0, 3)).toBe(list);
    expect(list).toEqual(['a', 'b', 'c']);
  });
});

describe('process and changes', () => {
  it('puts results under calls made together, joins output and drops colours', () => {
    expect(foldLog([
      { kind: 'text', text: 'hi' }, { kind: 'tool', name: 'Read', text: 'a' }, { kind: 'tool', name: 'Bash', text: 'b' },
      { kind: 'result', text: 'A' }, { kind: 'result', text: '\x1b[32mB\x1b[0m' }, { kind: 'output', text: '1\n' }, { kind: 'output', text: '2' }, { kind: 'result', text: 'lost' },
    ])).toEqual([
      { kind: 'text', text: 'hi' }, { kind: 'tool', name: 'Read', text: 'a', result: 'A' }, { kind: 'tool', name: 'Bash', text: 'b', result: 'B' }, { kind: 'output', text: '1\n2\nlost' },
    ]);
  });
  it('keeps the task apart from the reply and knows a later instruction', () => {
    expect(foldLog([{ kind: 'task', text: 'do' }, { kind: 'note', text: '上下文已压缩' }, { kind: 'task', text: 'also' }, { kind: 'text', text: 'done' }])).toEqual([
      { kind: 'task', text: 'do', more: false }, { kind: 'note', text: '上下文已压缩' }, { kind: 'task', text: 'also', more: true }, { kind: 'text', text: 'done' }]);
  });
  it('sees a summary that the last reply says already, cut short and without its marks', () => {
    const log = foldLog([{ kind: 'text', text: 'first look' }, { kind: 'text', text: '# Result\n\nI **read** `both` pages. The rest\nfollows.' }, { kind: 'tool', name: 'Bash', text: 'ls' }]);
    expect(repeatsLastReply('I read both pages. The…', log)).toBe(true);
    expect(repeatsLastReply('first look', log)).toBe(false);
    expect(repeatsLastReply('stopped', [])).toBe(false);
  });
  it('calls models by their names', () => {
    expect(['claude-haiku-5-5', 'claude-opus-4-1-20250805', 'claude-sonnet-5', 'claude-3-5-sonnet-20241022', 'us.anthropic.claude-opus-5-6-v1:0', 'claude-opus-5-6[1m]', 'gpt-6.3-astra', 'Opus 5.6', 'my-model'].map(modelName))
      .toEqual(['Haiku 5.5', 'Opus 4.1', 'Sonnet 5', 'Sonnet 3.5', 'Opus 5.6', 'Opus 5.6 (1M)', 'GPT-6.3 Astra', 'Opus 5.6', 'my-model']);
  });
  it('splits a diff into files, whatever happened to them', () => {
    const files = parseDiff([
      'diff --git a/x.ts b/x.ts', 'index 1..2 100644', '--- a/x.ts', '+++ b/x.ts', '@@ -1,2 +1,2 @@', ' a', '-- old', '+++ new', '+c',
      'diff --git a/old name.ts b/new name.ts', 'similarity index 100%', 'rename from old name.ts', 'rename to new name.ts',
      'diff --git a/gone.ts b/gone.ts', 'deleted file mode 100644', '--- a/gone.ts', '+++ /dev/null', '@@ -1 +0,0 @@', '-x',
      'diff --git a/p.png b/p.png', 'new file mode 100644', 'Binary files /dev/null and b/p.png differ', '',
    ].join('\n'));
    expect(files.map(f => [f.path, f.status, f.additions, f.deletions])).toEqual([
      ['x.ts', 'modified', 2, 1], ['new name.ts', 'renamed', 0, 0], ['gone.ts', 'deleted', 0, 1], ['p.png', 'added', 0, 0],
    ]);
    expect(parseDiff('')).toEqual([]);
  });
  it('tells time in short words', () => {
    const now = 10 * 86_400_000;
    expect([0, 59_000, 60_000, 3_600_000, 86_400_000 * 2].map(ms => formatAgo(now - ms, now))).toEqual(['刚刚', '刚刚', '1分钟', '1小时', '2天']);
    expect(formatAgo(now + 5000, now)).toBe('刚刚');
  });
});

describe('side bar', () => {
  const project = (id: string, host: string | null = null) => ({ id, name: id, remote_host_id: host }) as Project;
  const chat = (id: string, project_id: string, at: number, extra: Partial<Session> = {}) =>
    ({ id, project_id, title: `chat ${id}`, last_active_at: at, created_at: 0, status: 'idle', archived: false, pinned: false, group_name: null, ...extra }) as Session;
  const base = { projects: [project('a'), project('b', 'h'), project('c'), project('lost', 'gone')], hosts: [{ id: 'h', name: 'mini' } as RemoteHost],
    sessions: [chat('1', 'a', 10), chat('2', 'a', 30, { group_name: 'G' }), chat('3', 'a', 5, { pinned: true, group_name: 'G' }), chat('4', 'b', 90), chat('5', 'c', 99, { archived: true })],
    waiting: new Set(['4']), waitingProjects: new Set(['c']), news: new Set(['1']), pinned: [] as string[], hidden: [] as string[], query: '' };
  const names = (t: ReturnType<typeof buildProjectTree>) => t.machines.map(m => [m.host?.id ?? 'local', m.projects.map(n => n.project.id)]);

  it('groups by machine, the last used first, and never loses a project', () => {
    const tree = buildProjectTree(base);
    expect(names(tree)).toEqual([['h', ['b']], ['local', ['a', 'c', 'lost']]]);   // an archived chat does not count as use
    const a = tree.machines[1].projects[0];
    expect([a.chats.map(s => s.id), a.groups.map(([g, l]) => [g, l.map(s => s.id)]), a.waiting, a.news]).toEqual([['3', '1'], [['G', ['2']]], false, true]);
    expect(tree.machines[0].projects[0].waiting).toBe(true);
    expect(tree.machines[1].projects[1].waiting).toBe(true);
  });
  it('puts pinned projects first and hidden ones away, but finds both', () => {
    const own = { ...base, pinned: ['lost', 'c'], hidden: ['a'] };
    const tree = buildProjectTree(own);
    expect(names(tree)[1]).toEqual(['local', ['lost', 'c']]);
    expect(tree.hidden.map(n => n.project.id)).toEqual(['a']);
    const found = buildProjectTree({ ...own, query: 'CHAT 1' });
    expect(names(found)).toEqual([['local', ['a']]]);
    expect(found.machines[0].projects[0].chats.map(s => s.id)).toEqual(['1']);
    expect(names(buildProjectTree({ ...base, query: 'chat 5' }))).toEqual([['local', ['c']]]);
  });
  it('gives a project the same short badge every time', () => {
    expect([projectBadge('qtrade_framework').text, projectBadge('catmux').text, projectBadge('墨水屏日历').text]).toEqual(['QF', 'CA', '墨']);
    expect(projectBadge('catmux')).toEqual(projectBadge('catmux'));
  });
});

describe('quotas and context', () => {
  const now = 1_000_000_000;
  const w = (used_pct: number, left = 1000) => ({ used_pct, resets_at: now + left });
  it('changes colour at 80 and 95, and never shows old numbers as current', () => {
    expect([79.4, 80, 95, 130].map(p => limitView(w(p), now, now)).map(v => [v.pct, v.tone])).toEqual([[79, 'ok'], [80, 'warn'], [95, 'full'], [100, 'full']]);
    expect(limitView(w(50), now, now).stale).toBe(false);
    expect(limitView(w(50), now - 61 * 60_000, now)).toMatchObject({ stale: true, reset: false });
    expect(limitView(w(50, -1), now, now)).toMatchObject({ stale: true, reset: true });
  });
  it('belongs to one agent on one machine', () => {
    const of = (agent: 'claude' | 'codex', host_id: string | null, five_hour = w(1) as ReturnType<typeof w> | null) => ({ agent, host_id, plan: null, five_hour, seven_day: null, updated_at: now });
    const list = [of('claude', 'h'), of('codex', null, null)];
    expect(limitsOf(list, 'claude', 'h')).toBe(list[0]);
    expect(limitsOf(list, 'claude', null)).toBeUndefined();
    expect(limitsOf(list, 'codex', null)).toBeUndefined();   // nothing known
  });
  it('gives a share of the window only when it is known', () => {
    const s = (extra: object) => ({ context_tokens: 210_000, ...extra }) as Session;
    expect(contextUse(s({ context_window: 1_000_000 }))).toEqual({ tokens: 210_000, window: 1_000_000, pct: 21 });
    expect(contextUse(s({}))).toEqual({ tokens: 210_000, window: null, pct: null });
    expect(contextUse(s({ context_tokens: undefined }))).toBeNull();
    expect([formatWan(210_400), formatWan(88_000), formatWan(1_000_000), formatWan(900)]).toEqual(['21 万', '8.8 万', '100 万', '900']);
  });
});

describe('subtasks in a chat', () => {
  let id = 0;
  const ev = (kind: string, payload: object = {}) => ({ id: ++id, kind, payload }) as unknown as SessionEvent;
  const agent = () => ev('tool_use', { name: 'Agent', toolUseId: `a${id}` });
  const isAgent = (e: SessionEvent) => e.kind === 'tool_use' && e.payload.name === 'Agent';
  it('lists those started together once, and starts anew after text or work', () => {
    const list = [agent(), ev('subagent', { state: 'started' }), agent(), ev('usage'), agent(), ev('assistant'), agent(), ev('tool_use', { name: 'Bash' }), agent()];
    expect(joinSubagents(groupSteps(list, isAgent), isAgent).map(b => [b[0].kind === 'tool_use' ? b[0].payload.name : b[0].kind, b.length]))
      .toEqual([['Agent', 3], ['assistant', 1], ['Agent', 1], ['Bash', 1], ['Agent', 1]]);
  });
});
