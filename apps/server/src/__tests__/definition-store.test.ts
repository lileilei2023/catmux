// Batches live in tables of their own, and pipelines that were kept apart are taken over, once.

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BUILTIN_PIPELINES, type DefinitionContent, type PlanCell } from '@relay/shared';
import { RelayDatabase } from '../db/database.js';

const NEW_TABLES = ['batches', 'attempts', 'outputs', 'receipts', 'my_blocks'];
const train = BUILTIN_PIPELINES[0];
const content: DefinitionContent = { plan: [], lane: train.lane, train: train.train };
let dir: string;
let file: string;
let db: RelayDatabase;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'relay-def-'));
  file = join(dir, 'relay.sqlite');
  db = new RelayDatabase(file);
});
afterEach(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });

/** Every table that is not one of the new ones, as it is written in the file. */
const dump = (d: RelayDatabase) => (d.db.prepare("SELECT name, sql FROM sqlite_master WHERE type IN ('table','index','trigger') ORDER BY name").all() as Array<{ name: string; sql: string | null }>)
  .filter((t) => !NEW_TABLES.includes(t.name) && !t.name.startsWith('sqlite_autoindex_'))
  .map((t) => ({ ...t, rows: d.db.prepare('SELECT 1 FROM sqlite_master WHERE type = ? AND name = ?').get('table', t.name) ? d.db.prepare(`SELECT * FROM "${t.name}" ORDER BY rowid`).all() : null }));

const project = () => db.createProject({ name: 'P', cwd: join(dir, 'repo') });

const pipeline = (projectId: string, name = '新的') => db.flow.createPipeline(projectId, { name, ...content });

describe('new tables', () => {
  it('leaves old pipelines and started lanes as they were, byte for byte', () => {
    const p = project();
    const own = db.flow.createPipeline(p.id, { name: '我的', lane: train.lane, train: train.train });
    db.updateProject(p.id, { pipeline_id: own.id });
    const task = db.createTask({ project_id: p.id, title: 't', description: 'd' });
    db.flow.pinPipeline('tasks', task.id, own);
    const before = JSON.stringify(dump(db));
    db.close();
    db = new RelayDatabase(file);
    expect(JSON.stringify(dump(db))).toBe(before);
    const made = () => db.db.prepare(`SELECT name FROM sqlite_master WHERE name IN (${NEW_TABLES.map(() => '?').join()})`).all(...NEW_TABLES);
    expect(made()).toEqual([]);

    const def = pipeline(p.id);
    db.flow.definitions.createBatch(p.id, null, def);
    expect(made()).toHaveLength(NEW_TABLES.length);
    db.flow.updatePipeline(def.id, { name: '新的', ...content, train: [] });
    expect(db.getProject(p.id)!.pipeline_id).toBe(own.id);
    expect(db.flow.getPipeline(own.id)).toEqual(own);
    expect(db.flow.pinnedPipeline('tasks', task.id)).toEqual({ id: own.id, name: own.name, lane: own.lane, train: own.train });
  });

  it('keeps a choice only until another pipeline is chosen', () => {
    const p = project();
    const def = pipeline(p.id);
    db.updateProject(p.id, { pipeline_id: def.id });
    expect(db.flow.pipelineFor(db.getProject(p.id)!).id).toBe(def.id);
    db.updateProject(p.id, { pipeline_id: 'builtin:direct_pr' });
    expect(db.flow.pipelineFor(db.getProject(p.id)!).id).toBe('builtin:direct_pr');
  });

  it('keeps one row for a try, its result and its handoff, however often they are written', () => {
    const p = project();
    const store = db.flow.definitions;
    const batch = store.createBatch(p.id, null, pipeline(p.id));
    const first = store.addAttempt({ batch_id: batch.id, step_id: 's', attempt: 1, agent: 'claude' });
    const again = store.addAttempt({ batch_id: batch.id, step_id: 's', attempt: 1, agent: 'codex' });
    expect([first.created, again.created]).toEqual([true, false]);
    expect(again.attempt).toEqual(first.attempt);
    expect(store.addAttempt({ batch_id: batch.id, step_id: 's', attempt: 2 }).created).toBe(true);
    expect(store.listAttempts(batch.id)).toHaveLength(2);
    for (const write of [() => store.addReceipt(first.attempt.id, 'sent', 'ses'), () => store.addOutput(first.attempt.id, 'report', '结果')]) {
      expect([write().created, write().created]).toEqual([true, false]);
    }
    expect(db.db.prepare('SELECT (SELECT COUNT(*) FROM receipts) AS r, (SELECT COUNT(*) FROM outputs) AS o').get()).toEqual({ r: 1, o: 1 });
  });

  it('keeps what a batch started with, and goes with its project', () => {
    const p = project();
    const store = db.flow.definitions;
    const made = pipeline(p.id);
    const batch = store.createBatch(p.id, null, made);
    const att = store.addAttempt({ batch_id: batch.id, step_id: 's', attempt: 1 }).attempt;
    store.addOutput(att.id, 'report', 'x');
    const next = db.flow.updatePipeline(made.id, { name: '新的', ...content, train: [] })!;
    expect(next.train).toEqual([]);
    expect(store.getBatch(batch.id)!.content).toEqual(content);
    // Which save it began with is kept with it.
    expect(store.getBatch(batch.id)).toMatchObject({ definition_id: made.id, definition_version: made.updated_at });
    db.deleteProjectCascade(p.id);
    for (const table of [...NEW_TABLES, 'pipeline_plans']) expect(db.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()).toEqual({ n: 0 });
  });
});

