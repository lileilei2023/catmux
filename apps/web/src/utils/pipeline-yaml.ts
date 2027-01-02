// The same pipeline as text. Nothing is stored as YAML: it is written from the
// blocks when somebody looks, and read back into blocks when it is saved.

import { isScalar, LineCounter, parseDocument, stringify, type Document } from 'yaml';
import {
  isCodexModel, LANE_EFFORTS, LANE_MODELS, PIPELINE_LIMITS, PLAN_INFO, blockLabel, cellLabel, isLaneEffort, isLaneModel, isPlanKind, mayContinue,
  type BlockKind, type PipelineBlock, type PipelineDraft, type PlanCell, type PlanGather, type PlanGroup, type PlanStep,
} from '@relay/shared';
import { COLUMN_KINDS, newBlock, type Column } from './pipeline';

const WORD = (kind: BlockKind) => (kind === 'custom' ? 'run' : kind);
const AGENTS = ['same', 'claude', 'codex'];
type Value = string | number | boolean | string[] | null;

function write(b: PipelineBlock): string | Record<string, Value> {
  const main: Value | undefined = b.kind === 'develop' || b.kind === 'review' ? b.agent ?? 'same'
    : b.kind === 'open_pr' ? b.labels : b.command;
  const base = newBlock(b.kind);
  const fail = b.onFail ?? 'stop';
  const more: Record<string, Value> = {
    ...(b.kind === 'custom' && b.name ? { name: b.name } : {}),
    ...(b.model ? { model: b.model } : {}),
    ...(b.effort ? { effort: b.effort } : {}),
    ...(b.codexModel ? { codex_model: b.codexModel } : {}),
    ...(b.codexEffort ? { codex_effort: b.codexEffort } : {}),
    ...(b.rounds ? { rounds: b.rounds } : {}),
    ...(b.ask === false ? { ask: false } : {}),
    ...(b.prompt ? { prompt: b.prompt } : {}),
    ...(b.paths?.length ? { when: b.paths.length === 1 ? b.paths[0] : b.paths } : {}),
    ...(b.retry ? { retry: b.retry } : {}),
    ...(b.timeoutMin ? { timeout: b.timeoutMin % 60 ? `${b.timeoutMin}m` : `${b.timeoutMin / 60}h` } : {}),
    ...(canFail(b.kind) && (fail !== (base.onFail ?? 'stop') || b.fixes) ? { on_fail: fail === 'fix_once' ? (b.fixes ? `fix ${b.fixes}` : 'fix') : fail } : {}),
    ...(b.on ? {} : { off: true }),
  };
  const plain = main === undefined || (b.kind === 'develop' && main === 'same');
  if (plain && !Object.keys(more).length && b.kind !== 'custom') return WORD(b.kind);
  return { [WORD(b.kind)]: main ?? (b.kind === 'develop' ? 'same' : null), ...more };
}

const canFail = (kind: BlockKind) => kind === 'check' || kind === 'review' || kind === 'merge' || kind === 'custom';

/** A pipeline in three parts has a part before the split; the old ones have no `plan` at all. */
export type TextDraft = PipelineDraft & { plan?: PlanCell[] };

// Who does a step of the plan, under the names the text gives them.
const WORKER_KEYS = { agent: 'agent', model: 'model', effort: 'effort', codex_model: 'codexModel', codex_effort: 'codexEffort' } as const;
const worker = (x: PlanStep | PlanGather): Record<string, Value> =>
  Object.fromEntries(Object.entries(WORKER_KEYS).flatMap(([key, field]) => (x[field] ? [[key, x[field] as string]] : [])));

function writeStep(x: PlanStep): string | Record<string, Value> {
  const more: Record<string, Value> = { ...(x.name ? { name: x.name } : {}), ...worker(x), ...(x.on ? {} : { off: true }) };
  if (!x.prompt && !Object.keys(more).length) return x.kind;
  return { [x.kind]: x.prompt ?? null, ...more };
}

function writeCell(x: PlanCell): unknown {
  if (x.kind !== 'group') return writeStep(x);
  const gather = { ...(x.gather.name ? { name: x.gather.name } : {}), ...worker(x.gather), ...(x.gather.prompt ? { prompt: x.gather.prompt } : {}) };
  return { parallel: x.steps.map(writeStep), ...(Object.keys(gather).length ? { gather } : {}), ...(x.on ? {} : { off: true }) };
}

