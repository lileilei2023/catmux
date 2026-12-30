import type { GateReport, Task, Train, TrainCiStatus } from '@relay/shared';
import {
  execGhOrThrow,
  execGit,
  execGitOrThrow,
  validateRefName,
  type CommandRunner,
  type GhExecFn,
} from './exec.js';

export interface PublishTaskDraftPrParams {
  projectCwd: string;
  task: Pick<
    Task,
    'id' | 'title' | 'description' | 'branch_name' | 'github_issue_num' | 'gate_report'
  > & {
    acceptance?: string[];
  };
  targetBranch: string;
  ghExec?: GhExecFn;
  runner?: CommandRunner;
  skipPush?: boolean;
}

export interface PublishTaskDraftPrResult {
  prUrl: string;
  alreadyExisted: boolean;
  branchName: string;
  targetBranch: string;
  closedIssues: number[];
  body: string;
}

export interface PublishTrainPrParams {
  projectCwd: string;
  train: Pick<Train, 'id' | 'name' | 'base_branch' | 'branch_name'>;
  boardedTasks: Array<
    Pick<Task, 'id' | 'title' | 'github_issue_num' | 'gate_report' | 'candidate_sha' | 'context'>
  >;
  ghExec?: GhExecFn;
  runner?: CommandRunner;
  skipPush?: boolean;
}

export interface PublishTrainPrOutput {
  prUrl: string;
  alreadyExisted: boolean;
  branchName: string;
  baseBranch: string;
  boardedTaskIds: string[];
  closedIssues: number[];
  body: string;
}

export interface ImportGitHubIssuesParams {
  projectCwd: string;
  label?: string;
  limit?: number;
  ghExec?: GhExecFn;
  runner?: CommandRunner;
}

export interface ImportedIssueDraft {
  github_issue_num: number;
  title: string;
  description: string;
  labels: string[];
  priority: 1 | 2 | 3;
  acceptance: string[];
}

export interface SyncPrSignalsParams {
  projectCwd: string;
  headBranch: string;
  trustedReviewers: string[];
  ghExec?: GhExecFn;
  runner?: CommandRunner;
}

export interface TrustedPrComment {
  author: string;
  body: string;
  createdAt: string;
  url?: string;
}

export interface FailedCiCheck {
  name: string;
  conclusion?: string;
  detailsUrl?: string;
}

export interface PrSignalsResult {
  prNumber: number | null;
  prUrl: string | null;
  ciStatus: TrainCiStatus;
  trustedComments: TrustedPrComment[];
  ignoredUntrustedCount: number;
  failedChecks: FailedCiCheck[];
}

function formatGateSummary(report: GateReport | null | undefined): string {
  if (!report) {
    return '- _No 0-Token gate report attached._';
  }
  const header = report.passed ? 'PASSED' : 'FAILED';
  const lines = [`- **Overall**: ${header}`];
  for (const check of report.checks) {
    const icon =
      check.status === 'pass' ? '[PASS]' : check.status === 'skipped' ? '[SKIP]' : '[FAIL]';
    lines.push(`  - ${icon} **${check.label}** (${check.durationMs}ms): ${check.summary}`);
  }
  return lines.join('\n');
}

function extractPrUrl(stdout: string): string {
  const lines = stdout
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  for (let i = lines.length - 1; i >= 0; i--) {
    const match = /https?:\/\/\S+/.exec(lines[i]);
    if (match) return match[0];
  }
  return lines[lines.length - 1] ?? '';
}

async function pushBranchSafely(
  projectCwd: string,
  branchName: string,
  opts: { runner?: CommandRunner; hasCustomGhExec: boolean; skipPush?: boolean },
): Promise<void> {
  if (opts.skipPush) return;

  const remoteCheck = await execGit(
    projectCwd,
    ['config', '--get', 'remote.origin.url'],
    { runner: opts.runner },
  );
  const hasOrigin = remoteCheck.exitCode === 0 && remoteCheck.stdout.trim().length > 0;

  if (!hasOrigin) {
    // Allow unit tests with mocked `ghExec` and local-only temp repos to test PR
    // idempotency without requiring a network remote; fail loudly in real runs.
    if (opts.hasCustomGhExec) return;
    throw new Error(
      `Cannot push branch "${branchName}": no "origin" remote configured in "${projectCwd}"`,
    );
  }

  // Never uses --force
  await execGitOrThrow(
    projectCwd,
    ['push', '-u', 'origin', `${branchName}:${branchName}`],
    { runner: opts.runner, timeoutMs: 150_000 },
  );
}

