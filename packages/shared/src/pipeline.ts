// ============================================================================
// Pipelines: two ordered lists of blocks, stored as data. Every lane walks the
// first list on its own; the whole train walks the second one once.
// ============================================================================

import type { WorkflowTemplate } from './types.js';

export type BlockKind =
  | 'prepare' | 'develop' | 'check' | 'review' | 'open_pr' | 'merge' | 'confirm' | 'release';

export interface PipelineBlock {
  kind: BlockKind;
  on: boolean;
  /** prepare: install command. check: extra command. release: publish command. */
  command?: string;
  /** develop / review: who does it. "same" is the chat's own agent. */
  agent?: 'same' | 'claude' | 'codex';
  onFail?: 'fix_once' | 'stop';
  /** open_pr: labels to put on the pull request at GitHub. */
  labels?: string[];
}

export interface Pipeline {
  id: string;
  /** null for the ones that ship with Relay; those cannot be edited, only copied. */
  project_id: string | null;
  name: string;
  description: string;
  lane: PipelineBlock[];
  train: PipelineBlock[];
  created_at: number;
  updated_at: number;
}

export type PipelineDraft = Pick<Pipeline, 'name' | 'lane' | 'train'> & { description?: string };

/** What the editor and the timeline show for each block. */
export const BLOCK_INFO: Record<BlockKind, { label: string; hint: string; tokens: 'no' | 'yes' | 'conflict' }> = {
  prepare: { label: '准备', hint: '从最新的班车分支建工作树，跑安装命令', tokens: 'no' },
  develop: { label: '开发', hint: '完成需求，每项一个提交', tokens: 'yes' },
  check: { label: '检查', hint: '跑项目的检查命令，看退出码', tokens: 'no' },
  review: { label: '审查', hint: '让另一个 agent 看改动、列出问题', tokens: 'yes' },
  open_pr: { label: '开 PR', hint: '在本地记一份，有 GitHub 就同步过去', tokens: 'no' },
  merge: { label: '合并', hint: '先试合并重新检查，通过才推进', tokens: 'conflict' },
  confirm: { label: '确认', hint: '停下来等你点一次', tokens: 'no' },
  release: { label: '发布', hint: '在干净的工作树里跑项目的发布命令', tokens: 'no' },
};

const b = (kind: BlockKind, extra: Partial<PipelineBlock> = {}): PipelineBlock => ({
  kind, on: true,
  ...(kind === 'check' || kind === 'review' || kind === 'merge' ? { onFail: 'fix_once' as const } : {}),
  ...(kind === 'develop' ? { agent: 'same' as const } : {}),
  ...extra,
});

export const BUILTIN_PIPELINES: Pipeline[] = [
  {
    id: 'builtin:train', name: '班车', description: '每条 lane 一个 PR，攒成一趟车，确认后合进主干并发布',
    lane: [b('prepare'), b('develop'), b('check'), b('open_pr'), b('merge')],
    train: [b('check'), b('confirm'), b('merge'), b('release')],
  },
  {
    id: 'builtin:direct_pr', name: '独立 PR', description: '每条 lane 开一个 PR，由你自己合并',
    lane: [b('prepare'), b('develop'), b('check'), b('open_pr')], train: [],
  },
  {
    id: 'builtin:project_train', name: '项目自带班车', description: '开好带标签的 PR，确认后运行项目自己的发布脚本，由它合并',
    lane: [b('prepare'), b('develop'), b('check'), b('open_pr', { labels: ['train'] })],
    train: [b('confirm'), b('release')],
  },
  {
    id: 'builtin:changes_only', name: '只改不发', description: '改完并检查，留在工作树里等你看',
    lane: [b('prepare'), b('develop'), b('check')], train: [],
  },
].map((p) => ({ ...p, project_id: null, created_at: 0, updated_at: 0 }));

export function pipelineIdForTemplate(template: WorkflowTemplate): string {
  return template === 'custom' ? 'builtin:changes_only' : `builtin:${template}`;
}

const LANE_KINDS = new Set<BlockKind>(['prepare', 'develop', 'check', 'review', 'open_pr', 'merge']);
const TRAIN_KINDS = new Set<BlockKind>(['check', 'review', 'confirm', 'merge', 'release']);

