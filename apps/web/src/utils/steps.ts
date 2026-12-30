import type { SessionEvent, ToolResultEventPayload, ToolUseEventPayload } from '@relay/shared';

export type Results = Map<string, Pick<ToolResultEventPayload, 'isError'>>;
const toolOf = (ev: SessionEvent) => ev.payload as Partial<ToolUseEventPayload>;

/** What happened between two pieces of text belongs together: a run of thinking and tool calls becomes one block,
 *  with the notes that a background task has ended. A sub-agent has its own fold and stays outside, and so does a note that something went wrong. */
export function groupSteps(events: SessionEvent[], isSubagent: (ev: SessionEvent) => boolean): SessionEvent[][] {
  const out: SessionEvent[][] = [];
  let run: SessionEvent[] | null = null;
  for (const ev of events) {
    if (ev.kind === 'usage' || ev.kind === 'gate') continue;   // shown elsewhere
    const note = ev.kind === 'system' && ev.payload.code === 'claude_task_notification' && ev.payload.level !== 'warn' && ev.payload.level !== 'error';
    if (note || ev.kind === 'thinking' || (ev.kind === 'tool_use' && !isSubagent(ev))) {
      if (run) run.push(ev);
      else out.push((run = [ev]));
    } else {
      run = null;
      out.push([ev]);
    }
  }
  return out;
}

const KINDS: Array<[RegExp, (n: number) => string]> = [
  [/^(Bash|shell|exec)/i, n => `运行 ${n} 条命令`],
  [/^(Edit|Write|MultiEdit|NotebookEdit)$/, n => `编辑 ${n} 个文件`],
  [/^Read$/, n => `读取 ${n} 个文件`],
  [/^(Glob|Grep|LS|WebSearch|ToolSearch)$/, n => `搜索 ${n} 次`],
  [/^WebFetch$/, n => `打开 ${n} 个网页`],
];

/** The one line for a run: what was done, how many failed, and the step under way. */
export function summarizeSteps(steps: SessionEvent[], results: Results) {
  const counts = new Map<number, Set<string>>();
  let failed = 0;
  let current: SessionEvent | null = null;
  for (const ev of steps) {
    if (ev.kind !== 'tool_use') continue;
    const tu = toolOf(ev);
    const kind = KINDS.findIndex(([re]) => re.test(tu.name ?? ''));
    // files are counted once however often they were touched
    const what = (kind === 1 || kind === 2) && tu.input ? String(tu.input.file_path ?? tu.input.notebook_path ?? tu.input.path ?? ev.id) : String(ev.id);
    counts.set(kind, (counts.get(kind) ?? new Set()).add(what));
    const result = results.get(tu.toolUseId ?? '');
    if (result?.isError) failed++;
    if (!result) current = ev;
  }
  const parts = [...counts].sort(([a], [b]) => (a < 0 ? 99 : a) - (b < 0 ? 99 : b))
    .map(([kind, set]) => (kind < 0 ? `调用 ${set.size} 次工具` : KINDS[kind][1](set.size)));
  return { text: parts.join('，') || (steps.some(ev => ev.kind === 'thinking') ? '思考过程' : '后台任务已完成'), failed, current };
}

/** One tool call in words: what it is for, if the agent said so, else what it works on. */
export function describeTool(name: string, input: Record<string, unknown>): string {
  for (const key of ['file_path', 'notebook_path', 'path', 'description', 'pattern', 'command', 'query', 'url']) {
    const v = input[key];
    if (typeof v === 'string' && v.trim()) return v.replace(/\s+/g, ' ').trim().slice(0, 300);
  }
  const first = Object.values(input).find(v => typeof v === 'string' && v.trim());
  return typeof first === 'string' ? first.replace(/\s+/g, ' ').trim().slice(0, 300) : name;
}

const isAgentCall = (block: SessionEvent[]) => block.length === 1 && block[0].kind === 'tool_use';

/** Subtasks started one after another are shown as one list. Bookkeeping between them does not split it. */
export function joinSubagents(blocks: SessionEvent[][], isSubagent: (ev: SessionEvent) => boolean): SessionEvent[][] {
  const out: SessionEvent[][] = [];
  let open: SessionEvent[] | null = null;
  for (const block of blocks) {
    if (block.length === 1 && block[0].kind === 'subagent') continue;   // told by the list itself
    if (isAgentCall(block) && isSubagent(block[0])) {
      if (open) open.push(block[0]);
      else out.push((open = [block[0]]));
    } else {
      open = null;
      out.push(block);
    }
  }
  return out;
}