async function findExistingPrUrl(
  projectCwd: string,
  headBranch: string,
  opts: { ghExec?: GhExecFn; runner?: CommandRunner },
): Promise<string | null> {
  const out = await execGhOrThrow(
    projectCwd,
    ['pr', 'list', '--head', headBranch, '--json', 'url'],
    { ghExec: opts.ghExec, runner: opts.runner },
  );
  let parsed: unknown;
  try {
    parsed = JSON.parse(out.trim() || '[]');
  } catch {
    throw new Error(`Failed to parse gh pr list JSON output: ${out.slice(0, 200)}`);
  }
  if (!Array.isArray(parsed) || parsed.length === 0) {
    return null;
  }
  const first = parsed[0] as { url?: unknown };
  return typeof first?.url === 'string' && first.url.trim().length > 0
    ? first.url.trim()
    : null;
}

/**
 * Idempotently publish a single task branch as a GitHub Draft PR.
 * Always checks `gh pr list --head <branch> --json url` first; never force-pushes
 * and never auto-merges.
 */
export async function publishTaskDraftPr(
  params: PublishTaskDraftPrParams,
): Promise<PublishTaskDraftPrResult> {
  const { projectCwd, task, targetBranch, ghExec, runner, skipPush } = params;
  if (!task.branch_name) {
    throw new Error(`Task "${task.id}" has no branch_name assigned`);
  }
  const branchName = validateRefName(task.branch_name);
  validateRefName(targetBranch);

  const closedIssues =
    typeof task.github_issue_num === 'number' &&
    Number.isInteger(task.github_issue_num) &&
    task.github_issue_num > 0
      ? [task.github_issue_num]
      : [];

  const bodyParts: string[] = [
    `## Task: ${task.title}`,
    '',
    task.description.trim() || '_No description provided._',
  ];

  if (task.acceptance && task.acceptance.length > 0) {
    bodyParts.push('', '### Acceptance Criteria');
    for (const item of task.acceptance) {
      bodyParts.push(`- [x] ${item}`);
    }
  }

  bodyParts.push('', '### 0-Token Verification Gate', formatGateSummary(task.gate_report));

  if (closedIssues.length > 0) {
    bodyParts.push('', ...closedIssues.map((num) => `Closes #${num}`));
  }

  bodyParts.push(
    '',
    '---',
    '_Created as a Draft PR by Relay Workbench. Human review and manual merge required._',
  );
  const body = bodyParts.join('\n');

  const existingUrl = await findExistingPrUrl(projectCwd, branchName, { ghExec, runner });
  if (existingUrl) {
    return {
      prUrl: existingUrl,
      alreadyExisted: true,
      branchName,
      targetBranch,
      closedIssues,
      body,
    };
  }

  await pushBranchSafely(projectCwd, branchName, {
    runner,
    hasCustomGhExec: Boolean(ghExec),
    skipPush,
  });

  const createOut = await execGhOrThrow(
    projectCwd,
    [
      'pr',
      'create',
      '--draft',
      '--base',
      targetBranch,
      '--head',
      branchName,
      '--title',
      task.title,
      '--body',
      body,
    ],
    { ghExec, runner },
  );

  return {
    prUrl: extractPrUrl(createOut),
    alreadyExisted: false,
    branchName,
    targetBranch,
    closedIssues,
    body,
  };
}

/**
 * Idempotently publish a single consolidated Draft PR for a Release Train branch
 * summarizing all boarded tasks, linked `Closes #<issue>` references, and
 * 0-Token gate verification proofs. Never auto-merges.
 */
