import fs from 'node:fs';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import {
  CACHE_TTL_1H_SEC,
  CACHE_TTL_5M_SEC,
  computeCacheWarmth,
  deriveSessionTitle,
  normalizePermissionModeForAgent,
  originProblem,
  mediaKind,
  type AgentCli,
  type ArtifactKind,
  type ArtifactsListResponse,
  type CreateArtifactRequest,
  type CreateSessionRequest,
  type CreateSessionResponse,
  type DiffFile,
  type EffortLevel,
  type EventsQueryResponse,
  type FlowMode,
  type GitState,
  type ForkSessionRequest,
  type PermissionMode,
  type ReadFileResponse,
  type RenameSessionGroupRequest,
  type RevertFileRequest,
  type RevertFileResponse,
  type RollbackSessionRequest,
  type RollbackSessionResponse,
  type RunnerAdapter,
  type RunnerMode,
  type SendMessageRequest,
  type Session,
  type SessionDiffResponse,
  type SessionEvent,
  type SessionsListResponse,
  type SessionStatus,
  type TerminalInputRequest,
  type TerminalResizeRequest,
  type UpdateArtifactRequest,
  type UpdateSessionRequest,
} from '@relay/shared';
import {
  DEFAULT_MAX_FILE_BYTES,
  execGit,
  getGitDiff,
  isProtectedName,
  isSafeRelativePath,
  readBytesSafe,
  resolveFileSafe,
} from '../git/index.js';
import { RunnerComplianceError } from '../runners/registry.js';
import {
  execRemoteCommand,
  shellQuote,
  shellQuoteRemotePath,
} from '../runners/remote/index.js';
import { shellExec } from '../runners/tmux.js';
import { aboutLane } from '../scheduler/lane-name.js';
import { cutPoint, userPrompts, type CutResult } from '../runners/transcript-cut.js';
import type { RouteContext } from './context.js';
import { executor, fileGuards, locateFile } from './artifact-files.js';
import { remoteSize, streamMedia } from './media-stream.js';
import { imageFile } from './transcript-images.js';

export function parseUnifiedDiff(rawDiff: string): DiffFile[] {
  if (!rawDiff || rawDiff.trim().length === 0) return [];
  const chunks = rawDiff.split(/^diff --git /m).filter((c) => c.trim().length > 0);
  const files: DiffFile[] = [];

  for (const chunk of chunks) {
    const patch = `diff --git ${chunk}`;
    const lines = patch.split('\n');
    const header = lines[0] ?? '';
    const match = /^diff --git a\/(.+?) b\/(.+)$/.exec(header);
    let filePath = match ? match[2] : '';
    let status: DiffFile['status'] = 'modified';
    let additions = 0;
    let deletions = 0;

    for (const line of lines.slice(1)) {
      if (line.startsWith('new file mode')) {
        status = 'added';
      } else if (line.startsWith('deleted file mode')) {
        status = 'deleted';
      } else if (line.startsWith('rename to ')) {
        status = 'renamed';
        filePath = line.slice('rename to '.length).trim();
      } else if (line.startsWith('+++ b/')) {
        if (!filePath) filePath = line.slice('+++ b/'.length).trim();
      } else if (line.startsWith('+') && !line.startsWith('+++')) {
        additions += 1;
      } else if (line.startsWith('-') && !line.startsWith('---')) {
        deletions += 1;
      }
    }

    if (filePath) {
      files.push({ path: filePath, status, additions, deletions, patch });
    }
  }
  return files;
}

const VALID_AGENT_CLIS = new Set<AgentCli>(['claude', 'codex', 'agy', 'custom']);
const VALID_EFFORT_LEVELS = new Set<EffortLevel>([
  'default',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
]);
const VALID_PERMISSION_MODES = new Set<PermissionMode>([
  'ask',
  'accept_edits',
  'auto',
  'full_access',
]);
const VALID_ARTIFACT_KINDS = new Set<ArtifactKind>([
  'plan',
  'file_edit',
  'file_create',
  'diff',
  'gate_report',
  'doc',
  'pr',
]);
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/;

function isStrictlyInsideRoot(realRoot: string, targetPath: string): boolean {
  if (targetPath === realRoot) return false;
  const prefix = realRoot.endsWith(path.sep) ? realRoot : `${realRoot}${path.sep}`;
  return targetPath.startsWith(prefix);
}

class WorkspacePathError extends Error {
  public readonly statusCode: 400 | 403;

  constructor(message: string, statusCode: 400 | 403 = 403) {
    super(message);
    this.name = 'WorkspacePathError';
    this.statusCode = statusCode;
  }
}

function normalizeWorkspacePath(
  cwd: string,
  rawPath: string,
): { relPath: string; fullPath: string } {
  if (typeof rawPath !== 'string' || rawPath.trim().length === 0) {
    throw new WorkspacePathError('path is required', 400);
  }
  if (rawPath.length > 4096 || CONTROL_CHARS_RE.test(rawPath)) {
    throw new WorkspacePathError('Invalid control characters in path', 403);
  }

  const trimmed = rawPath.trim();
  if (/^[A-Za-z]:/.test(trimmed)) {
    throw new WorkspacePathError(
      `Path traversal rejected: absolute path "${trimmed}" is not allowed`,
      403,
    );
  }

  if (!fs.existsSync(cwd)) {
    throw new WorkspacePathError('Session working directory does not exist', 400);
  }

  const realRoot = fs.realpathSync(cwd);
  const resolvedCwd = path.resolve(cwd);

  let candidateRel: string;
  if (trimmed.startsWith('/') || trimmed.startsWith('\\') || path.isAbsolute(trimmed)) {
    // Reject explicit traversal segments in absolute paths before normalization
    const rawParts = trimmed.replace(/\\/g, '/').split('/');
    if (rawParts.some((seg) => seg === '..')) {
      throw new WorkspacePathError(
        `Path traversal rejected: illegal segment in "${trimmed}"`,
        403,
      );
    }
    const resolvedAbs = path.resolve(trimmed);
    if (isStrictlyInsideRoot(realRoot, resolvedAbs)) {
      candidateRel = path.relative(realRoot, resolvedAbs);
    } else if (isStrictlyInsideRoot(resolvedCwd, resolvedAbs)) {
      candidateRel = path.relative(resolvedCwd, resolvedAbs);
    } else {
      throw new WorkspacePathError(
        `Path traversal rejected: absolute path "${trimmed}" escapes workspace root`,
        403,
      );
    }
  } else {
    candidateRel = trimmed;
  }

  const relPath = candidateRel.replace(/\\/g, '/');
  const segments = relPath.split('/');
  for (const seg of segments) {
    if (seg === '' || seg === '.' || seg === '..') {
      throw new WorkspacePathError(
        `Path traversal rejected: illegal segment in "${trimmed}"`,
        403,
      );
    }
    if (seg.toLowerCase() === '.git') {
      throw new WorkspacePathError(`Access denied to .git path: "${trimmed}"`, 403);
    }
  }

  const fullPath = path.resolve(realRoot, relPath);
  if (!isStrictlyInsideRoot(realRoot, fullPath)) {
    throw new WorkspacePathError(
      `Path traversal rejected: "${trimmed}" escapes workspace root`,
      403,
    );
  }

  // Inspect existing ancestors/target to prevent symlink escapes outside realRoot
  let walk = realRoot;
  for (const seg of segments) {
    walk = path.join(walk, seg);
    let lstat: fs.Stats;
    try {
      lstat = fs.lstatSync(walk);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        break;
      }
      throw err;
    }
    if (lstat.isSymbolicLink()) {
      let resolvedStep: string;
      try {
        resolvedStep = fs.realpathSync(walk);
      } catch {
        throw new WorkspacePathError(
          `Symlink escape rejected: dangling symlink at "${trimmed}"`,
          403,
        );
      }
      if (!isStrictlyInsideRoot(realRoot, resolvedStep)) {
        throw new WorkspacePathError(
          `Symlink escape rejected: "${trimmed}" escapes workspace root`,
          403,
        );
      }
    }
  }

  return { relPath, fullPath };
}

function normalizeRemoteWorkspacePath(
  remoteCwd: string,
  rawPath: string,
  opts?: { checkProtected?: boolean },
): string {
  if (typeof rawPath !== 'string' || rawPath.trim().length === 0) {
    throw new WorkspacePathError('path is required', 400);
  }
  if (rawPath.length > 4096 || CONTROL_CHARS_RE.test(rawPath)) {
    throw new WorkspacePathError('Invalid control characters in path', 403);
  }
  let normalized = rawPath.trim().replace(/\\/g, '/');
  if (/^[A-Za-z]:/.test(normalized)) {
    throw new WorkspacePathError(
      `Path traversal rejected: absolute path "${rawPath}" is not allowed`,
      403,
    );
  }
  if (normalized.startsWith('/')) {
    const rawParts = normalized.split('/');
    if (rawParts.some((seg) => seg === '..')) {
      throw new WorkspacePathError(
        `Path traversal rejected: illegal segment in "${rawPath}"`,
        403,
      );
    }
    const cleanRoot = remoteCwd.trim().replace(/\\/g, '/').replace(/\/+$/, '');
    if (cleanRoot && cleanRoot !== '~' && normalized.startsWith(`${cleanRoot}/`)) {
      normalized = normalized.slice(cleanRoot.length + 1);
    } else {
      throw new WorkspacePathError(
        `Path traversal rejected: absolute path "${rawPath}" escapes remote workspace root`,
        403,
      );
    }
  }
  const segments = normalized.split('/');
  for (const seg of segments) {
    if (seg === '' || seg === '.' || seg === '..') {
      throw new WorkspacePathError(
        `Path traversal rejected: illegal segment in "${rawPath}"`,
        403,
      );
    }
    if (seg.toLowerCase() === '.git') {
      throw new WorkspacePathError(`Access denied to .git path: "${rawPath}"`, 403);
    }
    if (opts?.checkProtected && isProtectedName(seg)) {
      throw new WorkspacePathError(
        `Access denied to protected file or directory: "${rawPath}"`,
        403,
      );
    }
  }
  return normalized;
}

