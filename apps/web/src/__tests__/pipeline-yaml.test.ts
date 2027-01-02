import { describe, expect, it } from 'vitest';
import { BUILTIN_PIPELINES, touches, validatePipeline, type Pipeline, type PipelineDraft } from '@relay/shared';
import { followMerge, newBlock, tidyPipeline } from '../utils/pipeline';
import { YAML_HELP, fromYaml, toYaml } from '../utils/pipeline-yaml';

const draft = (p: Pipeline): PipelineDraft => ({ name: p.name, description: p.description, lane: p.lane, train: p.train });
const train = () => structuredClone(draft(BUILTIN_PIPELINES[0]));

describe('a pipeline as text', () => {
  it('comes back as it was', () => {
    for (const p of BUILTIN_PIPELINES) expect(fromYaml(toYaml(draft(p)), draft(p))).toEqual({ draft: draft(p), problems: [] });
    const own = train();
    own.lane[1].prompt = '第一行\n第二行: # 不是注释';
    own.lane[2] = { ...own.lane[2], retry: 2, fixes: 3, on: false };
    own.lane.splice(3, 0, { kind: 'custom', on: true, id: 'abc', name: '端到端', command: 'npm run e2e -- --x "a: b"\necho done', paths: ['apps/web/**', '!**/*.md'], onFail: 'continue', retry: 1, timeoutMin: 90 });
    expect(fromYaml(toYaml(own), own)).toEqual({ draft: own, problems: [] });
  });
  it('reads the example it shows', () => {
    const { draft: p, problems } = fromYaml(YAML_HELP, train());
    expect(problems).toEqual([]);
    expect(validatePipeline(p!)).toEqual([]);
    expect(p!.lane.find(x => x.kind === 'custom')).toMatchObject({ command: 'npm run e2e', paths: ['apps/web/**', '!**/*.md'], retry: 2, timeoutMin: 30, onFail: 'fix_once', fixes: 2 });
  });
  it('says on which line something is wrong, and gives no draft then', () => {
    const wrong = (text: string) => { const r = fromYaml(text, train()); expect(r.draft).toBeNull(); return r.problems.join('；'); };
    expect(wrong('lane:\n  - prepare\n  - chekc')).toMatch(/第 3 行：不认识「chekc」/);
    expect(wrong('lane:\n  - prepare\n  - check\n    retry: 2')).toMatch(/第 \d 行/);
    expect(wrong('lane:\n  - check:\n    on_fail: continue')).toMatch(/第 2 行：on_fail/);
    expect(wrong('lane: x')).toContain('一列步骤');
    expect(wrong('- a')).toContain('最外层');
    expect(wrong('lane:\n  - release')).toContain('不认识「release」');
  });
});

describe('putting a pipeline in order', () => {
  it('turns an order that cannot run into one that can', () => {
    const p = train();
    p.lane.reverse();
    p.train.reverse();
    p.lane.push({ ...newBlock('custom'), name: '测', command: 'x' });
    p.train.push({ ...newBlock('custom'), name: '测', command: 'x', onFail: 'fix_once' });
    p.lane.find(x => x.kind === 'check')!.on = false;
    expect(validatePipeline(p).length).toBeGreaterThan(3);
    expect(validatePipeline(tidyPipeline(p))).toEqual([]);
  });
  it('leaves one that works alone', () => {
    for (const p of BUILTIN_PIPELINES) expect(tidyPipeline(draft(p))).toEqual(draft(p));
  });
  it('changes both merges together', () => {
    const p = train();
    const off = followMerge(p, { ...p, lane: p.lane.map(x => (x.kind === 'merge' ? { ...x, on: false } : x)) });
    expect(off.train.find(x => x.kind === 'merge')!.on).toBe(false);
    expect(validatePipeline(off)).toEqual([]);
    const back = followMerge(off, { ...off, train: off.train.map(x => (x.kind === 'merge' ? { ...x, on: true } : x)) });
    expect(back).toEqual(p);
  });
});

it('knows which files a pattern means', () => {
  const t = (file: string, ...p: string[]) => touches([file], p);
  expect(t('apps/web/src/a.tsx', 'apps/web/**')).toBe(true);
  expect(t('apps/web', 'apps/web/**')).toBe(false);
  expect(t('apps/server/a.ts', 'apps/web/**')).toBe(false);
  expect(t('a/b/c.md', '*.md')).toBe(true);
  expect(t('a/b/c.md', 'a/*.md')).toBe(false);
  expect(t('c.ts', '**/*.{ts,tsx}')).toBe(true);
  expect(t('docs/x.txt', 'docs/')).toBe(true);
  expect(t('a+b.ts', 'a+b.ts')).toBe(true);
  expect(t('aab.ts', 'a+b.ts')).toBe(false);
  expect(touches(['README.md'], ['!*.md'])).toBe(false);
  expect(touches(['README.md', 'a.ts'], ['!*.md'])).toBe(true);
});

it('writes and reads who builds', () => {
  const draft = { name: 'x', lane: [newBlock('prepare'), { ...newBlock('develop'), model: 'sonnet' as const, effort: 'medium' as const }], train: [] };
  const text = toYaml(draft);
  expect(text).toContain('model: sonnet');
  expect(fromYaml(text, draft).draft!.lane[1]).toMatchObject({ model: 'sonnet', effort: 'medium' });
  expect(fromYaml('lane:\n  - develop\n  - check\n    model: x', draft).problems).not.toEqual([]);
  expect(fromYaml('lane:\n  - develop: same\n    effort: 很高', draft).problems.join()).toContain('effort');
});

it('writes and reads how a plan is talked over', () => {
  const p = structuredClone(draft(BUILTIN_PIPELINES.find(x => x.id === 'builtin:discuss')!));
  p.lane[0] = { ...p.lane[0], codexModel: 'gpt-6.3-astra', codexEffort: 'high', rounds: 2, ask: false, prompt: '老数据能用' };
  expect(toYaml(p)).toContain('codex_model: gpt-6.3-astra');
  expect(fromYaml(toYaml(p), p)).toEqual({ draft: p, problems: [] });
  expect(fromYaml(toYaml(p).replace('rounds: 2', 'rounds: 9'), p).problems[0]).toContain('rounds 写 1 到 5');
});