export async function publishTrainPr(
  params: PublishTrainPrParams,
): Promise<PublishTrainPrOutput> {
  const { projectCwd, train, boardedTasks, ghExec, runner, skipPush } = params;
  const branchName = validateRefName(train.branch_name);
  const baseBranch = validateRefName(train.base_branch);

  const boardedTaskIds = boardedTasks.map((t) => t.id);
  const issueSet = new Set<number>();
  for (const t of boardedTasks) {
    for (const n of t.context?.issueNumbers ?? []) if (Number.isSafeInteger(n) && n > 0) issueSet.add(n);
    if (
      typeof t.github_issue_num === 'number' &&
      Number.isInteger(t.github_issue_num) &&
      t.github_issue_num > 0
    ) {
      issueSet.add(t.github_issue_num);
    }
  }
  const closedIssues = Array.from(issueSet).sort((a, b) => a - b);

  const bodyParts: string[] = [
    `## Release Train: ${train.name}`,
    '',
    `- **Train Branch**: \`${branchName}\` -> \`${baseBranch}\``,
    `- **Boarded Carriages**: ${boardedTasks.length}`,
    '',
    '### Boarded Tasks',
  ];

  if (boardedTasks.length === 0) {
    bodyParts.push('- _No boarded tasks recorded._');
  } else {
    for (const task of boardedTasks) {
      const issueTag = task.github_issue_num ? ` (#${task.github_issue_num})` : '';
      const shaTag = task.candidate_sha ? ` \`${task.candidate_sha.slice(0, 8)}\`` : '';
      const gateTag = task.gate_report
        ? task.gate_report.passed
          ? 'Gate: PASS'
          : 'Gate: FAIL'
        : 'Gate: N/A';
      bodyParts.push(`- [x] **${task.title}**${issueTag}${shaTag} — ${gateTag}`);
      for (const item of task.context?.items ?? []) {
        bodyParts.push(`  - ${item.title}${item.verify ? ` — 验证：${item.verify}` : ''}`);
      }
    }
  }

  bodyParts.push('', '### 0-Token Gate Verification Proof');
  if (boardedTasks.length === 0) {
    bodyParts.push('- _No gate reports._');
  } else {
    for (const task of boardedTasks) {
      bodyParts.push(`#### ${task.title} (\`${task.id}\`)`);
      bodyParts.push(formatGateSummary(task.gate_report));
    }
  }

  if (closedIssues.length > 0) {
    bodyParts.push('', ...closedIssues.map((num) => `Closes #${num}`));
  }

  bodyParts.push(
    '',
    '---',
    '_Consolidated Release Train Draft PR created by Relay Workbench. Human approval and manual merge required._',
  );
  const body = bodyParts.join('\n');

  const existingUrl = await findExistingPrUrl(projectCwd, branchName, { ghExec, runner });
  if (existingUrl) {
    return {
      prUrl: existingUrl,
      alreadyExisted: true,
      branchName,
      baseBranch,
      boardedTaskIds,
      closedIssues,
      body,
    };
  }

  await pushBranchSafely(projectCwd, branchName, {
    runner,
    hasCustomGhExec: Boolean(ghExec),
    skipPush,
  });

  const prTitle = `[Release Train] ${train.name} (${boardedTasks.length} tasks)`;
  const createOut = await execGhOrThrow(
    projectCwd,
    [
      'pr',
      'create',
      '--draft',
      '--base',
      baseBranch,
      '--head',
      branchName,
      '--title',
      prTitle,
      '--body',
      body,
    ],
    { ghExec, runner },
  );

  return {
    prUrl: extractPrUrl(createOut),
    alreadyExisted: false,
    branchName,
    baseBranch,
    boardedTaskIds,
    closedIssues,
    body,
  };
}

function inferPriorityFromLabels(labels: string[]): 1 | 2 | 3 {
  const lower = labels.map((l) => l.toLowerCase());
  if (
    lower.some((l) =>
      ['p0', 'p1', 'urgent', 'critical', 'high', 'priority:high', 'bug'].includes(l),
    )
  ) {
    return 1;
  }
  if (lower.some((l) => ['p3', 'low', 'priority:low', 'nice-to-have'].includes(l))) {
    return 3;
  }
  return 2;
}

