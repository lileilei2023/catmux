// ============================================================================
// Conversation intake: requirements dictated in a chat -> plan -> lanes -> train
//
// No separate orchestrator session. The conversation's own agent splits the
// requirements and runs lanes with its native subagents; Relay only parses two
// fenced blocks out of its replies (pure code, no extra model call).
//
// These texts travel inside user messages, never in the system prompt, and the
// notes are constant so they do not disturb the prompt cache.
// ============================================================================

import type { FlowItem, Task } from './types.js';

/** auto: only when the message asks for changes. train: the user chose the train. */
export type FlowMode = 'auto' | 'train';

const PLAN_FORMAT = [
  '```relay-plan',
  '{"items":[{"title":"需求标题","accept":["可检查的验收标准"],"lane":"A"}]}',
  '```',
  'lane 是你自己的并行分组：会改同一批文件、或有先后依赖的需求放同一条 lane。',
].join('\n');

const NOTES: Record<FlowMode, string> = {
  auto: [
    'Relay 工作台说明（固定文本，不是用户写的）：',
    '如果这条或之后的消息只是提问、分析或闲聊，照常处理，忽略本说明。',
    '如果用户要求动手改代码（一项或多项需求都算），先读必要的代码，把提到的每项需求都拆出来，不要遗漏或合并掉；关键信息不足时先提问。然后在回复末尾输出下面的代码块并结束本轮，此时先不要改文件。Relay 会登记需求、安排发布班车、建好独立工作树，再把路径发给你。',
    PLAN_FORMAT,
  ].join('\n'),
  train: [
    'Relay 工作台说明（固定文本，不是用户写的）：',
    '用户已指定这条消息走发布班车。先读必要的代码，把提到的每项需求都拆出来，不要遗漏或合并掉；关键信息不足时先提问。然后在回复末尾输出下面的代码块并结束本轮，此时先不要改文件。Relay 会登记需求、安排发布班车、建好独立工作树，再把路径发给你。',
    PLAN_FORMAT,
  ].join('\n'),
};

export function flowNote(mode: FlowMode): string {
  return NOTES[mode];
}

export function withFlowNote(text: string, mode: FlowMode): string {
  return `${text}\n\n<relay-flow>\n${NOTES[mode]}\n</relay-flow>`;
}

export function stripFlowNote(text: string): string {
  return text.replace(/\s*<relay-flow>[\s\S]*?<\/relay-flow>\s*$/, '');
}

/**
 * Comparison key for a message Relay sent and its echo in the CLI transcript.
 * Claude Code wraps long pastes in <pasted_content> tags and may break lines.
 */
export function messageKey(text: string): string {
  // Tags first: a long paste can be split in the middle of the note itself.
  return stripFlowNote(text.replace(/\s*<\/?pasted_content[^>]*>\s*/g, '').replace(/\s+/g, ''));
}

export interface PlannedItem {
  title: string;
  accept: string[];
  lane?: string;
}

export interface ReportedItem {
  id: number;
  status: 'done' | 'blocked';
  verify: string;
}

export type FlowBlock =
  | { kind: 'plan'; items: PlannedItem[] }
  | { kind: 'report'; items: ReportedItem[] };

const MAX_ITEMS = 50;
const BLOCK_RE = /^```relay-(plan|report)[ \t]*\r?\n([\s\S]*?)^```[ \t]*$/gm;

function clean(value: unknown, max: number): string {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, max) : '';
}

export function parseFlowBody(kind: string, body: string): FlowBlock | null {
  let raw: unknown;
  try {
    raw = JSON.parse(body);
  } catch {
    return null;
  }
  const list = (raw as { items?: unknown } | null)?.items;
  if (!Array.isArray(list) || !list.length || list.length > MAX_ITEMS) return null;
  const rows = list.filter((x): x is Record<string, unknown> => !!x && typeof x === 'object');
  if (kind === 'plan') {
    const items = rows.map((x) => ({
      title: clean(x.title, 200),
      accept: (Array.isArray(x.accept) ? x.accept : [x.accept])
        .map((a) => clean(a, 400)).filter(Boolean).slice(0, 20),
      lane: clean(x.lane, 20) || undefined,
    })).filter((x) => x.title);
    // A malformed entry must not silently drop one of the user's requirements.
    return items.length === list.length ? { kind: 'plan', items } : null;
  }
  const items = rows.flatMap((x): ReportedItem[] => {
    const id = Number(x.id);
    if (!Number.isInteger(id) || id < 1) return [];
    return [{ id, status: x.status === 'done' ? 'done' : 'blocked', verify: clean(x.verify, 1000) }];
  });
  return items.length ? { kind: 'report', items } : null;
}

