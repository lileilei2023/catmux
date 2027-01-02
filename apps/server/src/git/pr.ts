import type { GateReport, TrainCiStatus } from '@relay/shared';
import {
  execGh,
  execGhOrThrow,
  execGit,
  execGitOrThrow,
  validateRefName,
  type CommandRunner,
  type GhExecFn,
} from './exec.js';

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
  author: string | null;
  url: string | null;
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

interface GitHubOpts { ghExec?: GhExecFn; runner?: CommandRunner }

export interface GitHubAccess {
  /** github: usable. local: no such remote. unavailable: it is on GitHub but gh cannot be used now. */
  state: 'github' | 'local' | 'unavailable';
  reason?: string;
  /** The network, not the login: worth trying again by itself. */
  offline?: boolean;
}

/** Trouble on the way to GitHub or the executor, as opposed to an answer from it. */
export const networkTrouble = (text: string): boolean =>
  /kex_exchange|connection (?:was )?(?:closed|reset|refused|timed out)|connection to \S+ closed|(?:operation|request|handshake|command) timed out|timeout|\bEOF\b|could not resolve|error connecting|no such host|network is (?:unreachable|down)|can't assign requested address|HTTP 50[0234]|连不上执行机|连不上 GitHub/i.test(text);

/** Whether this repository can be synced. A remote on some other host counts as local. */
export async function githubAccess(cwd: string, opts: GitHubOpts = {}): Promise<GitHubAccess> {
  const origin = (await execGit(cwd, ['config', '--get', 'remote.origin.url'], { runner: opts.runner })).stdout.trim();
  if (!origin) return { state: 'local' };
  if (opts.ghExec) return { state: 'github' };
  const host = /^(?:\/|\.|file:)/.test(origin) ? null : /^(?:[a-z+]+:\/\/)?(?:[^@/]+@)?([\w.-]+)[:/]/i.exec(origin)?.[1];
  if (!host) return { state: 'local' };
  // An SSH alias such as "github-work" has no dot; gh resolves it by itself.
  const auth = await execGh(cwd, host.includes('.') ? ['auth', 'status', '--hostname', host] : ['auth', 'status'], opts);
  if (!host.includes('.') && !/github/i.test(host)) return { state: 'local' };
  if (auth.exitCode === 0) return { state: 'github' };
  if (!/github/i.test(host)) return { state: 'local' };
  if (auth.exitCode === 127) return { state: 'unavailable', reason: '项目所在的机器上没有 gh' };
  // gh calls a token invalid also when it only failed to ask; a refusal by GitHub names the 401.
  const said = `${auth.stdout}\n${auth.stderr}`;
  if (/HTTP 401|bad credentials|not logged in/i.test(said)) return { state: 'unavailable', reason: '项目所在的机器上 gh 没有登录，或登录已失效' };
  return { state: 'unavailable', offline: true, reason: '项目所在的机器暂时连不上 GitHub' };
}

/** Fast-forward push only; a remote branch with other commits is left alone and reported. */
export async function pushBranch(cwd: string, branch: string, sha: string, opts: GitHubOpts = {}): Promise<void> {
  validateRefName(branch);
  await execGitOrThrow(cwd, ['push', 'origin', `${sha}:refs/heads/${branch}`], { runner: opts.runner, timeoutMs: 150_000 });
}

/** Delete a merged branch at the remote, unless someone added commits to it. */
export async function deleteRemoteBranch(cwd: string, branch: string, sha: string, opts: GitHubOpts = {}): Promise<boolean> {
  const at = (await execGit(cwd, ['ls-remote', 'origin', `refs/heads/${validateRefName(branch)}`], { runner: opts.runner })).stdout.split('\t')[0].trim();
  if (at !== sha) return false;
  return (await execGit(cwd, ['push', 'origin', '--delete', branch], { runner: opts.runner, timeoutMs: 150_000 })).exitCode === 0;
}

export interface RemotePullRequest {
  number: number;
  url: string;
  state: 'open' | 'merged' | 'closed';
  draft: boolean;
  mergeSha: string | null;
  headSha: string | null;
  ci: TrainCiStatus;
  failedChecks: string[];
}

const PR_FIELDS = 'number,url,state,isDraft,mergeCommit,headRefOid,statusCheckRollup';