const PICTURE_RE = /\.(png|jpe?g|gif|webp|avif|bmp|ico)$/i;
/** Text that the preview shows rendered. */
const RENDERED_RE = /\.(html?|md|markdown|svg)$/i;
const ARTIFACT_ASSET_RE = /\.(css|m?js|png|jpe?g|gif|webp|avif|bmp|ico|svg|woff2?|ttf|otf|wasm)$/i;
const MAX_RAW_BYTES = 10 * 1024 * 1024;

const RAW_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.map': 'application/json; charset=utf-8', '.webmanifest': 'application/manifest+json',
  '.txt': 'text/plain; charset=utf-8', '.md': 'text/plain; charset=utf-8', '.csv': 'text/plain; charset=utf-8',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
  '.avif': 'image/avif', '.bmp': 'image/bmp', '.ico': 'image/x-icon', '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2', '.woff': 'font/woff', '.ttf': 'font/ttf', '.otf': 'font/otf',
  '.pdf': 'application/pdf', '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.m4a': 'audio/mp4', '.aac': 'audio/aac',
  '.ogg': 'audio/ogg', '.oga': 'audio/ogg', '.flac': 'audio/flac', '.wasm': 'application/wasm',
};

/**
 * A file of the workspace is not trusted. "sandbox" without allow-same-origin gives it an origin
 * of its own, in a new tab as well, so it can neither read nor change anything in Relay. From
 * this server it may load files below its own root only; the web stays open for CDNs.
 */
const previewPolicy = (root: string) => [
  'sandbox allow-scripts allow-popups',
  `default-src ${root} https: data: blob: 'unsafe-inline' 'unsafe-eval'`,
  "connect-src https: wss: data: blob:",
  "form-action 'none'",
].join('; ');

function fileError(err: unknown): { status: number; message: string } {
  const message = err instanceof Error ? err.message : 'Unable to read file';
  if (err instanceof WorkspacePathError) return { status: err.statusCode, message };
  if (message.startsWith('File not found:') || message.startsWith('Remote host not found:')) return { status: 404, message };
  return { status: message.startsWith('Not a regular file:') ? 400 : 403, message };
}

const branchLabel = (state: GitState) => state.branch ?? (state.detached ? 'HEAD' : undefined);

async function computeSessionDiff(
  source: Session,
  ctx: RouteContext,
): Promise<SessionDiffResponse> {
  const session = ctx.withWorkRoot(source);
  if (session.remote_host_id) {
    const remoteHost = ctx.db.getRemoteHost(session.remote_host_id);
    if (!remoteHost) {
      return {
        sessionId: session.id,
        files: [],
        totalAdditions: 0,
        totalDeletions: 0,
      };
    }

    const quotedCwd = shellQuoteRemotePath(session.cwd);
    const branch = branchLabel(await ctx.git.read(source));

    let diffRes = await execRemoteCommand(
      remoteHost,
      `cd ${quotedCwd} && git diff --no-color HEAD`,
      ctx.remoteSshOpts,
    );
    let baseRef: string | undefined = diffRes.exitCode === 0 ? 'HEAD' : undefined;
    if (diffRes.exitCode !== 0) {
      diffRes = await execRemoteCommand(
        remoteHost,
        `cd ${quotedCwd} && git diff --no-color`,
        ctx.remoteSshOpts,
      );
    }

    // git diff leaves out new files until they are added.
    const added = diffRes.exitCode === 0 ? await execRemoteCommand(
      remoteHost,
      `cd ${quotedCwd} && git ls-files --others --exclude-standard | head -n 60 | while IFS= read -r f; do ` +
        `[ -f "$f" ] && [ ! -L "$f" ] && [ "$(wc -c < "$f")" -lt 200000 ] && ` +
        `git diff --no-color --no-index -- /dev/null "$f"; done; true`,
      ctx.remoteSshOpts,
    ) : null;
    const files = diffRes.exitCode === 0
      ? parseUnifiedDiff(diffRes.stdout + (added?.exitCode === 0 ? '\n' + added.stdout : '')) : [];
    const totalAdditions = files.reduce((sum, f) => sum + f.additions, 0);
    const totalDeletions = files.reduce((sum, f) => sum + f.deletions, 0);

    return {
      sessionId: session.id,
      branch,
      baseRef,
      files,
      totalAdditions,
      totalDeletions,
    };
  }

  if (!fs.existsSync(session.cwd)) {
    return {
      sessionId: session.id,
      files: [],
      totalAdditions: 0,
      totalDeletions: 0,
    };
  }

  const insideRes = await execGit(
    session.cwd,
    ['rev-parse', '--is-inside-work-tree'],
    { runner: ctx.gitRunner },
  );
  if (insideRes.exitCode !== 0 || insideRes.stdout.trim() !== 'true') {
    return {
      sessionId: session.id,
      files: [],
      totalAdditions: 0,
      totalDeletions: 0,
    };
  }

  const branch = branchLabel(await ctx.git.read(source));

  const task = session.task_id ? ctx.db.getTask(session.task_id) : null;
  const headCheck = await execGit(
    session.cwd,
    ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'],
    { runner: ctx.gitRunner },
  );
  const hasHead = headCheck.exitCode === 0;
  const compareRef = task?.base_sha || (hasHead ? 'HEAD' : undefined);

  const rawFiles = await getGitDiff(session.cwd, task?.base_sha ?? undefined, {
    runner: ctx.gitRunner,
  });
  // Never expose escaping symlinks outside session cwd in diff responses
  const files = rawFiles.filter(
    (f) =>
      !(
        f.status === 'added' &&
        f.additions === 0 &&
        f.patch.includes('Symlink escape rejected')
      ),
  );
  const totalAdditions = files.reduce((sum, f) => sum + f.additions, 0);
  const totalDeletions = files.reduce((sum, f) => sum + f.deletions, 0);

  return {
    sessionId: session.id,
    branch,
    baseRef: compareRef,
    files,
    totalAdditions,
    totalDeletions,
  };
}