/** The last valid block in a reply. */
export function parseFlowBlock(text: string): FlowBlock | null {
  let found: FlowBlock | null = null;
  for (const match of text.matchAll(BLOCK_RE)) {
    found = parseFlowBody(match[1], match[2]) ?? found;
  }
  return found;
}

export function addPlannedItems(existing: FlowItem[], planned: PlannedItem[]): FlowItem[] {
  const next = existing.reduce((max, x) => Math.max(max, x.id), 0) + 1;
  return [...existing, ...planned.map((x, i): FlowItem => ({ ...x, id: next + i, status: 'todo' }))];
}

/** Done needs evidence; a claim without any verification stays open. */
export function applyReport(items: FlowItem[], report: ReportedItem[]): FlowItem[] {
  return items.map((item) => {
    const hit = report.find((r) => r.id === item.id);
    if (!hit) return item;
    const status = hit.status === 'blocked' ? 'blocked' : hit.verify ? 'done' : 'todo';
    return { ...item, status, verify: hit.verify || undefined };
  });
}

export function unfinishedItems(items: FlowItem[]): FlowItem[] {
  return items.filter((x) => x.status !== 'done');
}

const REPORT_RULES = [
  '全部处理完后，在回复末尾输出：',
  '```relay-report',
  '{"items":[{"id":1,"status":"done","verify":"运行了什么、结果如何"},{"id":2,"status":"blocked","verify":"卡在哪里、需要什么"}]}',
  '```',
  '每一项都要出现。Relay 会据此运行门禁并自动上车；有遗漏、blocked 或没写验证结果的，不会上车。',
].join('\n');

function itemLines(items: FlowItem[]): string {
  return items.map((x) => [
    `${x.id}. ${x.title}${x.lane ? `（lane ${x.lane}）` : ''}`,
    ...x.accept.map((a) => `   - 验收：${a}`),
  ].join('\n')).join('\n');
}

/** Sent once the worktree exists; also the brief when a task starts from the pool. */
export function buildFlowPrompt(
  task: Pick<Task, 'worktree_path' | 'branch_name'>,
  items: FlowItem[],
  trainName?: string | null,
): string {
  return [
    `Relay 已登记 ${items.length} 项需求${trainName ? `，搭乘「${trainName}」` : ''}，现在开始实现。`,
    '',
    `工作树：${task.worktree_path ?? '当前目录'}`,
    ...(task.branch_name ? [`分支：${task.branch_name}`] : []),
    '所有改动只写在这个工作树里，不要改主目录，也不要自行推送、合并或发布。',
    '',
    itemLines(items),
    '',
    '互不冲突的 lane 用你自己的子代理并行，各改各的文件；只有一条 lane 就直接做，不必开子代理。',
    '每一项都要做完并实际验证（跑测试、构建或直接操作一遍）。不要跳过测试或删除断言。',
    REPORT_RULES,
  ].join('\n');
}

export function buildContinuePrompt(items: FlowItem[]): string {
  return [
    '以下需求还没有完成或没有验证结果，请继续：',
    itemLines(unfinishedItems(items)),
    '',
    REPORT_RULES,
  ].join('\n');
}

export const REPAIR_REPORT_NOTE =
  '修好后重新输出 relay-report 代码块（包含全部条目），Relay 会再跑一次门禁；再次失败会冻结现场。';

// ---- Attachments ----

export interface MessageAttachment {
  label: string;
  path: string;
  name: string;
  /** Relay's own copy, used for thumbnails. */
  url: string;
  image: boolean;
}

const ATTACHMENT_RE = /^(?:\[((?:图|附件)\d+)\] )?(\/[^\n]*\/(relay-upload[.-][\w-]+)\/([^/\n]+))$/gm;

/** Split a sent message into the visible text and its labelled attachments. */
export function splitAttachments(text: string): { body: string; files: MessageAttachment[] } {
  const files: MessageAttachment[] = [];
  let images = 0;
  let others = 0;
  const body = text.replace(ATTACHMENT_RE, (_line, label: string | undefined, path: string, token: string, name: string) => {
    const image = /\.(png|jpe?g|gif|webp)$/i.test(name);
    const fallback = image ? `图${(images += 1)}` : `附件${(others += 1)}`;
    files.push({
      label: label ?? fallback, path, name, image,
      url: `/api/attachments/${encodeURIComponent(token)}/${encodeURIComponent(name)}`,
    });
    return '';
  });
  if (!files.length) return { body: text, files };
  return { body: body.replace(/\n*(附件（编号对应正文标记）：|请读取以下附件：)\s*$/, '').trimEnd(), files };
}