export function toYaml(p: TextDraft): string {
  return stringify({ name: p.name, ...(p.plan ? { plan: p.plan.map(writeCell) } : {}), lane: p.lane.map(write), train: p.train.map(write) }, { lineWidth: 0, nullStr: '' });
}

const EXTRA: Record<string, (kind: BlockKind) => boolean> = {
  name: k => k === 'custom',
  model: k => k === 'develop' || k === 'discuss',
  effort: k => k === 'develop' || k === 'discuss',
  codex_model: k => k === 'discuss',
  codex_effort: k => k === 'discuss',
  rounds: k => k === 'discuss',
  ask: k => k === 'discuss',
  prompt: k => k === 'discuss' || k === 'develop' || k === 'review',
  when: k => k === 'custom' || k === 'review',
  retry: k => k === 'custom' || k === 'check',
  timeout: k => k === 'custom',
  on_fail: canFail,
  off: () => true,
};

export interface YamlResult { draft: TextDraft | null; problems: string[] }

/** `known` keeps the ids of steps that are still there, so that their earlier runs stay theirs. */
export function fromYaml(text: string, known: TextDraft): YamlResult {
  const parts = known.plan !== undefined;
  const lines = new LineCounter();
  const doc = parseDocument(text, { lineCounter: lines, prettyErrors: false });
  const problems = doc.errors.map(e => `第 ${lines.linePos(e.pos[0]).line} 行写法不对：${e.message}`);
  if (problems.length) return { draft: null, problems };
  let root: unknown;
  try { root = doc.toJS({ maxAliasCount: 20 }); } catch { return { draft: null, problems: ['引用太多，展开不了'] }; }
  if (!root || typeof root !== 'object' || Array.isArray(root)) return { draft: null, problems: ['最外层要有 name、lane 和 train'] };
  const top = root as Record<string, unknown>;
  const keys = parts ? ['name', 'plan', 'lane', 'train'] : ['name', 'lane', 'train'];
  for (const key of Object.keys(top)) if (!keys.includes(key)) problems.push(`不认识「${key}」，最外层只有 ${parts ? 'name、plan、lane 和 train' : 'name、lane 和 train'}`);
  const ids = new Map([...known.lane, ...known.train].flatMap(b => (b.kind === 'custom' && b.id && b.name ? [[b.name.trim(), b.id] as const] : [])));
  // In three parts every block and group has a number; one that is still there keeps it.
  const oldIds = new Map<string, string[]>();
  const keyOf = (kind: string, name?: string) => `${kind} ${name?.trim() ?? ''}`;
  const remember = (key: string, id?: string) => { if (id) oldIds.set(key, [...(oldIds.get(key) ?? []), id]); };
  if (parts) {
    for (const x of known.plan!) {
      if (x.kind !== 'group') { remember(keyOf(x.kind, x.name), x.id); continue; }
      remember('group ', x.id); remember('gather ', x.gather.id);
      for (const s of x.steps) remember(keyOf(s.kind, s.name), s.id);
    }
    for (const b of [...known.lane, ...known.train]) if (b.kind !== 'custom') remember(keyOf(b.kind), b.id);
  }
  const oldId = (kind: string, name?: string): { id?: string } => { const id = oldIds.get(keyOf(kind, name))?.shift(); return id ? { id } : {}; };

  /** One step of the plan. `where` says which block it is, for what is wrong with it. */
  const readStep = (raw: unknown, path: Array<string | number>, where: string, inGroup: boolean): PlanCell[] => {
    const line = lineOf(doc, lines, path);
    let label = '';
    const say = (what: string) => { problems.push(`第 ${line} 行（${where}${label}）：${what}`); };
    const step: Record<string, unknown> | null = typeof raw === 'string' ? { [raw]: null } : raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : null;
    if (!step) { say('这里要写一个步骤'); return []; }
    if ('parallel' in step) {
      label = '「同时做」';
      if (inGroup) { say('「同时做」的组里不能再套组'); return []; }
      const strange = Object.keys(step).filter(key => !['parallel', 'gather', 'off'].includes(key));
      if (strange.length) say(`不认识「${strange.join('、')}」，同时做只能写 parallel、gather 和 off`);
      if (!Array.isArray(step.parallel)) { say('parallel 下面要写成一列步骤，每行用「- 」开头'); return []; }
      if (step.off !== undefined && step.off !== null && typeof step.off !== 'boolean') say('off 只能写 true 或 false');
      const steps = step.parallel.flatMap((x, k) => readStep(x, [...path, 'parallel', k], `${where}「同时做」的第 ${k + 1} 件`, true)) as PlanStep[];
      const gather = { ...oldId('gather') } as PlanGather;
      if (step.gather !== undefined && step.gather !== null) {
        const g = step.gather as Record<string, unknown>;
        if (typeof g !== 'object' || Array.isArray(g)) say('gather 下面写汇总的设置，例如 name: 计划');
        else for (const [key, value] of Object.entries(g)) {
          if (value === null) continue;
          if (key === 'name') gather.name = String(value).trim().slice(0, 40);
          else if (key === 'prompt') gather.prompt = String(value).trim().slice(0, PIPELINE_LIMITS.prompt);
          else if (key in WORKER_KEYS) setWorker(gather, key as keyof typeof WORKER_KEYS, value, say);
          else say(`汇总不能设 ${key}`);
        }
      }
      return [{ ...oldId('group'), kind: 'group', on: step.off !== true, steps, gather } as PlanGroup];
    }
    const words = Object.keys(PLAN_INFO);
    const named = Object.keys(step).filter(key => isPlanKind(key) || WORDS.includes(key));
    if (named.length !== 1) { say(named.length ? `一个步骤只能有一种，这里写了 ${named.join('、')}` : `不认识「${Object.keys(step).join('、')}」，这里可以写 parallel、${words.join('、')}`); return []; }
    const kind = named[0];
    if (!isPlanKind(kind)) { say(`「${cellLabel({ kind: kind === 'run' ? 'custom' : kind })}」不能放在拆需求前`); return []; }
    const out = { kind, on: true } as PlanStep;
    const name = typeof step.name === 'string' || typeof step.name === 'number' ? String(step.name).trim().slice(0, 40) : '';
    if (name) out.name = name;
    label = `「${cellLabel(out)}」`;
    const main = step[kind];
    if (main !== null && main !== undefined && main !== '') {
      if (typeof main === 'object') say(`${kind} 后面写要它做什么，是一段话`);
      else out.prompt = String(main).trim().slice(0, PIPELINE_LIMITS.prompt);
    }
    for (const [key, value] of Object.entries(step)) {
      if (key === kind || key === 'name' || value === null) continue;
      if (key === 'off') { if (typeof value === 'boolean') out.on = !value; else say('off 只能写 true 或 false'); }
      else if (kind === 'ask' && key in WORKER_KEYS) setWorker(out, key as keyof typeof WORKER_KEYS, value, say);
      else say(`「${PLAN_INFO[kind].label}」不能设 ${key}`);
    }
    return [{ ...oldId(kind, name), ...out }];
  };
  const readPlan = (): PlanCell[] => {
    const list = top.plan ?? [];
    if (!Array.isArray(list)) { problems.push('plan 要写成一列步骤，每行用「- 」开头'); return []; }
    return list.flatMap((x, i) => readStep(x, ['plan', i], `拆需求前第 ${i + 1} 块`, false));
  };

  const read = (column: Column): PipelineBlock[] => {
    const list = top[column] ?? [];
    if (!Array.isArray(list)) { problems.push(`${column} 要写成一列步骤，每行用「- 」开头`); return []; }
    return list.flatMap((raw, i): PipelineBlock[] => {
      const line = lineOf(doc, lines, [column, i]);
      let where = parts ? `（${column === 'lane' ? '每条 lane' : '整趟班车'}第 ${i + 1} 块）` : '';
      const say = (what: string) => { problems.push(`第 ${line} 行${where}：${what}`); };
      const step: Record<string, unknown> | null = typeof raw === 'string' ? { [raw]: null } : raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : null;
      if (!step) { say('这里要写一个步骤'); return []; }
      const words: string[] = COLUMN_KINDS[column].map(WORD);
      if (parts) {
        if ('parallel' in step) { say('「同时做」现在只能放在拆需求前'); return []; }
        const early = Object.keys(step).find(isPlanKind);
        if (early) { say(`「${PLAN_INFO[early].label}」只能放在拆需求前`); return []; }
      }
      const named = Object.keys(step).filter(key => words.includes(key));
      const strange = Object.keys(step).filter(key => !words.includes(key) && !(key in EXTRA));
      if (strange.length) { say(`不认识「${strange.join('、')}」，这里可以写 ${words.join('、')}`); return []; }
      if (named.length !== 1) { say(named.length ? `一个步骤只能有一种，这里写了 ${named.join('、')}` : `没写是哪种步骤：${words.join('、')}`); return []; }
      const kind: BlockKind = named[0] === 'run' ? 'custom' : named[0] as BlockKind;
      const block = newBlock(kind);
      if (parts) where = `（${column === 'lane' ? '每条 lane' : '整趟班车'}第 ${i + 1} 块「${(kind === 'custom' && typeof step.name === 'string' && step.name.trim()) || blockLabel({ kind })}」）`;
      const main = step[named[0]];
      const list1 = (v: unknown) => (Array.isArray(v) ? v : [v]).filter(x => x !== null && x !== undefined && x !== '').map(String);
      if (main !== null && main !== undefined && main !== '') {
        if (kind === 'develop' || kind === 'review') {
          if (AGENTS.includes(String(main))) block.agent = main as PipelineBlock['agent']; else say(`${kind} 后面写 ${AGENTS.join('、')} 之一`);
        } else if (kind === 'open_pr') block.labels = list1(main);
        else if (kind === 'confirm' || kind === 'merge' || kind === 'discuss') say(`${kind} 后面不用写内容`);
        else if (typeof main === 'object') say(`${named[0]} 后面写一条命令`);
        else block.command = String(main).trim();
      }
      for (const [key, value] of Object.entries(step)) {
        if (key === named[0] || value === null) continue;
        if (!EXTRA[key](kind)) { say(`「${blockLabel({ kind })}」不能设 ${key}`); continue; }
        if (key === 'name') block.name = String(value).trim().slice(0, 40);
        else if (key === 'prompt') block.prompt = String(value).trim().slice(0, PIPELINE_LIMITS.prompt);
        else if (key === 'model') { if (isLaneModel(value)) block.model = value; else say(`model 写 same、${LANE_MODELS.join('、')} 之一，或完整的模型名，例如 claude-opus-5-5`); }
        else if (key === 'effort') { if (isLaneEffort(value)) block.effort = value; else say(`effort 写 ${LANE_EFFORTS.join('、')} 之一`); }
        else if (key === 'codex_model') { if (isCodexModel(value)) block.codexModel = value; else say('codex_model 写 Codex 的模型名，例如 gpt-6.3-astra'); }
        else if (key === 'codex_effort') { if (isLaneEffort(value)) block.codexEffort = value; else say(`codex_effort 写 ${LANE_EFFORTS.join('、')} 之一`); }
        else if (key === 'rounds') { if (Number.isInteger(value) && Number(value) >= 1 && Number(value) <= PIPELINE_LIMITS.rounds) block.rounds = Number(value); else say(`rounds 写 1 到 ${PIPELINE_LIMITS.rounds}`); }
        else if (key === 'ask') { if (typeof value === 'boolean') block.ask = value ? undefined : false; else say('ask 只能写 true 或 false'); }
        else if (key === 'when') block.paths = list1(value).slice(0, PIPELINE_LIMITS.paths);
        else if (key === 'off') { if (typeof value === 'boolean') block.on = !value; else say('off 只能写 true 或 false'); }
        else if (key === 'retry') {
          if (Number.isInteger(value) && Number(value) >= 0 && Number(value) <= PIPELINE_LIMITS.retry) block.retry = Number(value) || undefined; else say(`retry 写 0 到 ${PIPELINE_LIMITS.retry}`);
        } else if (key === 'timeout') {
          const m = /^(\d+)\s*(m|h)?$/.exec(String(value).trim());
          const minutes = m ? Number(m[1]) * (m[2] === 'h' ? 60 : 1) : 0;
          if (minutes >= 1 && minutes <= PIPELINE_LIMITS.timeoutMin) block.timeoutMin = minutes; else say('timeout 写成 30m 或 2h，最长 24h');
        } else if (key === 'on_fail') {
          const fix = /^fix(?:\s+(\d+))?$/.exec(String(value).trim());
          const times = Number(fix?.[1] ?? 1);
          if (fix && times >= 1 && times <= PIPELINE_LIMITS.fixes) { block.onFail = 'fix_once'; block.fixes = times > 1 ? times : undefined; }
          else if (value === 'stop' || (value === 'continue' && mayContinue(kind))) block.onFail = value;
          else say(`on_fail 写 stop、fix、fix 2（最多 ${PIPELINE_LIMITS.fixes}）${mayContinue(kind) ? '或 continue' : ''}`);
        }
      }
      if (kind === 'custom' && !block.name) block.name = (block.command ?? '').split('\n')[0].slice(0, 40);
      const id = kind === 'custom' && block.name ? ids.get(block.name) : undefined;
      if (id) { block.id = id; ids.delete(block.name!); }
      if (parts && kind !== 'custom') Object.assign(block, oldId(kind));
      return [block];
    });
  };
  const plan = parts ? readPlan() : undefined;
  const lane = read('lane'); const train = read('train');
  if (problems.length) return { draft: null, problems };
  return { draft: { ...known, name: typeof top.name === 'string' || typeof top.name === 'number' ? String(top.name) : known.name, ...(plan ? { plan } : {}), lane, train }, problems };
}