/** Reasons a pipeline cannot be saved, in plain words. Empty when it is fine. */
export function validatePipeline(p: Pick<Pipeline, 'name' | 'lane' | 'train'>): string[] {
  const problems: string[] = [];
  const lane = p.lane.filter((x) => x.on).map((x) => x.kind);
  const train = p.train.filter((x) => x.on).map((x) => x.kind);
  const say = (kind: BlockKind) => `「${BLOCK_INFO[kind].label}」`;
  if (!p.name.trim()) problems.push('给流水线起个名字');
  for (const kind of lane) if (!LANE_KINDS.has(kind)) problems.push(`${say(kind)}只能放在整趟班车里`);
  for (const kind of train) if (!TRAIN_KINDS.has(kind)) problems.push(`${say(kind)}只能放在每条 lane 里`);
  if (lane.filter((k) => k === 'develop').length !== 1) problems.push('每条 lane 要有且只有一个「开发」');
  if (lane[0] !== 'prepare') problems.push('每条 lane 要从「准备」开始');
  for (const kind of ['prepare', 'open_pr', 'merge'] as const) {
    if (lane.filter((k) => k === kind).length > 1) problems.push(`每条 lane 只能有一个${say(kind)}`);
  }
  for (const kind of ['confirm', 'merge', 'release'] as const) {
    if (train.filter((k) => k === kind).length > 1) problems.push(`整趟班车只能有一个${say(kind)}`);
  }
  const develop = lane.indexOf('develop');
  for (const kind of ['check', 'review', 'open_pr', 'merge'] as const) {
    const at = lane.indexOf(kind);
    if (at >= 0 && at < develop) problems.push(`${say(kind)}要放在「开发」后面`);
  }
  const laneMerge = lane.indexOf('merge');
  if (laneMerge >= 0 && !lane.slice(0, laneMerge).includes('check')) problems.push('「合并」前面要有「检查」');
  if (laneMerge >= 0 && laneMerge !== lane.length - 1) problems.push('「合并」要放在每条 lane 的最后');
  if (train.includes('merge') && laneMerge < 0) problems.push('整趟班车要「合并」，每条 lane 就得先「合并」上车');
  if (laneMerge >= 0 && !train.includes('merge')) problems.push('每条 lane 合并上车后，整趟班车也要有「合并」才能进主干');
  const release = train.indexOf('release');
  if (release >= 0 && release !== train.length - 1) problems.push('「发布」要放在最后');
  const confirm = train.indexOf('confirm');
  if (confirm >= 0 && train.some((k, i) => i < confirm && (k === 'merge' || k === 'release'))) {
    problems.push('「确认」要放在「合并」和「发布」前面');
  }
  // Without a merge of its own, the project's script lands the pull requests.
  if (release >= 0 && !train.includes('merge') && !lane.includes('open_pr')) {
    problems.push('由项目脚本合并时，每条 lane 要先「开 PR」');
  }
  return [...new Set(problems)];
}

/** Something worth knowing before, or after, it happens. warn: may surprise you. */
export interface Caution {
  level: 'warn' | 'info';
  text: string;
}

/** What this pipeline will do that its owner may not expect. */
export function pipelineCautions(
  p: Pick<Pipeline, 'lane' | 'train'>,
  project: { hasChecks: boolean; releaseCmd?: string | null; branch: string },
): Caution[] {
  const lane = p.lane.filter((x) => x.on);
  const train = p.train.filter((x) => x.on);
  const out: Caution[] = [];
  const has = (list: PipelineBlock[], kind: BlockKind) => list.some((x) => x.kind === kind);
  const release = train.find((x) => x.kind === 'release');
  const command = release && (release.command?.trim() || project.releaseCmd?.trim());

  if (!has(lane, 'check')) out.push({ level: 'warn', text: '没有「检查」，改动不会被检查' });
  else if (!project.hasChecks && !lane.some((x) => x.kind === 'check' && x.command?.trim())) {
    out.push({ level: 'warn', text: '没有配置检查命令，改动会标成「未检查」' });
  }
  if (!has(train, 'confirm') && (has(train, 'merge') || command)) {
    const what = [has(train, 'merge') && `合进 ${project.branch}`, command && '运行发布命令'].filter(Boolean).join(' 并');
    out.push({ level: 'warn', text: `没有「确认」，全部上车后会自动${what}，不会先问你` });
  }
  if (release && !command) out.push({ level: 'info', text: `没有配置发布命令，走到「发布」会跳过，只合进 ${project.branch}` });
  if (!train.length) {
    out.push({ level: 'info', text: has(lane, 'open_pr') ? 'PR 开好后由你合并' : `改完留在工作树里，由你合并；合进 ${project.branch} 后 Relay 会认出来并收尾` });
  }
  return out;
}