describe('pipelines kept apart before', () => {
  const plan: PlanCell[] = [{ id: 'q', kind: 'ask', on: true, name: '现状', prompt: '看' }, { id: 's', kind: 'split', on: true }];
  /** As the build before this one left its database: definitions of their own, and the choice in the project's state. */
  function asBefore() {
    db.db.exec(`CREATE TABLE definitions (id TEXT PRIMARY KEY, project_id TEXT, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', version INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE definition_versions (definition_id TEXT NOT NULL, version INTEGER NOT NULL, content_json TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (definition_id, version));`);
    const define = (id: string, owner: string | null, name: string, version = 1) => {
      db.db.prepare('INSERT INTO definitions VALUES (?, ?, ?, ?, ?, 1, 2)').run(id, owner, name, '', version);
      for (let v = 1; v <= version; v += 1) db.db.prepare('INSERT INTO definition_versions VALUES (?, ?, ?, 1)').run(id, v, JSON.stringify({ ...content, plan: v === version ? plan : [] }));
    };
    const choose = (projectId: string, id: string) => {
      const x = db.getProject(projectId)!;
      db.flow.setState(projectId, 'definition', { id, pipeline_id: x.pipeline_id ?? null, template: x.workflow_template });
    };
    return { define, choose };
  }
  const reopen = () => { db.close(); db = new RelayDatabase(file); };
  const add = (name: string) => db.createProject({ name, cwd: join(dir, name) });

  it('keeps every pipeline and what each project had chosen', () => {
    const { define, choose } = asBefore();
    // agentsdk: an old pipeline underneath, and one in three parts in use. catmux: an old one in use, three unused.
    const agentsdk = add('agentsdk'); const catmux = add('catmux');
    const daily = pipeline(agentsdk.id, '日常'); const direct = pipeline(catmux.id, '直接上线');
    db.updateProject(agentsdk.id, { pipeline_id: daily.id });
    db.updateProject(catmux.id, { pipeline_id: direct.id });
    define('def_a', agentsdk.id, '并行调研简化版', 2);
    for (const [i, name] of ['一', '二', '直接上线'].entries()) define(`def_c${i}`, catmux.id, name);
    choose(agentsdk.id, 'def_a');
    reopen();
    expect(db.flow.pipelineFor(db.getProject(agentsdk.id)!)).toMatchObject({ id: 'def_a', name: '并行调研简化版', plan });
    expect(db.flow.pipelineFor(db.getProject(catmux.id)!)).toMatchObject({ id: direct.id, name: '直接上线' });
    expect(db.flow.listPipelines(agentsdk.id).filter((x) => x.project_id === agentsdk.id).map((x) => x.name).sort()).toEqual(['并行调研简化版', '日常'].sort());
    expect(db.flow.listPipelines(catmux.id).filter((x) => x.project_id === catmux.id).map((x) => x.name).sort()).toEqual(['一', '二', '直接上线', '直接上线 2'].sort());
    // Once: a later choice, and a later delete, stand.
    db.updateProject(agentsdk.id, { pipeline_id: daily.id });
    db.flow.deletePipeline('def_c0');
    reopen();
    expect(db.getProject(agentsdk.id)!.pipeline_id).toBe(daily.id);
    expect(db.flow.getPipeline('def_c0')).toBeNull();
    expect(db.flow.getPipeline('def_a')!.plan).toEqual(plan);
  });

  it('does not bring back a choice that another one had replaced', () => {
    const { define, choose } = asBefore();
    const p = add('p');
    define('def_x', p.id, '旧选择');
    choose(p.id, 'def_x');
    db.updateProject(p.id, { pipeline_id: 'builtin:direct_pr' });
    reopen();
    expect(db.getProject(p.id)!.pipeline_id).toBe('builtin:direct_pr');
    expect(db.flow.getPipeline('def_x')).not.toBeNull();
  });
});