/** The words of the steps of a lane and a train, to say that one stands in the wrong part. */
const WORDS: string[] = [...new Set([...COLUMN_KINDS.lane, ...COLUMN_KINDS.train].map(WORD))];

function setWorker(x: PlanStep | PlanGather, key: keyof typeof WORKER_KEYS, value: unknown, say: (what: string) => void): void {
  if (key === 'agent') { if (AGENTS.includes(String(value))) x.agent = value as PlanStep['agent']; else say(`agent 写 ${AGENTS.join('、')} 之一`); }
  else if (key === 'model') { if (isLaneModel(value)) x.model = value; else say(`model 写 same、${LANE_MODELS.join('、')} 之一，或完整的模型名`); }
  else if (key === 'effort') { if (isLaneEffort(value)) x.effort = value; else say(`effort 写 ${LANE_EFFORTS.join('、')} 之一`); }
  else if (key === 'codex_model') { if (isCodexModel(value)) x.codexModel = value; else say('codex_model 写 Codex 的模型名，例如 gpt-6.3-astra'); }
  else if (isLaneEffort(value)) x.codexEffort = value;
  else say(`codex_effort 写 ${LANE_EFFORTS.join('、')} 之一`);
}

function lineOf(doc: Document, lines: LineCounter, path: Array<string | number>): number {
  const node = doc.getIn(path, true);
  const range = node && (isScalar(node) || typeof node === 'object') ? (node as { range?: [number, number, number] | null }).range : null;
  return range ? lines.linePos(range[0]).line : 1;
}