function parseNumericId(raw: string): number | null {
  if (!/^\d+$/.test(raw)) return null;
  const parsed = Number.parseInt(raw, 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

const httpStatus = (err: unknown, fallback: number): number => (err as { statusCode?: number } | null)?.statusCode ?? fallback;
const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

function saveCut(ctx: RouteContext, sessionId: string, cut: CutResult): void {
  ctx.db.updateSession(sessionId, { claude_session_id: cut.claudeSessionId });
  // Everything in the new file is already in the chat.
  ctx.db.saveTranscriptOffset(sessionId, cut.offset);
}

/**
 * Puts uncommitted changes of a lane's worktree away in a git stash, new files
 * included. Returns its commit, or null when there was nothing to put away.
 */
async function stashChanges(ctx: RouteContext, session: Session, cwd: string): Promise<string | null> {
  const host = session.remote_host_id ? ctx.db.getRemoteHost(session.remote_host_id) : null;
  const res = await shellExec(host, ctx.remoteSshOpts)(`cd ${shellQuoteRemotePath(cwd)} || exit 1
B=$(git rev-parse -q --verify refs/stash)
git stash push -q -u -m ${shellQuote(`Saidone 回滚前的改动：${session.title.slice(0, 60)}`)} || exit 1
A=$(git rev-parse -q --verify refs/stash)
[ "$A" = "$B" ] || echo "stash:$A"`, { timeoutMs: 60_000 });
  if (res.exitCode !== 0) throw new Error(`没能把改动存进 stash，没有还原代码：${res.stderr.trim().slice(0, 300)}`);
  return /^stash:([0-9a-f]+)/m.exec(res.stdout)?.[1] ?? null;
}

function flowMode(value: unknown): FlowMode | undefined {
  return value === 'auto' || value === 'train' || value === 'direct' || value === 'plain' ? value : undefined;
}

export function registerSessionRoutes(app: FastifyInstance, ctx: RouteContext): void {
  /** The person's message still goes; the chat is told not to make do with another type. */
  const discussModels = (session: Session, exact: string | undefined) => ctx.engine.prepareModels(session, exact ? [exact] : [])
    .catch((err) => ctx.engine.note(session.id, err instanceof Error ? err.message : String(err), 'warn'));

  app.get<{ Params: { id: string; name: string } }>('/api/sessions/:id/transcript-media/:name', async (req, reply) => {
    const { id, name } = req.params;
    const media = ctx.db.getSession(id) && imageFile(ctx.db.dbPath, id, name);
    if (!media) return reply.code(404).send({ error: '图片不存在' });
    try {
      const size = (await fs.promises.stat(media.file)).size;
      return reply.type(media.type).header('Content-Length', size).header('X-Content-Type-Options', 'nosniff')
        .header('Cache-Control', 'private, no-cache').send(fs.createReadStream(media.file));
    } catch { return reply.code(404).send({ error: '图片已经移走' }); }
  });
  app.get<{ Querystring: { projectId?: string; project_id?: string; status?: SessionStatus } }>(
    '/api/sessions',
    async (req): Promise<SessionsListResponse> => {
      const items = ctx.db.listSessions({
        projectId: req.query.projectId ?? req.query.project_id,
        status: req.query.status,
      });
      return { items };
    },
  );

  app.post<{ Body: CreateSessionRequest }>('/api/sessions', async (req, reply) => {
    const body = req.body;
    if (!body || typeof body.project_id !== 'string' || body.project_id.trim().length === 0) {
      return reply.code(400).send({ error: 'project_id is required' });
    }

    const project = ctx.db.getProject(body.project_id);
    if (!project) {
      return reply.code(404).send({ error: `Project not found: ${body.project_id}` });
    }

    const runnerMode: RunnerMode = body.runner_mode ?? 'native';
    const effectiveRemoteHostId =
      body.remote_host_id !== undefined
        ? body.remote_host_id
        : (project.remote_host_id ?? null);

    let resolvedRunner;
    try {
      resolvedRunner = ctx.resolveRunnerForSession({
        runner_mode: runnerMode,
        remote_host_id: effectiveRemoteHostId,
      });
    } catch (err) {
      if (err instanceof RunnerComplianceError) {
        return reply.code(err.statusCode).send({ error: err.message, code: err.code });
      }
      throw err;
    }

    const { runner, remoteHost } = resolvedRunner;

    if (
      body.agent_cli !== undefined &&
      (typeof body.agent_cli !== 'string' || !VALID_AGENT_CLIS.has(body.agent_cli))
    ) {
      return reply
        .code(400)
        .send({ error: 'Invalid agent_cli: must be one of claude, codex, agy, custom' });
    }
    const agentCli: AgentCli = body.agent_cli ?? remoteHost?.default_agent ?? 'claude';

    if (
      body.effort !== undefined &&
      (typeof body.effort !== 'string' || !VALID_EFFORT_LEVELS.has(body.effort))
    ) {
      return reply
        .code(400)
        .send({ error: 'Invalid effort: must be one of default, low, medium, high, xhigh, max' });
    }
    let effort: EffortLevel = body.effort ?? 'default';

    if (body.model !== undefined && body.model !== null) {
      if (typeof body.model !== 'string' || CONTROL_CHARS_RE.test(body.model)) {
        return reply.code(400).send({ error: 'Invalid model parameter' });
      }
    }
    let model =
      typeof body.model === 'string' && body.model.trim().length > 0 ? body.model.trim() : null;

    if (body.fast_mode !== undefined && typeof body.fast_mode !== 'boolean') {
      return reply.code(400).send({ error: 'Invalid fast_mode: must be a boolean' });
    }
    const fastMode = body.fast_mode === true;

    if (
      body.permission_mode !== undefined &&
      (typeof body.permission_mode !== 'string' ||
        !VALID_PERMISSION_MODES.has(body.permission_mode))
    ) {
      return reply.code(400).send({
        error: 'Invalid permission_mode: must be one of ask, accept_edits, auto, full_access',
      });
    }
    const normalizedPermissionMode = normalizePermissionModeForAgent(
      agentCli,
      body.permission_mode,
    );

    if (
      body.group_name !== undefined &&
      body.group_name !== null &&
      typeof body.group_name !== 'string'
    ) {
      return reply.code(400).send({ error: 'Invalid group_name: must be a string or null' });
    }
    const groupName =
      typeof body.group_name === 'string' && body.group_name.trim().length > 0
        ? body.group_name.trim()
        : null;

    if (body.pinned !== undefined && typeof body.pinned !== 'boolean') {
      return reply.code(400).send({ error: 'Invalid pinned: must be a boolean' });
    }
    const pinned = body.pinned === true;

    let originId = body.origin_session_id ?? null;
    const side = body.side === true;
    if (side && !originId) return reply.code(400).send({ error: '没有说要开在哪条对话旁边' });
    if (body.origin_session_id !== undefined) {
      const origin = typeof body.origin_session_id === 'string' ? ctx.db.getSession(body.origin_session_id) : null;
      if (!origin || origin.project_id !== project.id) return reply.code(400).send({ error: '要放到的那条对话不存在，或不在这个项目里' });
      // Tabs of a tab would be out of sight.
      if (side && origin.side && origin.origin_session_id) originId = origin.origin_session_id;
    }

    // Red Line 4: Cold-cache Fork protection
    let forkFromClaudeSessionId: string | undefined;
    let forked: CutResult | null = null;
    let forkParent: Session | null = null;
    if (body.parent_session_id) {
      const parent = ctx.db.getSession(body.parent_session_id);
      if (!parent) {
        return reply
          .code(404)
          .send({ error: `Parent session not found: ${body.parent_session_id}` });
      }
      const warmth = computeCacheWarmth(
        parent.last_active_at,
        parent.cache_ttl_sec,
        parent.last_cache_hit_rate,
      );
      const isCold =
        !warmth.isWarm ||
        (parent.total_cache_create + parent.total_cache_read === 0 && !parent.last_active_at);
      if (isCold && !body.confirmColdFork) {
        const warning: CreateSessionResponse = {
          cacheExpiredWarning: true,
          message:
            '父会话 Prompt Cache 已冷却（超过温热窗口），继续 Fork 会触发缓存重建；建议新建干净会话，或传入 confirmColdFork: true 确认继续。',
        };
        return reply.code(200).send(warning);
      }
      if (parent.claude_session_id && parent.last_active_at !== null) {
        if (runnerMode === 'native' && agentCli === 'claude' && (parent.agent_cli ?? 'claude') === 'claude') forkParent = parent;
        else forkFromClaudeSessionId = parent.claude_session_id;
      }
    }

    const missing = await ctx.missingCli({ runner_mode: runnerMode, remote_host_id: remoteHost?.id ?? null }, agentCli);
    if (missing) return reply.code(409).send({ error: missing, code: 'CLI_MISSING' });
    const fitted = await ctx.fitModel({ runner_mode: runnerMode, remote_host_id: remoteHost?.id ?? null }, agentCli, model, effort);
    if (fitted.error) return reply.code(409).send({ error: fitted.error, code: 'MODEL_MISSING' });
    ({ model, effort } = fitted);

    // Red Line 2: 0-Token deterministic title derivation
    const title =
      typeof body.title === 'string' && body.title.trim().length > 0
        ? body.title.trim()
        : deriveSessionTitle(body.prompt ?? '');
    const cwd =
      typeof body.cwd === 'string' && body.cwd.trim().length > 0
        ? body.cwd.trim()
        : remoteHost && remoteHost.id !== project.remote_host_id
          ? remoteHost.default_cwd || project.cwd
          : project.cwd || remoteHost?.default_cwd || project.cwd;

    if (forkParent) {
      if ((forkParent.remote_host_id ?? null) !== (remoteHost?.id ?? null)) {
        return reply.code(409).send({ error: '新对话和原对话不在同一台执行机上，不能接着原来的内容' });
      }
      try {
        const cut = await ctx.cutConversation(forkParent, [], null, cwd);
        if (cut !== 'unchanged') forked = cut;
      } catch (err) {
        return reply.code(httpStatus(err, 502)).send({ error: errorText(err) });
      }
    }

    let session = ctx.db.createSession({
      project_id: project.id,
      task_id: body.task_id ?? null,
      remote_host_id: remoteHost?.id ?? null,
      runner_mode: runnerMode,
      agent_cli: agentCli,
      model,
      effort,
      fast_mode: fastMode,
      permission_mode: normalizedPermissionMode,
      group_name: groupName,
      pinned,
      claude_session_id: body.claude_session_id ?? null,
      parent_session_id: body.parent_session_id ?? null,
      origin_session_id: originId,
      side,
      title,
      cwd,
      status: 'idle',
      cache_ttl_sec: runnerMode === 'native' ? CACHE_TTL_1H_SEC : CACHE_TTL_5M_SEC,
    });

    if (forked) {
      saveCut(ctx, session.id, forked);
      session = ctx.db.getSession(session.id)!;
    }

    const flow = flowMode(body.flow);
    const blocked = flow === 'train' ? ctx.flow.blocker(session) : null;
    if (blocked) {
      ctx.db.deleteSessionCascade(session.id);
      return reply.code(409).send({ error: blocked });
    }
    const out = ctx.flow.outgoing(session, body.prompt ?? '', body.prompt?.trim() ? flow : undefined);
    if (body.prompt && body.prompt.trim().length > 0) {
      const userEvent = ctx.db.appendEvent({
        session_id: session.id,
        kind: 'user',
        payload: { text: body.prompt, ...(out.flow ? { flow: out.flow } : {}), ...(out.discuss ? { discuss: out.discuss } : {}), ...(out.research ? { research: true } : {}) },
      });
      ctx.sse.broadcast({ type: 'event', data: userEvent });
      ctx.observeMediaPaths(session, userEvent.payload);
    }

    await discussModels(session, out.discuss?.helper?.exact);
    await ctx.engine.prepareTypes(session);
    const callbacks = ctx.createRunnerCallbacks(session);
    let claudeSessionId: string;
    try {
      if (body.prompt?.trim()) await ctx.beginTurnFiles(session);
      const started = await runner.start(
        {
          sessionId: session.id,
          relayOut: await ctx.outputFiles.root(session, true),
          cwd: session.cwd,
          remoteHost,
          agentCli,
          model,
          effort,
          fastMode,
          requireSelectedModel: body.require_selected_model === true,
          permissionMode:
            body.permission_mode !== undefined ? normalizedPermissionMode : undefined,
          claudeSessionId: session.claude_session_id ?? undefined,
          forkFromClaudeSessionId,
          prompt: body.prompt === undefined ? undefined : out.text,
          cols: body.cols,
          rows: body.rows,
        },
        callbacks,
      );
      claudeSessionId = started.claudeSessionId;
      ctx.commandWatch.sent(session.id, body.prompt ?? '');
    } catch (err) {
      ctx.markSessionInactive(session.id);
      ctx.clearTerminalBuffer(session.id);
      ctx.db.deleteSessionCascade(session.id);
      if (err instanceof RunnerComplianceError) {
        return reply.code(err.statusCode).send({ error: err.message, code: err.code });
      }
      return reply.code(502).send({
        error: err instanceof Error ? err.message : 'Failed to start session runner',
      });
    }
    ctx.markSessionActive(session.id);

    const nextClaudeSessionId = claudeSessionId || session.claude_session_id || null;
    const updated =
      (nextClaudeSessionId !== session.claude_session_id
        ? ctx.db.updateSession(session.id, { claude_session_id: nextClaudeSessionId })
        : session) ?? session;
    ctx.sse.broadcast({ type: 'session', data: updated });

    const response: CreateSessionResponse = { session: updated };
    return reply.code(201).send(response);
  });

  app.post<{ Body: RenameSessionGroupRequest }>(
    '/api/sessions/groups/rename',
    async (req, reply) => {
      const body = req.body;
      if (!body || typeof body.project_id !== 'string' || body.project_id.trim().length === 0) {
        return reply.code(400).send({ error: 'project_id is required' });
      }
      if (typeof body.old_group !== 'string' || body.old_group.trim().length === 0) {
        return reply.code(400).send({ error: 'old_group is required' });
      }
      if (
        body.new_group !== undefined &&
        body.new_group !== null &&
        typeof body.new_group !== 'string'
      ) {
        return reply.code(400).send({ error: 'new_group must be a string or null' });
      }

      const updatedSessions = ctx.db.renameSessionGroup(
        body.project_id.trim(),
        body.old_group,
        body.new_group ?? null,
      );
      for (const session of updatedSessions) {
        ctx.sse.broadcast({ type: 'session', data: session });
      }
      return reply.code(200).send({ ok: true, items: updatedSessions });
    },
  );

  app.patch<{ Params: { id: string }; Body: UpdateSessionRequest }>(
    '/api/sessions/:id',
    async (req, reply) => {
      const existing = ctx.db.getSession(req.params.id);
      if (!existing) {
        return reply.code(404).send({ error: 'Session not found' });
      }

      const body = req.body ?? {};
      const patch: Partial<
        Pick<
          Session,
          | 'title'
          | 'group_name'
          | 'pinned'
          | 'archived'
          | 'permission_mode'
          | 'agent_cli'
          | 'model'
          | 'effort'
          | 'fast_mode'
        >
      > = {};

      if (body.title !== undefined) {
        if (typeof body.title !== 'string' || body.title.trim().length === 0) {
          return reply.code(400).send({ error: 'title must be a non-empty string' });
        }
        patch.title = body.title.trim();
      }

      if (body.group_name !== undefined) {
        if (body.group_name !== null && typeof body.group_name !== 'string') {
          return reply.code(400).send({ error: 'group_name must be a string or null' });
        }
        patch.group_name =
          typeof body.group_name === 'string' && body.group_name.trim().length > 0
            ? body.group_name.trim()
            : null;
      }

      if (body.pinned !== undefined) {
        if (typeof body.pinned !== 'boolean') {
          return reply.code(400).send({ error: 'pinned must be a boolean' });
        }
        patch.pinned = body.pinned;
      }

      if (body.archived !== undefined) {
        if (typeof body.archived !== 'boolean') {
          return reply.code(400).send({ error: 'archived must be a boolean' });
        }
        patch.archived = body.archived;
      }

      if (body.agent_cli !== undefined) {
        if (typeof body.agent_cli !== 'string' || !VALID_AGENT_CLIS.has(body.agent_cli)) {
          return reply
            .code(400)
            .send({ error: 'Invalid agent_cli: must be one of claude, codex, agy, custom' });
        }
        patch.agent_cli = body.agent_cli;
      }

      const effectiveAgentCli: AgentCli = patch.agent_cli ?? existing.agent_cli ?? 'claude';

      if (body.permission_mode !== undefined) {
        if (
          typeof body.permission_mode !== 'string' ||
          !VALID_PERMISSION_MODES.has(body.permission_mode)
        ) {
          return reply.code(400).send({
            error: 'Invalid permission_mode: must be one of ask, accept_edits, auto, full_access',
          });
        }
        patch.permission_mode = normalizePermissionModeForAgent(
          effectiveAgentCli,
          body.permission_mode,
        );
      } else if (body.agent_cli !== undefined) {
        patch.permission_mode = normalizePermissionModeForAgent(
          effectiveAgentCli,
          existing.permission_mode,
        );
      }

      if (body.model !== undefined) {
        if (body.model !== null) {
          if (typeof body.model !== 'string' || CONTROL_CHARS_RE.test(body.model)) {
            return reply.code(400).send({ error: 'Invalid model parameter' });
          }
          patch.model = body.model.trim().length > 0 ? body.model.trim() : null;
        } else {
          patch.model = null;
        }
      }

      if (body.effort !== undefined) {
        if (typeof body.effort !== 'string' || !VALID_EFFORT_LEVELS.has(body.effort)) {
          return reply.code(400).send({
            error: 'Invalid effort: must be one of default, low, medium, high, xhigh, max',
          });
        }
        patch.effort = body.effort;
      }

      if (body.fast_mode !== undefined) {
        if (typeof body.fast_mode !== 'boolean') {
          return reply.code(400).send({ error: 'fast_mode must be a boolean' });
        }
        patch.fast_mode = body.fast_mode;
      }

      if (patch.model !== undefined || patch.effort !== undefined) {
        const fitted = await ctx.fitModel(existing, effectiveAgentCli, patch.model !== undefined ? patch.model : existing.model ?? null, patch.effort ?? existing.effort ?? 'default');
        // Only what was asked for can be refused; an old choice is looked at again when the CLI starts.
        if (fitted.error && patch.model) return reply.code(409).send({ error: fitted.error, code: 'MODEL_MISSING' });
        if (patch.model !== undefined) patch.model = fitted.model;
        if (!fitted.error) patch.effort = fitted.effort;
      }

      if (body.origin_session_id !== undefined) {
        if (body.origin_session_id !== null && typeof body.origin_session_id !== 'string') {
          return reply.code(400).send({ error: 'origin_session_id must be a string or null' });
        }
        const problem = originProblem(ctx.db.listSessions({ projectId: existing.project_id }), existing.id, body.origin_session_id);
        if (problem) return reply.code(409).send({ error: problem });
      }

      if (body.origin_session_id !== undefined) ctx.db.setSessionOrigin(existing.id, body.origin_session_id);
      let updated = ctx.db.updateSession(existing.id, patch);
      if (!updated) {
        return reply.code(404).send({ error: 'Session not found' });
      }

      const runner = ctx.getRunnerForSession(updated);
      if (runner && ctx.isSessionActive(updated.id)) {
        const configurableRunner = runner as RunnerAdapter & {
          updateSessionConfig?: (
            sessionId: string,
            cfg: {
              permissionMode?: PermissionMode;
              model?: string | null;
              effort?: EffortLevel;
              fastMode?: boolean;
            },
          ) => void;
        };
        if (typeof configurableRunner.updateSessionConfig === 'function') {
          configurableRunner.updateSessionConfig(updated.id, {
            permissionMode: updated.permission_mode,
            model: updated.model,
            effort: updated.effort,
            fastMode: updated.fast_mode,
          });
        }
      }

      if (updated.archived && !existing.archived) {
        ctx.cancelPendingNeedsYouForSession(updated.id, 'Session archived');
        await ctx.endCliSoon(updated);
        await ctx.outputFiles.scan(updated);
        if (updated.status === 'running' || updated.status === 'needs_you') {
          updated = ctx.db.updateSession(updated.id, { status: 'idle', active_subagents: 0 }) ?? updated;
        }
      } else if (updated.runner_mode === 'native' &&
          (['agent_cli', 'model', 'effort', 'fast_mode', 'permission_mode'] as const).some((key) => updated![key] !== existing[key])) {
        await ctx.applySettings(updated);
      }

      ctx.sse.broadcast({ type: 'session', data: updated });
      return reply.code(200).send(updated);
    },
  );

  /** Requirements that would stop if this chat were deleted. */
  app.get<{ Params: { id: string } }>('/api/sessions/:id/unfinished', async (req, reply) => {
    if (!ctx.db.getSession(req.params.id)) return reply.code(404).send({ error: 'Session not found' });
    return { items: ctx.db.unfinishedOf(req.params.id).items };
  });

  app.delete<{ Params: { id: string } }>('/api/sessions/:id', async (req, reply) => {
    const session = ctx.db.getSession(req.params.id);
    if (!session) {
      return reply.code(404).send({ error: 'Session not found' });
    }

    // The records first: when they cannot be written, the chat goes on as it was.
    const children = ctx.db.listSessionChildren(session.id);
    const left = ctx.db.unfinishedOf(session.id);
    ctx.db.deleteSessionCascade(session.id);
    ctx.outputFiles.forget(session.id);
    ctx.engine.stranded(left.tasks, left.items);
    ctx.cancelPendingNeedsYouForSession(session.id, 'Session deleted');
    await ctx.endCliSoon(session);
    ctx.clearTerminalBuffer(session.id);
    ctx.sse.broadcast({ type: 'session_deleted', data: { id: session.id } });
    for (const child of children) {
      const moved = ctx.db.getSession(child.id);
      if (moved) ctx.sse.broadcast({ type: 'session', data: moved });
    }
    return reply.code(200).send({ ok: true, id: session.id });
  });

  app.post<{ Params: { id: string }; Body?: ForkSessionRequest }>(
    '/api/sessions/:id/fork',
    async (req, reply) => {
      const parent = ctx.db.getSession(req.params.id);
      if (!parent) {
        return reply.code(404).send({ error: 'Parent session not found' });
      }

      const body = req.body ?? {};

      // Red Line 4: Cold-cache Fork protection
      const warmth = computeCacheWarmth(
        parent.last_active_at,
        parent.cache_ttl_sec,
        parent.last_cache_hit_rate,
      );
      const isCold =
        !warmth.isWarm ||
        (parent.total_cache_create + parent.total_cache_read === 0 && !parent.last_active_at);
      if (isCold && !body.confirmColdFork) {
        const warning: CreateSessionResponse = {
          cacheExpiredWarning: true,
          message:
            '父会话 Prompt Cache 已冷却（超过温热窗口），继续 Fork 会触发缓存重建；建议新建干净会话，或传入 confirmColdFork: true 确认继续。',
        };
        return reply.code(200).send(warning);
      }

      if (body.from_event_id !== undefined) {
        if (
          typeof body.from_event_id !== 'number' ||
          !Number.isInteger(body.from_event_id) ||
          body.from_event_id <= 0
        ) {
          return reply.code(400).send({ error: 'Invalid from_event_id' });
        }
      }

      if (
        body.agent_cli !== undefined &&
        (typeof body.agent_cli !== 'string' || !VALID_AGENT_CLIS.has(body.agent_cli))
      ) {
        return reply
          .code(400)
          .send({ error: 'Invalid agent_cli: must be one of claude, codex, agy, custom' });
      }
      if (
        body.effort !== undefined &&
        (typeof body.effort !== 'string' || !VALID_EFFORT_LEVELS.has(body.effort))
      ) {
        return reply.code(400).send({
          error: 'Invalid effort: must be one of default, low, medium, high, xhigh, max',
        });
      }
      if (body.model !== undefined && body.model !== null) {
        if (typeof body.model !== 'string' || CONTROL_CHARS_RE.test(body.model)) {
          return reply.code(400).send({ error: 'Invalid model parameter' });
        }
      }
      if (body.fast_mode !== undefined && typeof body.fast_mode !== 'boolean') {
        return reply.code(400).send({ error: 'Invalid fast_mode: must be a boolean' });
      }
      if (
        body.permission_mode !== undefined &&
        (typeof body.permission_mode !== 'string' ||
          !VALID_PERMISSION_MODES.has(body.permission_mode))
      ) {
        return reply.code(400).send({
          error: 'Invalid permission_mode: must be one of ask, accept_edits, auto, full_access',
        });
      }
      if (
        body.group_name !== undefined &&
        body.group_name !== null &&
        typeof body.group_name !== 'string'
      ) {
        return reply.code(400).send({ error: 'Invalid group_name: must be a string or null' });
      }

      let resolvedRunner;
      try {
        resolvedRunner = ctx.resolveRunnerForSession(parent);
      } catch (err) {
        if (err instanceof RunnerComplianceError) {
          return reply.code(err.statusCode).send({ error: err.message, code: err.code });
        }
        throw err;
      }
      const { runner, remoteHost } = resolvedRunner;

      const agentCli: AgentCli =
        body.agent_cli ?? parent.agent_cli ?? remoteHost?.default_agent ?? 'claude';
      let model =
        body.model !== undefined
          ? typeof body.model === 'string' && body.model.trim().length > 0
            ? body.model.trim()
            : null
          : (parent.model ?? null);
      let effort: EffortLevel = body.effort ?? parent.effort ?? 'default';
      const fastMode =
        body.fast_mode !== undefined ? body.fast_mode : (parent.fast_mode ?? false);
      const permissionMode = normalizePermissionModeForAgent(
        agentCli,
        body.permission_mode ?? parent.permission_mode,
      );
      const missing = await ctx.missingCli(parent, agentCli);
      if (missing) return reply.code(409).send({ error: missing, code: 'CLI_MISSING' });
      const fitted = await ctx.fitModel(parent, agentCli, model, effort);
      if (fitted.error && body.model) return reply.code(409).send({ error: fitted.error, code: 'MODEL_MISSING' });
      ({ model, effort } = fitted);

      // The copy of Claude's record and the copied events end at the same point.
      const parentEvents = ctx.db.listEvents(parent.id, { limit: 10000 });
      const from = body.from_event_id === undefined ? null : parentEvents.find((e) => e.id === body.from_event_id);
      if (from === undefined) return reply.code(404).send({ error: `Event not found in session: ${body.from_event_id}` });
      const at = from ? cutPoint(parentEvents, from) : null;
      const hasContext = Boolean(parent.claude_session_id && parent.last_active_at !== null);
      const copies = hasContext && agentCli === 'claude' && (parent.agent_cli ?? 'claude') === 'claude';
      let cut: CutResult | null = null;
      if (copies) {
        try {
          const made = await ctx.cutConversation(parent, parentEvents, at);
          cut = made === 'unchanged' ? await ctx.cutConversation(parent, parentEvents, null) as CutResult : made;
        } catch (err) {
          return reply.code(httpStatus(err, 502)).send({ error: errorText(err) });
        }
      }
      const forkFrom = hasContext && !copies && agentCli === parent.agent_cli ? (parent.claude_session_id ?? undefined) : undefined;
      const title =
        typeof body.title === 'string' && body.title.trim().length > 0
          ? body.title.trim()
          : `${parent.title} (Fork)`;
      const groupName =
        body.group_name !== undefined
          ? typeof body.group_name === 'string' && body.group_name.trim().length > 0
            ? body.group_name.trim()
            : null
          : (parent.group_name ?? null);

      let child = ctx.db.createSession({
        project_id: parent.project_id,
        task_id: null,
        remote_host_id: parent.remote_host_id ?? null,
        runner_mode: parent.runner_mode,
        agent_cli: agentCli,
        model,
        effort,
        fast_mode: fastMode,
        permission_mode: permissionMode,
        group_name: groupName,
        parent_session_id: parent.id,
        title,
        cwd: parent.cwd,
        status: 'idle',
        cache_ttl_sec: parent.runner_mode === 'native' ? CACHE_TTL_1H_SEC : CACHE_TTL_5M_SEC,
      });

      const clonedCount = ctx.db.cloneSessionEvents(parent.id, child.id, at?.kind === 'user' ? at.id - 1 : from?.id);
      if (cut) {
        saveCut(ctx, child.id, cut);
        child = ctx.db.getSession(child.id)!;
      }
      const canForkParentCli = Boolean(cut?.claudeSessionId || forkFrom);
      const forkSysEvent = ctx.db.appendEvent({
        session_id: child.id,
        kind: 'system',
        payload: {
          level: 'info',
          code: 'SESSION_FORKED',
          message: body.from_event_id
            ? `从「${parent.title}」检查点 (#${body.from_event_id}) 分叉创建（已复制 ${clonedCount} 条事件${canForkParentCli ? '' : '，已启动干净 CLI 上下文'}）`
            : `从「${parent.title}」分叉创建（已复制 ${clonedCount} 条事件${canForkParentCli ? '' : '，已启动干净 CLI 上下文'}）`,
          meta: {
            parentSessionId: parent.id,
            fromEventId: body.from_event_id ?? null,
            clonedEventsCount: clonedCount,
            forkedCliContext: canForkParentCli,
          },
        },
      });
      ctx.sse.broadcast({ type: 'event', data: forkSysEvent });

      const callbacks = ctx.createRunnerCallbacks(child);
      let claudeSessionId: string;
      try {
        const started = await runner.start(
          {
            sessionId: child.id,
            relayOut: await ctx.outputFiles.root(child, true),
            cwd: child.cwd,
            remoteHost,
            agentCli,
            model,
            effort,
            fastMode,
            permissionMode,
            claudeSessionId: child.claude_session_id ?? undefined,
            forkFromClaudeSessionId: forkFrom,
          },
          callbacks,
        );
        claudeSessionId = started.claudeSessionId;
      } catch (err) {
        ctx.markSessionInactive(child.id);
        ctx.clearTerminalBuffer(child.id);
        ctx.db.deleteSessionCascade(child.id);
        if (err instanceof RunnerComplianceError) {
          return reply.code(err.statusCode).send({ error: err.message, code: err.code });
        }
        return reply.code(502).send({
          error: err instanceof Error ? err.message : 'Failed to start forked session runner',
        });
      }
      ctx.markSessionActive(child.id);

      const nextClaudeSessionId = claudeSessionId || child.claude_session_id || null;
      const updated =
        (nextClaudeSessionId !== child.claude_session_id
          ? ctx.db.updateSession(child.id, { claude_session_id: nextClaudeSessionId })
          : ctx.db.getSession(child.id)) ?? child;
      ctx.sse.broadcast({ type: 'session', data: updated });

      const response: CreateSessionResponse = {
        session: updated,
        ...(from && at === from && from.kind === 'user' ? { restoredPrompt: String(from.payload.text) } : {}),
      };
      return reply.code(201).send(response);
    },
  );

  app.post<{ Params: { id: string }; Body?: RollbackSessionRequest }>(
    '/api/sessions/:id/rollback',
    async (req, reply) => {
      const session = ctx.db.getSession(req.params.id);
      if (!session) {
        return reply.code(404).send({ error: 'Session not found' });
      }

      const body = req.body ?? {};
      if (body.to_event_id !== undefined) {
        if (
          typeof body.to_event_id !== 'number' ||
          !Number.isInteger(body.to_event_id) ||
          body.to_event_id <= 0
        ) {
          return reply.code(400).send({ error: 'Invalid to_event_id' });
        }
      } else if (body.steps !== undefined) {
        if (
          typeof body.steps !== 'number' ||
          !Number.isInteger(body.steps) ||
          body.steps < 1
        ) {
          return reply.code(400).send({ error: 'steps must be a positive integer' });
        }
      }

      const allEvents = ctx.db.listEvents(session.id, { limit: 10000 });
      let target: SessionEvent | undefined;
      if (body.to_event_id !== undefined) {
        target = allEvents.find((ev) => ev.id === body.to_event_id);
        if (!target) {
          return reply
            .code(404)
            .send({ error: `Event not found in session: ${body.to_event_id}` });
        }
      } else {
        const prompts = userPrompts(allEvents);
        target = prompts[Math.max(0, prompts.length - (body.steps ?? 1))];
      }

      const project = ctx.db.getProject(session.project_id);
      const workCwd = ctx.withWorkRoot(session).cwd;
      if (body.revert_git === true && (workCwd === session.cwd || workCwd === project?.cwd)) {
        return reply.code(409).send({
          error: '这个对话直接在主目录里工作，那里可能有你自己的改动，所以不能还原代码。请取消勾选后只回滚对话。',
          code: 'MAIN_CHECKOUT',
        });
      }

      // Everything that can fail comes before the first change.
      const at = target ? cutPoint(allEvents, target) : null;
      let cut: CutResult | 'unchanged' = 'unchanged';
      if (target) {
        try {
          cut = await ctx.cutConversation(session, allEvents, at);
        } catch (err) {
          return reply.code(httpStatus(err, 502)).send({ error: errorText(err) });
        }
      }

      ctx.cancelPendingNeedsYouForSession(session.id, 'Session rolled back');
      if (target || body.revert_git === true) {
        await ctx.endCli(session);
        await ctx.subagents.leave(session);
      }
      let stash: string | null = null;
      if (body.revert_git === true) {
        try {
          stash = await stashChanges(ctx, session, workCwd);
          ctx.git.changed(session);
        } catch (err) {
          return reply.code(409).send({ error: errorText(err) });
        }
      }

      const removedEventsCount = !target ? 0
        : at?.kind === 'user' ? ctx.db.deleteEventsFrom(session.id, at.id) : ctx.db.deleteEventsAfter(session.id, target.id);
      const restoredPrompt = target && at === target && target.kind === 'user' ? String(target.payload.text) : null;
      if (cut !== 'unchanged') saveCut(ctx, session.id, cut);

      if (removedEventsCount > 0 || body.revert_git === true) {
        ctx.db.appendEvent({
          session_id: session.id,
          kind: 'system',
          payload: {
            level: 'info',
            code: 'SESSION_ROLLBACK',
            message: `已回滚 ${removedEventsCount} 条事件${body.revert_git !== true ? ''
              : stash ? `，并还原了工作树。原来的改动存在 stash ${stash.slice(0, 10)}，在工作树里运行 git stash apply ${stash.slice(0, 10)} 可以找回`
                : '。工作树里没有未提交的改动，代码没有变'}`,
            meta: {
              removedEventsCount,
              revertedGit: body.revert_git === true,
              stash,
              toEventId: body.to_event_id ?? null,
              steps: body.to_event_id !== undefined ? null : (body.steps ?? 1),
            },
          },
        });
      }

      const updated = ctx.db.updateSession(session.id, target || body.revert_git === true
        ? { status: 'idle', active_subagents: 0 } : {}) ?? session;
      const events = ctx.db.listEvents(session.id, { limit: 10000 });
      if (removedEventsCount > 0 || body.revert_git === true) {
        ctx.sse.broadcast({ type: 'events_replaced', data: { sessionId: session.id, events } });
      }
      ctx.sse.broadcast({ type: 'session', data: updated });

      const response: RollbackSessionResponse = {
        ok: true,
        session: updated,
        removedEventsCount,
        revertedGit: body.revert_git === true,
        stash,
        restoredPrompt,
        events,
      };
      return reply.code(200).send(response);
    },
  );

  app.post<{ Params: { id: string } }>('/api/sessions/:id/terminal/connect', async (req, reply) => {
    const session = ctx.db.getSession(req.params.id);
    if (!session) return reply.code(404).send({ error: 'Session not found' });
    if (session.archived || session.runner_mode !== 'native') {
      return reply.code(409).send({ error: '仅未归档的原生会话可以连接终端' });
    }
    try {
      await ctx.ensureStarted(session);
      return { ok: true };
    } catch (err) {
      return reply.code(502).send({ error: err instanceof Error ? err.message : '终端连接失败' });
    }
  });

  app.post<{ Params: { id: string }; Body: SendMessageRequest }>(
    '/api/sessions/:id/messages',
    async (req, reply) => {
      const session = ctx.db.getSession(req.params.id);
      if (!session) {
        return reply.code(404).send({ error: 'Session not found' });
      }
      if (session.archived) return reply.code(409).send({ error: '请先取消归档再发送消息' });
      const text = req.body?.text;
      if (typeof text !== 'string' || text.trim().length === 0) {
        return reply.code(400).send({ error: 'Message text is required' });
      }

      let resolvedRunner;
      try {
        resolvedRunner = ctx.resolveRunnerForSession(session);
      } catch (err) {
        if (err instanceof RunnerComplianceError) {
          return reply.code(err.statusCode).send({ error: err.message, code: err.code });
        }
        throw err;
      }

      const { runner } = resolvedRunner;
      const flow = flowMode(req.body?.flow);
      const blocked = flow === 'train' ? ctx.flow.blocker(session) : null;
      if (blocked) return reply.code(409).send({ error: blocked });
      await ctx.ensureStarted(session, resolvedRunner);
      if (session.title === deriveSessionTitle('')) {
        const renamed = ctx.db.updateSession(session.id, { title: deriveSessionTitle(text) });
        if (renamed) ctx.sse.broadcast({ type: 'session', data: renamed });
      }

      const out = ctx.flow.outgoing(session, text, flow);
      const userEvent = ctx.db.appendEvent({
        session_id: session.id,
        kind: 'user',
        payload: { text, ...(out.flow ? { flow: out.flow } : {}), ...(out.discuss ? { discuss: out.discuss } : {}), ...(out.research ? { research: true } : {}) },
      });
      ctx.sse.broadcast({ type: 'event', data: userEvent });

      await ctx.beginTurnFiles(session);
      ctx.observeMediaPaths(session, userEvent.payload);
      await discussModels(session, out.discuss?.helper?.exact);
      await runner.sendMessage(session.id, out.text);
      ctx.commandWatch.sent(session.id, text);
      return reply.code(200).send({ ok: true, event: userEvent });
    },
  );

  app.post<{ Params: { id: string } }>('/api/sessions/:id/abort', async (req, reply) => {
    const session = ctx.db.getSession(req.params.id);
    if (!session) {
      return reply.code(404).send({ error: 'Session not found' });
    }

    ctx.cancelPendingNeedsYouForSession(session.id, 'Session aborted by user');
    const runner = ctx.getRunnerForSession(session);
    if (runner && ctx.isSessionActive(session.id)) {
      await runner.abort(session.id);
    }
    if (session.runner_mode === 'native') ctx.engine.chatStopped(session.id, '当前回合已中断，可继续或重试', undefined, true);

    const updated =
      ctx.db.updateSession(session.id, { status: 'idle', active_subagents: 0 }) ?? session;
    ctx.sse.broadcast({ type: 'session', data: updated });
    return reply.code(200).send({ ok: true, session: updated });
  });

  app.get<{ Params: { id: string }; Querystring: { afterId?: string } }>(
    '/api/sessions/:id/events',
    async (req, reply): Promise<EventsQueryResponse | undefined> => {
      const session = ctx.db.getSession(req.params.id);
      if (!session) {
        reply.code(404).send({ error: 'Session not found' });
        return;
      }
      const afterId = req.query.afterId ? Number.parseInt(req.query.afterId, 10) : 0;
      const safeAfterId = Number.isFinite(afterId) && afterId > 0 ? afterId : 0;
      return {
        sessionId: session.id,
        events: ctx.db.listEvents(session.id, { afterId: safeAfterId }),
      };
    },
  );

  app.get<{ Params: { id: string } }>(
    '/api/sessions/:id/artifacts',
    async (req, reply): Promise<ArtifactsListResponse | undefined> => {
      const session = ctx.db.getSession(req.params.id);
      if (!session) {
        reply.code(404).send({ error: 'Session not found' });
        return;
      }
      await ctx.waitForTurnFiles(session.id);
      await ctx.outputFiles.scan(session, true);
      return {
        sessionId: session.id,
        // Reports from before they carried it say what they are about, too.
        artifacts: ctx.db.listArtifacts(session.id).map((art) => (art.kind === 'gate_report' && !art.meta.about
          ? { ...art, meta: { ...art.meta, about: aboutLane(ctx.db, art.task_id) } } : art)),
      };
    },
  );

  app.post<{ Params: { id: string }; Body: CreateArtifactRequest }>(
    '/api/sessions/:id/artifacts',
    async (req, reply) => {
      const session = ctx.db.getSession(req.params.id);
      if (!session) {
        return reply.code(404).send({ error: 'Session not found' });
      }
      const body = req.body;
      if (
        !body ||
        typeof body.kind !== 'string' ||
        !VALID_ARTIFACT_KINDS.has(body.kind)
      ) {
        return reply.code(400).send({
          error:
            'Invalid kind: must be one of plan, file_edit, file_create, diff, gate_report, doc, pr',
        });
      }
      if (typeof body.path_or_ref !== 'string' || body.path_or_ref.trim().length === 0) {
        return reply.code(400).send({ error: 'path_or_ref is required' });
      }
      if (
        body.summary !== undefined &&
        body.summary !== null &&
        typeof body.summary !== 'string'
      ) {
        return reply.code(400).send({ error: 'summary must be a string or null' });
      }
      if (
        body.meta !== undefined &&
        (typeof body.meta !== 'object' || body.meta === null || Array.isArray(body.meta))
      ) {
        return reply.code(400).send({ error: 'meta must be a JSON object' });
      }

      const artifact = ctx.db.createArtifact({
        session_id: session.id,
        task_id: session.task_id ?? null,
        kind: body.kind,
        path_or_ref: body.path_or_ref.trim(),
        summary: body.summary ?? null,
        meta: body.meta ?? {},
      });
      ctx.sse.broadcast({ type: 'artifact', data: artifact });
      return reply.code(201).send(artifact);
    },
  );

  app.patch<{ Params: { id: string }; Body: UpdateArtifactRequest }>(
    '/api/artifacts/:id',
    async (req, reply) => {
      const artifactId = parseNumericId(req.params.id);
      if (artifactId === null) {
        return reply.code(400).send({ error: 'Invalid artifact id' });
      }
      const body = req.body ?? {};
      if (
        body.path_or_ref !== undefined &&
        (typeof body.path_or_ref !== 'string' || body.path_or_ref.trim().length === 0)
      ) {
        return reply.code(400).send({ error: 'path_or_ref must be a non-empty string' });
      }
      if (
        body.summary !== undefined &&
        body.summary !== null &&
        typeof body.summary !== 'string'
      ) {
        return reply.code(400).send({ error: 'summary must be a string or null' });
      }
      if (
        body.meta !== undefined &&
        (typeof body.meta !== 'object' || body.meta === null || Array.isArray(body.meta))
      ) {
        return reply.code(400).send({ error: 'meta must be a JSON object' });
      }

      const updated = ctx.db.updateArtifact(artifactId, {
        ...(body.path_or_ref !== undefined ? { path_or_ref: body.path_or_ref.trim() } : {}),
        ...(body.summary !== undefined ? { summary: body.summary } : {}),
        ...(body.meta !== undefined ? { meta: body.meta } : {}),
      });
      if (!updated) {
        return reply.code(404).send({ error: 'Artifact not found' });
      }
      ctx.sse.broadcast({ type: 'artifact', data: updated });
      return reply.code(200).send(updated);
    },
  );

  app.delete<{ Params: { id: string } }>('/api/artifacts/:id', async (req, reply) => {
    const artifactId = parseNumericId(req.params.id);
    if (artifactId === null) {
      return reply.code(400).send({ error: 'Invalid artifact id' });
    }
    const existing = ctx.db.getArtifact(artifactId);
    if (!existing) {
      return reply.code(404).send({ error: 'Artifact not found' });
    }
    ctx.db.deleteArtifact(artifactId);
    ctx.sse.broadcast({
      type: 'artifact_deleted',
      data: { id: artifactId, sessionId: existing.session_id },
    });
    return reply.code(200).send({ ok: true, id: artifactId });
  });

  app.get<{ Params: { id: string } }>(
    '/api/sessions/:id/diff',
    async (req, reply): Promise<SessionDiffResponse | undefined> => {
      const session = ctx.db.getSession(req.params.id);
      if (!session) {
        reply.code(404).send({ error: 'Session not found' });
        return;
      }
      return computeSessionDiff(session, ctx);
    },
  );

  app.post<{ Params: { id: string }; Body: RevertFileRequest }>(
    '/api/sessions/:id/git/revert-file',
    async (req, reply) => {
      const source = ctx.db.getSession(req.params.id);
      const session = source && ctx.withWorkRoot(source);
      if (!session) {
        return reply.code(404).send({ error: 'Session not found' });
      }

      const rawPath = req.body?.path;
      if (typeof rawPath !== 'string' || rawPath.trim().length === 0) {
        return reply.code(400).send({ error: 'path is required' });
      }

      if (session.remote_host_id) {
        const remoteHost = ctx.db.getRemoteHost(session.remote_host_id);
        if (!remoteHost) {
          return reply.code(404).send({ error: `Remote host not found: ${session.remote_host_id}` });
        }
        let relPath: string;
        try {
          relPath = normalizeRemoteWorkspacePath(session.cwd, rawPath);
        } catch (err) {
          if (err instanceof WorkspacePathError) {
            return reply.code(err.statusCode).send({ error: err.message });
          }
          throw err;
        }
        const quotedCwd = shellQuoteRemotePath(session.cwd);
        const quotedPath = shellQuote(relPath);
        const revertCmd = `cd ${quotedCwd} && if git ls-files --error-unmatch -- ${quotedPath} >/dev/null 2>&1; then git checkout -- ${quotedPath}; else rm -f -- ${quotedPath}; fi`;
        const res = await execRemoteCommand(remoteHost, revertCmd, ctx.remoteSshOpts);
        if (res.exitCode !== 0) {
          return reply.code(400).send({
            error: res.stderr.trim() || `Failed to revert remote file: ${relPath}`,
          });
        }
        ctx.git.forget(source!);
        const diff = await computeSessionDiff(source!, ctx);
        const response: RevertFileResponse = {
          ok: true,
          path: relPath,
          diff,
        };
        return reply.code(200).send(response);
      }

      let relPath: string;
      let fullPath: string;
      try {
        const normalized = normalizeWorkspacePath(session.cwd, rawPath);
        relPath = normalized.relPath;
        fullPath = normalized.fullPath;
      } catch (err) {
        if (err instanceof WorkspacePathError) {
          return reply.code(err.statusCode).send({ error: err.message });
        }
        throw err;
      }

      const trackedRes = await execGit(
        session.cwd,
        ['ls-files', '--error-unmatch', '--', relPath],
        { runner: ctx.gitRunner },
      );

      if (trackedRes.exitCode === 0) {
        const restoreRes = await execGit(
          session.cwd,
          ['restore', '--staged', '--worktree', '--', relPath],
          { runner: ctx.gitRunner },
        );
        if (restoreRes.exitCode !== 0) {
          const checkoutHeadRes = await execGit(
            session.cwd,
            ['checkout', 'HEAD', '--', relPath],
            { runner: ctx.gitRunner },
          );
          if (checkoutHeadRes.exitCode !== 0) {
            const checkoutRes = await execGit(
              session.cwd,
              ['checkout', '--', relPath],
              { runner: ctx.gitRunner },
            );
            if (checkoutRes.exitCode !== 0) {
              return reply.code(400).send({
                error:
                  checkoutRes.stderr.trim() ||
                  restoreRes.stderr.trim() ||
                  `Failed to revert tracked file: ${relPath}`,
              });
            }
          }
        }
      } else {
        let lstat: fs.Stats;
        try {
          lstat = fs.lstatSync(fullPath);
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
            return reply.code(404).send({ error: `File not found: ${relPath}` });
          }
          throw err;
        }
        if (lstat.isDirectory()) {
          return reply.code(400).send({ error: `Cannot revert directory: ${relPath}` });
        }
        fs.unlinkSync(fullPath);
      }

      ctx.git.forget(source!);
      const diff = await computeSessionDiff(source!, ctx);
      const response: RevertFileResponse = {
        ok: true,
        path: relPath,
        diff,
      };
      return reply.code(200).send(response);
    },
  );

  /** Up to maxBytes + 1 bytes of a file on whichever machine holds the workspace, after every path check. */
  async function readWorkspaceFile(
    place: { cwd: string; remote_host_id?: string | null }, requested: string, maxBytes: number,
  ): Promise<{ path: string; bytes: Buffer }> {
    if (!place.remote_host_id) {
      const { relPath } = normalizeWorkspacePath(place.cwd, requested);
      return { path: relPath, bytes: readBytesSafe(place.cwd, relPath, maxBytes) };
    }
    const host = ctx.db.getRemoteHost(place.remote_host_id);
    if (!host) throw new Error(`Remote host not found: ${place.remote_host_id}`);
    const relPath = normalizeRemoteWorkspacePath(place.cwd, requested, { checkProtected: true });
    const guards = fileGuards(relPath);
    const quotedPath = shellQuote('./' + relPath);
    const res = await execRemoteCommand(
      host,
      `cd ${shellQuoteRemotePath(place.cwd)} && ${guards} && test -f ${quotedPath} && head -c ${maxBytes + 1} < ${quotedPath}`,
      { ...ctx.remoteSshOpts, timeoutMs: 30_000 },
    );
    if (res.exitCode !== 0) throw new Error(`File not found: "${relPath}"`);
    return { path: relPath, bytes: res.stdoutBuffer };
  }

  async function mediaLocation(place: { cwd: string; remote_host_id?: string | null }, requested: string) {
    if (!place.remote_host_id) {
      const { relPath } = normalizeWorkspacePath(place.cwd, requested);
      const resolved = resolveFileSafe(place.cwd, relPath);
      return { file: relPath, localPath: resolved.realTarget, size: resolved.size };
    }
    const host = ctx.db.getRemoteHost(place.remote_host_id);
    if (!host) throw new Error('Remote host not found: ' + place.remote_host_id);
    const file = normalizeRemoteWorkspacePath(place.cwd, requested, { checkProtected: true });
    return { file, host, size: await remoteSize(ctx, host, place.cwd, file) };
  }

  const needsStream = (requested: string) => ['pdf', 'video', 'audio'].includes(mediaKind(requested) ?? '');
  function assertPreviewSize(bytes: number) {
    if (bytes > MAX_RAW_BYTES) throw Object.assign(new Error('文件超过 10 MB，无法预览'), { statusCode: 413 });
  }

  const rawAddress = (scope: string, id: string, root: string, rel: string) =>
    `/api/${scope}/${encodeURIComponent(id)}/raw/${root}/${rel.split('/').map(encodeURIComponent).join('/')}`;
  const externalPlace = async (id: string, key: number, requested?: string) => {
    const session = ctx.db.getSession(id);
    const bound = session && ctx.db.artifactFile(id, key);
    const exec = session && executor(ctx, session);
    if (!session || !bound || !exec) return null;
    const file = requested ?? bound.file;
    if (file !== bound.file && (!/\.html?$/i.test(bound.file) || !ARTIFACT_ASSET_RE.test(file))) return null;
    const located = await locateFile(exec, bound.root, file, true);
    if (!located || located.root !== bound.root) throw new Error(`File not found: "${file}"`);
    return { cwd: bound.root, remote_host_id: session.remote_host_id, file };
  };

  app.get<{ Params: { id: string; key: string } }>('/api/sessions/:id/artifact-file/:key', async (req, reply) => {
    const { id, key } = req.params;
    const artifactId = parseNumericId(key);
    try {
      const place = artifactId && await externalPlace(id, artifactId);
      if (!place) return reply.code(404).send({ error: '未登记此产物' });
      const { file } = place;
      const raw_url = rawAddress('sessions', id, 'artifact-' + artifactId, file);
      if (needsStream(file) || PICTURE_RE.test(file)) {
        const info = await mediaLocation(place, file);
        if (PICTURE_RE.test(file)) assertPreviewSize(info.size);
        return { path: file, content: '', raw_url };
      }
      const { bytes } = await readWorkspaceFile(place, file, DEFAULT_MAX_FILE_BYTES);
      const truncated = bytes.length > DEFAULT_MAX_FILE_BYTES;
      const content = bytes.includes(0) ? '' : bytes.subarray(0, DEFAULT_MAX_FILE_BYTES).toString('utf8');
      return { path: file, content, raw_url, ...(truncated && content ? { truncated } : {}) };
    } catch (err) {
      const { status, message } = fileError(err);
      return reply.code(httpStatus(err, status)).send({ error: message });
    }
  });

  for (const scope of ['projects', 'sessions'] as const) {
    // An absolute path from the chat may point at either the worktree or the main checkout.
    const workspace = (id: string, file?: unknown) => {
      if (scope === 'projects') return ctx.db.getProject(id);
      const session = ctx.db.getSession(id);
      if (!session) return null;
      const work = ctx.withWorkRoot(session);
      return typeof file === 'string' && file.startsWith('/') && !file.startsWith(work.cwd + '/') ? session : work;
    };
    const checkout = (id: string, root: 'work' | 'main') => {
      if (scope === 'projects') return ctx.db.getProject(id);
      const session = ctx.db.getSession(id);
      return session && root === 'work' ? ctx.withWorkRoot(session) : session;
    };
    app.get<{ Params: { id: string }; Querystring: { path?: string } }>(
      `/api/${scope}/:id/tree`, async (req, reply) => {
        const root = workspace(req.params.id);
        if (!root) return reply.code(404).send({error:'工作区不存在'});
        const dir = req.query.path ?? '';
        if (typeof dir !== 'string' || (dir && (!isSafeRelativePath(dir) || dir.includes('\\')))) {
          return reply.code(403).send({error:'无权访问此目录'});
        }
        let entries: {name: string; directory: boolean}[];
        try {
          if (root.remote_host_id) {
            const host = ctx.db.getRemoteHost(root.remote_host_id);
            if (!host) return reply.code(404).send({error:'SSH 执行器不存在'});
            const script = `import os,json,sys
fd=os.open(".",os.O_RDONLY|os.O_DIRECTORY)
for part in filter(None,sys.argv[1].split("/")):
    child=os.open(part,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW,dir_fd=fd)
    os.close(fd)
    fd=child
with os.scandir(fd) as it:
    print(json.dumps([dict(name=e.name,directory=e.is_dir(follow_symlinks=False)) for e in it
        if e.is_dir(follow_symlinks=False) or e.is_file(follow_symlinks=False)]))`;
            const result = await execRemoteCommand(host,
              `cd ${shellQuoteRemotePath(root.cwd)} && python3 -c ${shellQuote(script)} ${shellQuote(dir)}`,
              ctx.remoteSshOpts);
            if (result.exitCode) return reply.code(502).send({error:'无法列出目录，请检查 SSH 连接、目录权限和 Python 3'});
            entries = JSON.parse(result.stdout.trim().split('\n').at(-1)!);
          } else {
            let target = root.cwd;
            for (const part of dir.split('/').filter(Boolean)) {
              target = path.join(target, part);
              if (!(await fs.promises.lstat(target)).isDirectory()) return reply.code(403).send({error:'仅允许打开工作区内的目录'});
            }
            entries = (await fs.promises.readdir(target, {withFileTypes:true}))
              .filter(e => e.isFile() || e.isDirectory()).map(e => ({name:e.name, directory:e.isDirectory()}));
          }
          return { items: entries.filter(e => isSafeRelativePath(e.name) && !/[\\/]/.test(e.name) && e.name !== '.relay-data')
            .sort((a,b) => Number(b.directory) - Number(a.directory) || a.name.localeCompare(b.name,'zh',{numeric:true})) };
        } catch { return reply.code(400).send({error:'目录不可用，请刷新或切换到项目根目录'}); }
      },
    );

    app.get<{ Params: { id: string }; Querystring: { path?: string; root?: string } }>(
      `/api/${scope}/:id/file`,
      async (req, reply): Promise<ReadFileResponse | undefined> => {
        const session = req.query.root === 'main' ? checkout(req.params.id, 'main') : workspace(req.params.id, req.query.path);
        if (!session) {
          reply.code(404).send({ error: 'Session not found' });
          return;
        }

        const requestedPath = req.query.path;
        if (typeof requestedPath !== 'string' || requestedPath.trim().length === 0) {
          reply.code(400).send({ error: 'Query parameter "path" is required' });
          return;
        }

        try {
          const picture = PICTURE_RE.test(requestedPath.trim());
          const root = checkout(req.params.id, 'work')?.cwd === session.cwd ? 'work' : 'main';
          if (picture || needsStream(requestedPath.trim())) {
            const { file, size } = await mediaLocation(session, requestedPath);
            if (picture) assertPreviewSize(size);
            return { path: file, content: '', raw_url: rawAddress(scope, req.params.id, root, file) };
          }
          const { path: relPath, bytes } = await readWorkspaceFile(session, requestedPath, DEFAULT_MAX_FILE_BYTES);
          const raw_url = `/api/${scope}/${encodeURIComponent(req.params.id)}/raw/${root}/${relPath.split('/').map(encodeURIComponent).join('/')}`;
          if (bytes.includes(0)) throw new WorkspacePathError(`Binary file cannot be read as UTF-8 text: "${relPath}"`, 400);
          const truncated = bytes.length > DEFAULT_MAX_FILE_BYTES;
          return {
            path: relPath,
            content: (truncated ? bytes.subarray(0, DEFAULT_MAX_FILE_BYTES) : bytes).toString('utf8'),
            ...(truncated ? { truncated: true } : {}),
            ...(RENDERED_RE.test(relPath) ? { raw_url } : {}),
          };
        } catch (err) {
          const { status, message } = fileError(err);
          reply.code(httpStatus(err, status)).send({ error: message });
          return;
        }
      },
    );

    // A file as it is, at a path of its own, so that a page finds its styles, scripts and pictures beside it.
    app.get<{ Params: { id: string; root: string; '*': string }; Querystring: { download?: string } }>(
      `/api/${scope}/:id/raw/:root/*`,
      async (req, reply) => {
        const { id, root } = req.params;
        const host = /^[\w.-]+(:\d+)?$/.test(req.headers.host ?? '') ? req.headers.host! : `127.0.0.1:${ctx.port}`;
        reply.headers({
          'Content-Security-Policy': previewPolicy(`http://${host}/api/${scope}/${encodeURIComponent(id)}/raw/${root}/`),
          'X-Content-Type-Options': 'nosniff',
          'Referrer-Policy': 'no-referrer',
          'Cache-Control': 'no-store',
          Vary: 'Origin',
        });
        try {
          const key = scope === 'sessions' && root.startsWith('artifact-') && parseNumericId(root.slice(9));
          const place = root === 'work' || root === 'main' ? checkout(id, root) : key ? await externalPlace(id, key, req.params['*']) : null;
          if (!place) return reply.code(404).send({ error: 'Session or artifact not found' });
          // Module scripts, their style sheets and fonts are always asked for with CORS; app.ts lets nothing else through.
          if (req.headers.origin === 'null') reply.header('Access-Control-Allow-Origin', 'null');
          if (needsStream(req.params['*']) || req.query.download === '1') {
            const file = await mediaLocation(place, req.params['*']);
            return streamMedia(ctx, req, reply, { ...file, cwd: place.cwd,
              type: RAW_TYPES[path.posix.extname(file.file).toLowerCase()] ?? 'application/octet-stream', download: req.query.download === '1' });
          }
          const { path: relPath, bytes } = await readWorkspaceFile(place, req.params['*'], MAX_RAW_BYTES);
          assertPreviewSize(bytes.length);
          return reply.type(RAW_TYPES[path.posix.extname(relPath).toLowerCase()] ?? 'application/octet-stream').send(bytes);
        } catch (err) {
          const { status, message } = fileError(err);
          return reply.code(httpStatus(err, status)).send({ error: message });
        }
      },
    );
  }

  app.get<{ Params: { id: string }; Querystring: { screen?: string } }>(
    '/api/sessions/:id/terminal',
    async (req, reply) => {
      const session = ctx.db.getSession(req.params.id);
      if (!session) {
        return reply.code(404).send({ error: 'Session not found' });
      }
      return reply.code(200).send({
        sessionId: session.id,
        ...(req.query.screen === '1' ? await ctx.terminalScreen(session.id).snapshot()
          : { data: ctx.getTerminalBuffer(session.id) }),
        active: ctx.isSessionActive(session.id),
      });
    },
  );

  app.post<{ Params: { id: string }; Body: TerminalInputRequest }>(
    '/api/sessions/:id/terminal/input',
    async (req, reply) => {
      const session = ctx.db.getSession(req.params.id);
      if (!session) {
        return reply.code(404).send({ error: 'Session not found' });
      }
      if (typeof req.body?.data !== 'string') {
        return reply.code(400).send({ error: 'Terminal input "data" must be a string' });
      }
      const runner = ctx.getRunnerForSession(session);
      if (!runner?.writeTerminal) {
        return reply.code(400).send({ error: 'Runner does not support terminal input' });
      }
      if (session.archived || !ctx.isSessionActive(session.id)) {
        return reply.code(409).send({ error: '终端未连接或已归档' });
      }
      await runner.writeTerminal(session.id, req.body.data);
      return reply.code(200).send({ ok: true });
    },
  );

  app.post<{ Params: { id: string }; Body: TerminalResizeRequest }>(
    '/api/sessions/:id/terminal/resize',
    async (req, reply) => {
      const session = ctx.db.getSession(req.params.id);
      if (!session) {
        return reply.code(404).send({ error: 'Session not found' });
      }
      const { cols, rows } = req.body ?? {};
      if (
        typeof cols !== 'number' ||
        typeof rows !== 'number' ||
        !Number.isInteger(cols) || !Number.isInteger(rows) ||
        cols <= 0 || cols > 500 || rows <= 0 || rows > 250
      ) {
        return reply.code(400).send({ error: 'Valid positive cols and rows are required' });
      }
      const runner = ctx.getRunnerForSession(session);
      if (!runner?.resizeTerminal) {
        return reply.code(400).send({ error: 'Runner does not support terminal resize' });
      }
      if (!ctx.isSessionActive(session.id)) return reply.code(409).send({ error: '终端未连接' });
      await runner.resizeTerminal(session.id, cols, rows);
      ctx.terminalScreen(session.id).resize(cols, rows);
      return reply.code(200).send({ ok: true });
    },
  );
}