describe('shipped pipelines that were tidied away', () => {
  const add = (name: string) => db.createProject({ name, cwd: join(dir, name) });
  const reopen = () => { db.close(); db = new RelayDatabase(file); };

  it('moves a project that chose a replaced one to the one in its place, also under an older choice kept apart', () => {
    const projects = ['builtin:research', 'builtin:research_both', 'builtin:direct_pr'].map((old, i) => {
      const p = add(`p${i}`);
      // Written as the build before did; today's build would not write the first two any more.
      db.db.prepare('UPDATE projects SET pipeline_id = ? WHERE id = ?').run(old, p.id);
      return p;
    });
    reopen();
    expect(projects.map((p) => db.getProject(p.id)!.pipeline_id)).toEqual(['builtin:research_split', 'builtin:research_split', 'builtin:direct_pr']);
    expect(db.flow.pipelineFor(db.getProject(projects[0].id)!)).toMatchObject({ id: 'builtin:research_split', name: '先调研再拆解' });
    // A page still open from before asks for the old id.
    db.updateProject(projects[2].id, { pipeline_id: 'builtin:research' });
    expect(db.getProject(projects[2].id)!.pipeline_id).toBe('builtin:research_split');
    expect(db.flow.getPipeline('builtin:research_both')!.id).toBe('builtin:research_split');
    expect(db.flow.listPipelines().filter((x) => /^builtin:research(_both)?$/.test(x.id))).toEqual([]);
  });

  it('leaves a project that never chose one on the steps it always had', () => {
    const shipping = { lane: ['prepare', 'develop', 'check', 'open_pr', 'merge'], train: ['check', 'confirm', 'merge', 'release'] };
    const before = [
      ['train', 'builtin:train', shipping],
      ['direct_pr', 'builtin:direct_pr', { lane: ['prepare', 'develop', 'check', 'open_pr'], train: [] }],
      ['custom', 'builtin:changes_only', { lane: ['prepare', 'develop', 'check'], train: [] }],
    ] as const;
    const made = before.map(([template]) => db.createProject({ name: template, cwd: join(dir, template), workflow_template: template }));
    reopen();
    for (const [i, [, id, steps]] of before.entries()) {
      const used = db.flow.pipelineFor(db.getProject(made[i].id)!);
      expect(db.getProject(made[i].id)!.pipeline_id).toBeNull();
      expect(used.id).toBe(id);
      expect({ lane: used.lane.map((x) => x.kind), train: used.train.map((x) => x.kind) }).toEqual(steps);
    }
  });
});