function extractAcceptanceFromBody(body: string): string[] {
  const items: string[] = [];
  for (const line of body.split('\n')) {
    const match = /^\s*[-*]\s+\[[ xX]\]\s+(.+)$/.exec(line);
    if (match) {
      const text = match[1].trim();
      if (text.length > 0) items.push(text);
    }
  }
  return items;
}

/**
 * Import open GitHub issues via `gh issue list` into deterministic 0-Token task drafts.
 */
export async function importGitHubIssues(
  params: ImportGitHubIssuesParams,
): Promise<ImportedIssueDraft[]> {
  const { projectCwd, label, limit = 30, ghExec, runner } = params;
  const args = [
    'issue',
    'list',
    '--state',
    'open',
    '--json',
    'number,title,body,labels',
    '--limit',
    String(Math.max(1, Math.min(200, Math.floor(limit)))),
  ];
  if (label && label.trim().length > 0) {
    args.push('--label', label.trim());
  }

  const out = await execGhOrThrow(projectCwd, args, { ghExec, runner });
  let rawList: unknown;
  try {
    rawList = JSON.parse(out.trim() || '[]');
  } catch {
    throw new Error(`Failed to parse gh issue list JSON output: ${out.slice(0, 200)}`);
  }
  if (!Array.isArray(rawList)) {
    return [];
  }

  const drafts: ImportedIssueDraft[] = [];
  for (const item of rawList) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as {
      number?: unknown;
      title?: unknown;
      body?: unknown;
      labels?: unknown;
    };
    if (typeof rec.number !== 'number' || !Number.isInteger(rec.number)) continue;
    const title = typeof rec.title === 'string' ? rec.title.trim() : `Issue #${rec.number}`;
    const body = typeof rec.body === 'string' ? rec.body.trim() : '';
    const labels: string[] = [];
    if (Array.isArray(rec.labels)) {
      for (const lbl of rec.labels) {
        if (typeof lbl === 'string' && lbl.trim()) {
          labels.push(lbl.trim());
        } else if (lbl && typeof lbl === 'object' && typeof (lbl as { name?: unknown }).name === 'string') {
          const name = (lbl as { name: string }).name.trim();
          if (name) labels.push(name);
        }
      }
    }

    drafts.push({
      github_issue_num: rec.number,
      title,
      description: body || title,
      labels,
      priority: inferPriorityFromLabels(labels),
      acceptance: extractAcceptanceFromBody(body),
    });
  }

  return drafts;
}

interface RawCheckEntry {
  name?: string;
  context?: string;
  status?: string;
  conclusion?: string | null;
  state?: string;
  detailsUrl?: string;
  targetUrl?: string;
}

interface RawCommentEntry {
  author?: { login?: string } | string | null;
  body?: string | null;
  createdAt?: string;
  submittedAt?: string;
  url?: string;
}

interface RawPrSignalPayload {
  number?: number;
  url?: string;
  statusCheckRollup?: RawCheckEntry[];
  comments?: RawCommentEntry[];
  reviews?: RawCommentEntry[];
}

const FAIL_CONCLUSIONS = new Set([
  'FAILURE',
  'TIMED_OUT',
  'ACTION_REQUIRED',
  'STARTUP_FAILURE',
  'CANCELLED',
  'ERROR',
]);

const PASS_CONCLUSIONS = new Set(['SUCCESS', 'NEUTRAL', 'SKIPPED']);

const PENDING_STATES = new Set([
  'QUEUED',
  'IN_PROGRESS',
  'PENDING',
  'WAITING',
  'REQUESTED',
  'EXPECTED',
]);