export const YAML_HELP = `lane:                 # 每组需求各走一遍
  - discuss:          # 可以不要：拆需求前让 Claude 和 Codex 讨论出计划
    model: opus       # Claude 一方；Codex 一方写 codex_model、codex_effort
    effort: high
    rounds: 3         # 最多几轮
    ask: true         # false 就是讨论完不问，直接做
  - prepare: npm ci   # 冒号后面可以不写，就用项目设置里的
  - develop: same     # same 当前对话 / claude / codex
    model: sonnet     # 写代码用哪个模型；不写就用项目设置里的
    effort: medium
    prompt: 改界面时顺手截图
  - check
  - run: npm run e2e  # 自己的命令，不花 token
    name: 端到端测试
    when: [apps/web/**, "!**/*.md"]  # 只有改到这些文件才跑
    retry: 2          # 先自动重跑 2 次
    timeout: 30m
    on_fail: fix 2    # stop 停下叫我 / fix 发回去修 / continue 不拦
  - open_pr
  - merge
train:                # 全部上车后走一遍
  - check
  - confirm           # 停下来等你点一次
  - merge
  - release`;


export const PLAN_YAML_HELP = `plan:                 # 拆需求前：每批走一次
  - parallel:         # 同时做，做完汇总
      - ask: 调研现有代码是怎么做的
        name: 代码现状
        agent: claude
      - ask: 调研可选方案，写出代价
        name: 可选方案
        agent: codex
    gather:
      name: 计划      # 汇总出来的东西叫什么
  - wait: 方案和要花的时间   # 停下来等你
    name: 看计划
  - split             # 拆成需求，要放在最后
lane:                 # 每组需求各走一遍
  - prepare
  - develop
  - check
  - merge
train:                # 全部上车后走一遍
  - confirm
  - merge`;