function remotePr(raw: Record<string, unknown>): RemotePullRequest {
  const state = String(raw.state ?? 'OPEN').toLowerCase();
  const ci = evaluateCiStatus(raw.statusCheckRollup as RawCheckEntry[] | undefined);
  return {
    ci: ci.ciStatus, failedChecks: ci.failedChecks.map((x) => x.name),
    number: Number(raw.number), url: String(raw.url ?? ''),
    state: state === 'merged' || state === 'closed' ? state : 'open',
    draft: raw.isDraft === true,
    mergeSha: (raw.mergeCommit as { oid?: string } | null)?.oid ?? null,
    headSha: typeof raw.headRefOid === 'string' ? raw.headRefOid : null,
  };
}

async function ghJson(cwd: string, args: string[], opts: GitHubOpts): Promise<unknown> {
  const out = await execGhOrThrow(cwd, args, opts);
  try { return JSON.parse(out.trim() || 'null'); } catch { throw new Error(`看不懂 gh 的输出：${out.slice(0, 200)}`); }
}

export async function viewPullRequest(cwd: string, number: number, opts: GitHubOpts = {}): Promise<RemotePullRequest> {
  return remotePr(await ghJson(cwd, ['pr', 'view', String(number), '--json', PR_FIELDS], opts) as Record<string, unknown>);
}

export async function listOpenPullRequests(cwd: string, opts: GitHubOpts = {}): Promise<Array<{ number: number; url: string; title: string; head: string; base: string }>> {
  const list = await ghJson(cwd, ['pr', 'list', '--state', 'open', '--limit', '50', '--json', 'number,url,title,headRefName,baseRefName'], opts);
  return (Array.isArray(list) ? list as Array<Record<string, unknown>> : []).map((x) => ({
    number: Number(x.number), url: String(x.url ?? ''), title: String(x.title ?? ''), head: String(x.headRefName ?? ''), base: String(x.baseRefName ?? ''),
  }));
}

export interface PullRequestDraft {
  head: string;
  base: string;
  title: string;
  body: string;
  draft?: boolean;
  labels?: string[];
  /** Known from an earlier sync. */
  number?: number | null;
}

/**
 * Open the pull request, or bring the existing one up to date. Finding it by
 * branch first is what makes a repeat after a crash harmless.
 */
export async function upsertPullRequest(cwd: string, pr: PullRequestDraft, opts: GitHubOpts = {}): Promise<RemotePullRequest & { warning: string | null }> {
  validateRefName(pr.head); validateRefName(pr.base);
  let found: RemotePullRequest | null = pr.number ? await viewPullRequest(cwd, pr.number, opts) : null;
  if (!found) {
    const list = await ghJson(cwd, ['pr', 'list', '--head', pr.head, '--state', 'all', '--json', PR_FIELDS], opts);
    const rows = (Array.isArray(list) ? list as Array<Record<string, unknown>> : []).map(remotePr);
    found = rows.find((x) => x.state === 'open') ?? rows.find((x) => x.state === 'merged') ?? null;
  }
  if (found?.state === 'open') {
    await execGhOrThrow(cwd, ['api', '-X', 'PATCH', `repos/{owner}/{repo}/pulls/${found.number}`, '--silent',
      '-f', `title=${pr.title}`, '-f', `body=${pr.body}`, '-f', `base=${pr.base}`], opts);
  } else if (!found) {
    const args = ['pr', 'create', '--base', pr.base, '--head', pr.head, '--title', pr.title, '--body', pr.body];
    let made = await execGh(cwd, pr.draft ? [...args, '--draft'] : args, opts);
    // Private repositories on a free plan have no drafts.
    if (made.exitCode !== 0 && pr.draft && /draft/i.test(made.stderr)) made = await execGh(cwd, args, opts);
    if (made.exitCode !== 0) throw new Error((made.stderr || made.stdout).trim().slice(-400) || 'gh pr create 失败');
    const url = /https?:\/\/\S+\/(\d+)/.exec(made.stdout.split('\n').reverse().join('\n'));
    if (!url) throw new Error(`看不懂 gh 的输出：${made.stdout.slice(0, 200)}`);
    found = { number: Number(url[1]), url: url[0], state: 'open', draft: Boolean(pr.draft), mergeSha: null, headSha: null, ci: 'unknown', failedChecks: [] };
  }
  let warning: string | null = null;
  if (found.state === 'open' && pr.labels?.length) {
    const res = await execGh(cwd, ['pr', 'edit', String(found.number), '--add-label', pr.labels.join(',')], opts);
    if (res.exitCode !== 0) warning = `标签 ${pr.labels.join('、')} 没加上：${(res.stderr || res.stdout).trim().slice(0, 200)}`;
  }
  return { ...found, warning };
}

