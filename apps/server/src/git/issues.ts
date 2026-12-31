// The open issues of a repository, over GitHub's REST API: unlike `gh issue
// list` it says whether the author belongs to the repository.

import { execGhOrThrow, type CommandRunner, type GhExecFn } from './exec.js';
import { extractAcceptanceFromBody } from './pr.js';

export interface OpenIssue {
  number: number;
  title: string;
  body: string;
  labels: string[];
  acceptance: string[];
  author: string | null;
  /** Owner, member of the organisation, or collaborator. Somebody whose pull request was once merged is none of these. */
  member: boolean;
  url: string | null;
  open: boolean;
}

const PAGE = 100;
const MAX_PAGES = 20;
const MEMBERS = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);

interface Raw {
  number?: number; title?: string; body?: string | null; state?: string; html_url?: string; author_association?: string;
  user?: { login?: string } | null; labels?: Array<string | { name?: string }>; pull_request?: unknown;
}

function issue(raw: Raw): OpenIssue {
  const body = raw.body?.trim() ?? '';
  return {
    number: raw.number!, title: raw.title?.trim() || `Issue #${raw.number}`, body, acceptance: extractAcceptanceFromBody(body),
    labels: (raw.labels ?? []).map((x) => (typeof x === 'string' ? x : x.name ?? '').trim()).filter(Boolean),
    author: raw.user?.login ?? null, member: MEMBERS.has(raw.author_association ?? ''), url: raw.html_url ?? null, open: raw.state !== 'closed',
  };
}

type Options = { ghExec?: GhExecFn; runner?: CommandRunner };

async function read(cwd: string, path: string, opts: Options): Promise<unknown> {
  const out = await execGhOrThrow(cwd, ['api', '-X', 'GET', `repos/{owner}/{repo}/${path}`], opts);
  try { return JSON.parse(out.trim()); } catch { throw new Error(`看不懂 gh 的输出：${out.slice(0, 200)}`); }
}

/** Oldest first, so that numbers in the pool follow those on GitHub. Pull requests are left out. */
export async function listOpenIssues(cwd: string, opts: Options = {}): Promise<OpenIssue[]> {
  const found = new Map<number, OpenIssue>();
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const rows = await read(cwd, `issues?state=open&sort=created&direction=asc&per_page=${PAGE}&page=${page}`, opts);
    if (!Array.isArray(rows)) throw new Error('看不懂 GitHub 的 Issue 列表');
    for (const raw of rows as Raw[]) if (Number.isInteger(raw?.number) && !raw.pull_request) found.set(raw.number!, issue(raw));
    if (rows.length < PAGE) break;
  }
  return [...found.values()];
}

export async function readIssue(cwd: string, number: number, opts: Options = {}): Promise<OpenIssue> {
  return issue(await read(cwd, `issues/${number}`, opts) as Raw);
}
