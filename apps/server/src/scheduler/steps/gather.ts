// Bringing together what a group handed in: a step of its own, given the
// originals as files.

export interface GatherInput {
  request: string;
  brief: string | null;
  /** What the user calls the gathered result. */
  name?: string;
  results: Array<{ name: string; file: string }>;
  missing: Array<{ name: string; why: string }>;
  prompt?: string;
}

export function gatherText(x: GatherInput): string {
  return [
    '你在汇总几份各自独立完成的结果。只读，不要改任何文件。',
    ...(x.brief ? ['任务：', x.brief] : []),
    '用户原话：', x.request,
    '逐份读原件，不要只看开头：',
    ...x.results.map((r) => `- ${r.name}：${r.file}`),
    ...(x.missing.length ? [`缺少这些（汇总里写明没有它们）：${x.missing.map((m) => `${m.name}（${m.why}）`).join('、')}`] : []),
    ...(x.prompt?.trim() ? ['要求：', x.prompt.trim()] : []),
    ...(x.name?.trim() ? [`汇总出来的东西叫「${x.name.trim()}」，按这个来写，标题用这个名字。`] : []),
    '最后一次回复写完整的汇总。末尾单独一节，标题是「## 分歧」，逐条列出各份不一致的地方和各自的说法；没有就写「无」。不要为了一致而抹掉分歧。',
  ].join('\n');
}