/** Merge exactly the checked commit, within the branch's rules. Throws with GitHub's reason. */
export async function mergePullRequest(cwd: string, pr: RemotePullRequest, sha: string, opts: GitHubOpts & { retryMs?: number } = {}): Promise<void> {
  if (pr.draft) await execGhOrThrow(cwd, ['pr', 'ready', String(pr.number)], opts);
  for (let attempt = 1; ; attempt += 1) {
    const res = await execGh(cwd, ['pr', 'merge', String(pr.number), '--merge', '--match-head-commit', sha], opts);
    if (res.exitCode === 0) return;
    const text = (res.stderr || res.stdout).trim();
    // Right after a push GitHub has not worked out yet whether it can merge.
    if (attempt < 4 && /not mergeable|was modified|try again|unknown/i.test(text) && !/policy|prohibit|required|review|conflict/i.test(text)) {
      await new Promise((r) => setTimeout(r, opts.retryMs ?? 4_000));
      continue;
    }
    throw new Error(text.slice(-500) || 'gh pr merge 失败');
  }
}

/** Close it without merging. The branch stays. */
export async function closePullRequest(cwd: string, number: number, opts: GitHubOpts = {}): Promise<void> {
  await execGhOrThrow(cwd, ['pr', 'close', String(number)], opts);
}

export async function listLabelled(cwd: string, labels: string[], opts: GitHubOpts = {}): Promise<Array<{ number: number; title: string; url: string }>> {
  const seen = new Map<number, { number: number; title: string; url: string }>();
  // One query per label: gh joins several --label with AND.
  for (const label of labels) {
    const rows = await ghJson(cwd, ['pr', 'list', '--state', 'open', '--label', label, '--limit', '100', '--json', 'number,title,url'], opts);
    for (const x of Array.isArray(rows) ? rows as Array<{ number: number; title: string; url: string }> : []) seen.set(x.number, { number: x.number, title: x.title, url: x.url });
  }
  return [...seen.values()];
}

// ---- Text that may end up in a public repository ----

const LOCAL_PATH = /(?:file:\/\/)?(?<![\w.])(?:~|\/(?:Users|Volumes|home|root|private|tmp|var|opt|mnt|srv|etc))\/[^\s"'`<>()|，。；：！？、（）「」《》【】“”]*/g;

/** Drops paths of this machine. `roots` (project, worktree) become repository paths. */
export function publicText(text: string, roots: Array<string | null | undefined> = []): string {
  const own = roots.filter((x): x is string => Boolean(x)).sort((a, b) => b.length - a.length);
  return text.split(/(https?:\/\/[!-(*-~]+)/).map((part, i) => {
    if (i % 2) return part;
    for (const root of own) part = part.split(`${root}/`).join('').split(root).join('.');
    return part.replace(/(^|[^\w-])(-[A-Za-z])(?=\/(?:Users|Volumes|home|tmp))/g, '$1$2 ')
      .replace(LOCAL_PATH, '（本机路径）').replace(/\b[A-Za-z]:\\[^\s"']+/g, '（本机路径）');
  }).join('');
}

export interface BodyItem { title: string; accept: string[]; verify: string | null; link?: string }

/** Requirements, what changed, how it was verified, and the issues it closes. Nothing from the chat. */
export function pullRequestBody(input: {
  items: BodyItem[];
  changes: string[];
  report: GateReport | null;
  issues: number[];
  roots?: Array<string | null | undefined>;
}): string {
  const checks = (input.report?.checks ?? []).map((c) => `- ${c.label}：${{ pass: '通过', fail: '没通过', skipped: '没有配置，未检查' }[c.status]}`);
  return publicText([
    '## 需求',
    ...input.items.flatMap((x) => [`- ${x.title}${x.link ? `（${x.link}）` : ''}`, ...x.accept.map((a) => `  - ${a}`)]),
    '', '## 改动', ...input.changes.slice(0, 40).map((x) => `- ${x}`),
    '', '## 验证', ...input.items.filter((x) => x.verify).map((x) => `- ${x.title}：${x.verify}`), ...checks,
    ...(input.issues.length ? ['', ...[...new Set(input.issues)].sort((a, b) => a - b).map((n) => `Closes #${n}`)] : []),
  ].join('\n'), input.roots).slice(0, 60_000);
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

export function extractAcceptanceFromBody(body: string): string[] {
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
    'number,title,body,labels,author,url',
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
      author?: { login?: unknown } | null;
      url?: unknown;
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
      author: typeof rec.author?.login === 'string' ? rec.author.login : null,
      url: typeof rec.url === 'string' ? rec.url : null,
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
