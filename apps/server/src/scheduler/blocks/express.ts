// The one exception to "nothing merges unasked": a P00 train leaves by itself,
// and only while everything below holds. Anything else asks as usual.

import { isTrustedItem, type Project, type Train } from '@relay/shared';
import { configuredChecks, enabled, type FlowEngine } from '../engine.js';

/** Why this P00 train has to ask. Empty: it may merge and release by itself. */
export function expressProblems(e: FlowEngine, project: Project, train: Train): string[] {
  const lanes = e.aboard(train);
  // Also what the user has marked as finished: its code is on the train all the same.
  const items = lanes.flatMap((x) => e.store.listItems({ taskId: x.id })).filter((x) => x.status !== 'cancelled');
  const out: string[] = [];
  if (!e.trainMerges(train)) out.push('合并由项目自己的脚本做，可能带上别的 PR');
  if (!lanes.length || lanes.some((x) => !x.context?.express) || items.some((x) => x.priority !== 'P00')) out.push('车上有不是 P00 的改动');
  for (const x of items) if (!isTrustedItem(x, project.config)) out.push(`#${x.number} 是外部的人提的，还没确认过`);
  const checks = lanes.map((x) => enabled(e.pipelineOf(x).lane).filter((b) => b.kind === 'check'));
  if (checks.some((list) => !list.length || !list.some((b) => configuredChecks(project, b.command)))) out.push('没有配置检查命令');
  else if (lanes.some((x) => !x.gate_report?.passed)) out.push('检查没有通过');
  if (train.ci_status === 'fail') out.push('GitHub 上的 CI 没通过');
  return out;
}
