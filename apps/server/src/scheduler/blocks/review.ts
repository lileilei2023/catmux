// Review: someone who did not write it reads the change. Codex gets it on its
// own; otherwise the chat hands it to a fresh subagent.

import { buildFixPrompt, buildReviewPrompt, parseReview, type LaneBrief, type Project, type ReviewIssue, type ReviewResult, type Run, type Task } from '@relay/shared';
import { addDetachedWorktree, execGitOrThrow, removeDetachedWorktree, resolveBaseRef, revParse } from '../../git/index.js';
import type { FlowEngine } from '../engine.js';
import { REVIEW_TITLE as TITLE, codexRuns, runCodex } from './codex.js';
import { laneBase } from './prepare.js';
import type { LaneBlock, Outcome, TrainBlock } from './types.js';

const MAX_DIFF_BYTES = 120_000;

const mind = (block: { prompt?: string }) => (block.prompt ? `特别留意：${block.prompt}\n\n` : '');

async function changeText(e: FlowEngine, project: Project, dir: string, base: string): Promise<string> {
  const diff = await execGitOrThrow(dir, ['diff', '--no-color', '--no-ext-diff', base, 'HEAD'], e.git(project));
  return Buffer.byteLength(diff) <= MAX_DIFF_BYTES ? `改动：\n${diff}` : `改动较大，用 \`git diff ${base} HEAD\` 分文件看。`;
}

function verdict(brief: Pick<LaneBrief, 'key' | 'worktree'>, result: ReviewResult): Outcome {
  if (!result.issues.length) return { do: 'next', summary: '审查没有发现问题' };
  const list = result.issues.map((x) => `- ${x.file}${x.line ? `:${x.line}` : ''} ${x.problem}`).join('\n');
  return { do: 'fix', summary: `审查发现 ${result.issues.length} 个问题`, detail: list, text: buildFixPrompt(brief, `审查发现这些问题，逐条核实，属实的修好，不属实的在 verify 里说明：\n${list}`) };
}

/** What the last finished review of this lane asked for, read back from its own output. */
async function earlierIssues(e: FlowEngine, project: Project, task: Task, block: Run): Promise<ReviewIssue[]> {
  const done = codexRuns(e, { task }).filter((x) => x.title === TITLE && x.started_at < block.started_at && x.status === 'passed');
  for (const run of done.reverse()) {
    const { message } = await e.codex.poll(e.exec(project), `codex-${run.id}`).catch(() => ({ message: null }));
    const found = message ? parseReview(message) : null;
    if (found) return found.issues;
  }
  return [];
}

export const review: LaneBlock = async (e, step) => {
  const { project, task, block, run } = step;
  const brief = e.brief(task);
  const dir = task.worktree_path ?? project.cwd;
  const base = await laneBase(e, project, task);
  if (block.agent === 'codex') {
    const out = await runCodex(e, { project, task, cwd: dir, block: run, title: TITLE, sandbox: 'read-only', effort: 'medium',
      prompt: async () => buildReviewPrompt(brief, mind(block) + await changeText(e, project, dir, base), await earlierIssues(e, project, task, run)) });
    if (out.do !== 'done') return out;
    const result = parseReview(out.message);
    return result ? verdict(brief, result) : { do: 'stop', summary: '审查没有给出能识别的结论，不能当作通过' };
  }
  const result = e.takeReview(task.id);
  if (result) return verdict(brief, result);
  if (!e.chatOf(task)) return { do: 'stop', summary: '来源对话不在了，没法审查' };
  if (run.status === 'running' && !run.agent) {
    const change = `${mind(block)}在 ${dir} 里用 \`git diff ${base} HEAD\` 看改动。`;
    e.store.setOutbox(task.id, { kind: 'text', text: `用一个新的子代理做下面的审查，把它给出的代码块原样输出，先不要改代码。${e.store.listRuns({ taskId: task.id }).some((x) => x.block === 'review' && x.status === 'failed') ? '这是复审：只核对上次提出的问题，不找新的。' : ''}\n\n${buildReviewPrompt(brief, change)}` });
    e.setRun(run.id, { status: 'waiting' });
    void e.flush(task.session_id!);
  } else if (run.status === 'waiting') void e.flush(task.session_id!);
  return { do: 'wait' };
};

async function reviewTrain(e: FlowEngine, step: Parameters<TrainBlock>[1]): Promise<Outcome> {
  const { project, train, block, run } = step;
  if (!e.trainMerges(train)) return { do: 'next', summary: '每条 PR 已分别审查', skipped: true };
  if (block.agent !== 'codex') return { do: 'stop', summary: '整趟班车的审查要指定 Codex' };
  const o = e.git(project); const name = `rev-${train.id}`;
  const head = (await revParse(project.cwd, `refs/heads/${train.branch_name}`, o))!;
  const lanes: Task[] = e.aboard(train);
  const brief = { key: '班车', worktree: '', items: lanes.flatMap((x) => e.brief(x).items) };
  const cwd = await addDetachedWorktree(project.cwd, name, head, o);
  const base = (await execGitOrThrow(project.cwd, ['merge-base', head, (await resolveBaseRef(project.cwd, train.base_branch, o)).sha], o)).trim();
  const out = await runCodex(e, { project, train, cwd, block: run, title: TITLE, sandbox: 'read-only', effort: 'medium',
    prompt: async () => buildReviewPrompt(brief, mind(block) + await changeText(e, project, cwd, base)) });
  if (out.do !== 'done') return out;
  await removeDetachedWorktree(project.cwd, name, o);
  const result = parseReview(out.message);
  return result ? verdict(brief, result) : { do: 'stop', summary: '审查没有给出能识别的结论，不能当作通过' };
}

export const trainReview: TrainBlock = (e, step) => reviewTrain(e, step);
