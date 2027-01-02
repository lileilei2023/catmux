// The same pipeline as text. Nothing is stored as YAML: it is written from the
// blocks when somebody looks, and read back into blocks when it is saved.

import { isScalar, LineCounter, parseDocument, stringify, type Document } from 'yaml';
import { isCodexModel, LANE_EFFORTS, LANE_MODELS, PIPELINE_LIMITS, blockLabel, isLaneEffort, isLaneModel, mayContinue, type BlockKind, type PipelineBlock, type PipelineDraft } from '@relay/shared';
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

export function toYaml(p: PipelineDraft): string {
  return stringify({ name: p.name, lane: p.lane.map(write), train: p.train.map(write) }, { lineWidth: 0, nullStr: '' });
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

export interface YamlResult { draft: PipelineDraft | null; problems: string[] }

/** `known` keeps the ids of steps that are still there, so that their earlier runs stay theirs. */
export function fromYaml(text: string, known: PipelineDraft): YamlResult {
  const lines = new LineCounter();
  const doc = parseDocument(text, { lineCounter: lines, prettyErrors: false });
  const problems = doc.errors.map(e => `第 ${lines.linePos(e.pos[0]).line} 行写法不对：${e.message}`);
  if (problems.length) return { draft: null, problems };
  let root: unknown;
  try { root = doc.toJS({ maxAliasCount: 20 }); } catch { return { draft: null, problems: ['引用太多，展开不了'] }; }
  if (!root || typeof root !== 'object' || Array.isArray(root)) return { draft: null, problems: ['最外层要有 name、lane 和 train'] };
  const top = root as Record<string, unknown>;
  for (const key of Object.keys(top)) if (!['name', 'lane', 'train'].includes(key)) problems.push(`不认识「${key}」，最外层只有 name、lane 和 train`);
  const ids = new Map([...known.lane, ...known.train].flatMap(b => (b.kind === 'custom' && b.id && b.name ? [[b.name.trim(), b.id] as const] : [])));

  const read = (column: Column): PipelineBlock[] => {
    const list = top[column] ?? [];
    if (!Array.isArray(list)) { problems.push(`${column} 要写成一列步骤，每行用「- 」开头`); return []; }
    return list.flatMap((raw, i): PipelineBlock[] => {
      const line = lineOf(doc, lines, [column, i]);
      const say = (what: string) => { problems.push(`第 ${line} 行：${what}`); };
      const step: Record<string, unknown> | null = typeof raw === 'string' ? { [raw]: null } : raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : null;
      if (!step) { say('这里要写一个步骤'); return []; }
      const words: string[] = COLUMN_KINDS[column].map(WORD);
      const named = Object.keys(step).filter(key => words.includes(key));
      const strange = Object.keys(step).filter(key => !words.includes(key) && !(key in EXTRA));
      if (strange.length) { say(`不认识「${strange.join('、')}」，这里可以写 ${words.join('、')}`); return []; }
      if (named.length !== 1) { say(named.length ? `一个步骤只能有一种，这里写了 ${named.join('、')}` : `没写是哪种步骤：${words.join('、')}`); return []; }
      const kind: BlockKind = named[0] === 'run' ? 'custom' : named[0] as BlockKind;
      const block = newBlock(kind);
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
      return [block];
    });
  };
  const lane = read('lane'); const train = read('train');
  if (problems.length) return { draft: null, problems };
  return { draft: { ...known, name: typeof top.name === 'string' || typeof top.name === 'number' ? String(top.name) : known.name, lane, train }, problems };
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