function evaluateCiStatus(rollup: RawCheckEntry[] | undefined): {
  ciStatus: TrainCiStatus;
  failedChecks: FailedCiCheck[];
} {
  if (!Array.isArray(rollup) || rollup.length === 0) {
    return { ciStatus: 'unknown', failedChecks: [] };
  }

  const failedChecks: FailedCiCheck[] = [];
  let hasPending = false;
  let allPassed = true;

  for (const check of rollup) {
    const name = check.name || check.context || 'unnamed-check';
    const conclusion = (check.conclusion ?? check.state ?? '').toUpperCase();
    const status = (check.status ?? '').toUpperCase();

    if (FAIL_CONCLUSIONS.has(conclusion)) {
      failedChecks.push({
        name,
        conclusion,
        detailsUrl: check.detailsUrl ?? check.targetUrl,
      });
      allPassed = false;
    } else if (PENDING_STATES.has(status) || PENDING_STATES.has(conclusion) || (!conclusion && status !== 'COMPLETED')) {
      hasPending = true;
      allPassed = false;
    } else if (!PASS_CONCLUSIONS.has(conclusion)) {
      allPassed = false;
    }
  }

  if (failedChecks.length > 0) {
    return { ciStatus: 'fail', failedChecks };
  }
  if (hasPending) {
    return { ciStatus: 'pending', failedChecks: [] };
  }
  if (allPassed) {
    return { ciStatus: 'pass', failedChecks: [] };
  }
  return { ciStatus: 'unknown', failedChecks: [] };
}

function normalizeHandle(handle: string): string {
  return handle.replace(/^@/, '').trim().toLowerCase();
}

function extractAuthorLogin(author: RawCommentEntry['author']): string {
  if (!author) return '';
  if (typeof author === 'string') return author.trim();
  return typeof author.login === 'string' ? author.login.trim() : '';
}

/**
 * Fetch PR CI status and review comments for `headBranch`.
 * Strictly filters all comments and review bodies against `trustedReviewers`
 * (case-insensitive) and discards every untrusted comment (incrementing
 * `ignoredUntrustedCount`) to prevent Prompt Injection.
 */
export async function syncPrSignals(
  params: SyncPrSignalsParams,
): Promise<PrSignalsResult> {
  const { projectCwd, headBranch, trustedReviewers, ghExec, runner } = params;
  validateRefName(headBranch);

  const trustedSet = new Set(
    trustedReviewers
      .map((handle) => normalizeHandle(handle))
      .filter((handle) => handle.length > 0),
  );

  const out = await execGhOrThrow(
    projectCwd,
    [
      'pr',
      'list',
      '--head',
      headBranch,
      '--state',
      'open',
      '--limit',
      '1',
      '--json',
      'number,url,statusCheckRollup,comments,reviews',
    ],
    { ghExec, runner },
  );

  let parsed: unknown;
  try {
    parsed = JSON.parse(out.trim() || '[]');
  } catch {
    throw new Error(`Failed to parse gh pr signals JSON output: ${out.slice(0, 200)}`);
  }

  const pr: RawPrSignalPayload | null = Array.isArray(parsed)
    ? ((parsed[0] as RawPrSignalPayload | undefined) ?? null)
    : parsed && typeof parsed === 'object'
      ? (parsed as RawPrSignalPayload)
      : null;

  if (!pr) {
    return {
      prNumber: null,
      prUrl: null,
      ciStatus: 'unknown',
      trustedComments: [],
      ignoredUntrustedCount: 0,
      failedChecks: [],
    };
  }

  const { ciStatus, failedChecks } = evaluateCiStatus(pr.statusCheckRollup);

  const allEntries: RawCommentEntry[] = [
    ...(Array.isArray(pr.comments) ? pr.comments : []),
    ...(Array.isArray(pr.reviews) ? pr.reviews : []),
  ];

  const trustedComments: TrustedPrComment[] = [];
  let ignoredUntrustedCount = 0;

  for (const entry of allEntries) {
    const body = typeof entry.body === 'string' ? entry.body.trim() : '';
    if (!body) continue;

    const rawAuthor = extractAuthorLogin(entry.author);
    const normalizedAuthor = normalizeHandle(rawAuthor);

    if (normalizedAuthor && trustedSet.has(normalizedAuthor)) {
      trustedComments.push({
        author: rawAuthor,
        body,
        createdAt: entry.createdAt ?? entry.submittedAt ?? '',
        url: entry.url,
      });
    } else {
      ignoredUntrustedCount++;
    }
  }

  return {
    prNumber: typeof pr.number === 'number' ? pr.number : null,
    prUrl: typeof pr.url === 'string' ? pr.url : null,
    ciStatus,
    trustedComments,
    ignoredUntrustedCount,
    failedChecks,
  };
}
