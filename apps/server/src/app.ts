import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import cors from '@fastify/cors';
import Fastify, { type FastifyInstance } from 'fastify';
import {
  RELAY_SERVER_HOST,
  RELAY_SERVER_PORT,
  type GateReport,
  type RunnerAdapter,
  type RunnerMode,
} from '@relay/shared';
import { RelayDatabase, type ReconcileResult } from './db/database.js';
import type { VerificationGateInput } from './gate/index.js';
import type { CommandRunner, GhExecFn } from './git/index.js';
import { PREVIEW_HEADER, Previews } from './preview.js';
import { RouteContext } from './routes/context.js';
import { registerAttachmentRoutes } from './routes/attachments.js';
import { registerDepartureRoutes } from './routes/departures.js';
import { registerFileOpsRoutes } from './routes/file-ops.js';
import { registerBatchRoutes } from './routes/batches.js';
import { registerFlowRoutes } from './routes/flow.js';
import { registerGitRoutes } from './routes/git.js';
import { registerHealthRoutes } from './routes/health.js';
import { registerHookRoutes } from './routes/hooks.js';
import { registerInsightsRoutes } from './routes/insights.js';
import { registerLimitsRoutes } from './routes/limits.js';
import { registerNeedsYouRoutes } from './routes/needs-you.js';
import { registerProjectRoutes } from './routes/projects.js';
import { registerRemoteHostRoutes } from './routes/remote-hosts.js';
import { registerRunRoutes } from './routes/runs.js';
import { registerScheduleRoutes } from './routes/schedules.js';
import { registerSessionRoutes } from './routes/sessions.js';
import { registerSettingsRoutes } from './routes/settings.js';
import { registerTabRoutes } from './routes/tabs.js';
import { registerTaskRoutes } from './routes/tasks.js';
import { registerToolRoutes } from './routes/tools.js';
import { registerPlaceRoutes } from './routes/place.js';
import type { Place } from './place/index.js';
import { registerTrainRoutes } from './routes/trains.js';
import { ApiSdkRunner } from './runners/api-sdk/index.js';
import { HookRoute, loadHookToken } from './runners/hook-route.js';
import { MockRunner } from './runners/mock.js';
import { hasValidApiSdkCredentials, RunnerRegistry } from './runners/registry.js';
import {
  createRemoteNativeCliRunner,
  type ExecRemoteCommandOptions,
} from './runners/remote/index.js';
import { relayStateDir, tmuxOptionsFromEnv } from './runners/tmux.js';
import { AutoCompactor } from './runners/auto-compact.js';
import { Automation } from './scheduler/automation.js';
import { Intake } from './scheduler/intake.js';
import { CronScheduler, FlowEngine, TaskOrchestrator, type FlowEngineOptions } from './scheduler/index.js';
import { SseHub } from './sse.js';

const ALLOWED_HOSTNAMES = new Set(['127.0.0.1', 'localhost']);
const ALLOWED_ORIGIN_RE = /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i;

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
};

export function isAllowedHost(hostHeader: string | undefined): boolean {
  if (!hostHeader) return true;
  const trimmed = hostHeader.trim().toLowerCase();
  if (trimmed.length === 0) return false;
  // Strip optional :port (IPv4/hostname; reject IPv6 brackets or foreign domains)
  const colonIdx = trimmed.lastIndexOf(':');
  const hostname = colonIdx > 0 ? trimmed.slice(0, colonIdx) : trimmed;
  return ALLOWED_HOSTNAMES.has(hostname);
}

export function isAllowedOrigin(originHeader: string | undefined): boolean {
  if (!originHeader) return true;
  return ALLOWED_ORIGIN_RE.test(originHeader.trim());
}

/**
 * A previewed page has the origin "null". Browsers ask for module scripts, style sheets with
 * "crossorigin" and fonts with that origin; those load, and nothing else does. The page cannot
 * pretend: Sec-Fetch-Dest is set by the browser, and for fetch() it is "empty".
 */
function isPreviewAsset(req: { method: string; url: string; headers: Record<string, string | string[] | undefined> }): boolean {
  return req.method === 'GET' && req.headers.origin === 'null' && /^\/api\/(?:sessions|projects)\/[^/?]+\/raw\//.test(req.url)
    && ['script', 'style', 'font'].includes(String(req.headers['sec-fetch-dest']));
}

/** A picture, script or the like that another site's page asks for. Pages of this server and of its dev server do so as well. */
function isForeignLoad(req: { url: string; headers: Record<string, string | string[] | undefined> }): boolean {
  const { 'sec-fetch-site': site, 'sec-fetch-mode': mode, referer } = req.headers;
  if (mode !== 'no-cors' || (site !== 'cross-site' && site !== 'same-site') || /^\/api\/(?:sessions|projects)\/[^/?]+\/raw\//.test(req.url)) return false;
  return !isAllowedOrigin(/^[a-z]+:\/\/[^/]+/i.exec(String(referer ?? ''))?.[0] ?? 'null');
}

/** What Relay's own page may show in a frame, and who may frame it. Previews live under *.localhost. */
const PAGE_POLICY = "frame-ancestors 'self'; frame-src 'self' https: blob: data: http://*.localhost:*";

function resolveWebDistDir(): string | null {
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(currentDir, '../../web/dist'),
    path.resolve(currentDir, '../../../apps/web/dist'),
  ];
  for (const dir of candidates) {
    if (fs.existsSync(dir) && fs.statSync(dir).isDirectory()) {
      return dir;
    }
  }
  return null;
}

/** A file of the page, or the page itself for any address inside it. */
function readPage(webDistDir: string, rawUrl: string): { headers: Record<string, string>; body: Buffer } | null {
  const relativePath = rawUrl === '/' ? 'index.html' : rawUrl.replace(/^\/+/, '');
  const candidate = path.resolve(webDistDir, relativePath);
  const distPrefix = webDistDir.endsWith(path.sep) ? webDistDir : `${webDistDir}${path.sep}`;
  const indexHtml = path.join(webDistDir, 'index.html');
  const filePath = candidate.startsWith(distPrefix) && fs.existsSync(candidate) && fs.statSync(candidate).isFile() ? candidate
    : fs.existsSync(indexHtml) ? indexHtml : null;
  if (!filePath) return null;
  const ext = path.extname(filePath).toLowerCase();
  return {
    headers: { 'Content-Type': MIME_TYPES[ext] ?? 'application/octet-stream', ...(ext === '.html' ? { 'Content-Security-Policy': PAGE_POLICY } : {}) },
    body: fs.readFileSync(filePath),
  };
}

/** The page without the rest of Saidone, for the computer that only hands on. */
export function servePage(req: http.IncomingMessage, res: http.ServerResponse): void {
  const dir = resolveWebDistDir();
  const page = req.method === 'GET' && dir ? readPage(dir, (req.url ?? '/').split('?')[0]) : null;
  if (page) res.writeHead(200, page.headers).end(page.body);
  else res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' }).end('{"error":"Not found"}');
}

/** Who may not ask: previewed pages, other sites, and anything that is not this computer. Null when it is fine. */
export function refuseRequest(req: http.IncomingMessage): string | null {
  const asked = { method: req.method ?? 'GET', url: req.url ?? '/', headers: req.headers };
  if (req.headers[PREVIEW_HEADER] !== undefined || isForeignLoad(asked)) return 'Saidone is not available to previewed pages';
  if (!isAllowedHost(req.headers.host)) return 'Forbidden host: only 127.0.0.1 and localhost are allowed';
  if (!isAllowedOrigin(req.headers.origin) && !isPreviewAsset(asked)) return 'Forbidden origin: only http://127.0.0.1:* and http://localhost:* are allowed';
  return null;
}

export interface CreateRelayAppOptions {
  dbPath?: string;
  hookToken?: string;
  runners?: Partial<Record<RunnerMode, RunnerAdapter>>;
  remoteRunner?: RunnerAdapter;
  remoteSshOpts?: ExecRemoteCommandOptions;
  useMockNative?: boolean;
  /** Automatically register ApiSdkRunner when valid API credentials exist (default: true). */
  autoRegisterApiSdk?: boolean;
  seedDefaultProject?: boolean;
  defaultProjectCwd?: string;
  env?: NodeJS.ProcessEnv;
  heartbeatMs?: number;
  port?: number;
  logger?: boolean;
  /** Injectable test hooks for Gate / Git / GitHub CLI. */
  runGateFn?: (input: VerificationGateInput) => Promise<GateReport>;
  ghExec?: GhExecFn;
  gitRunner?: CommandRunner;
  /** Claude's transcripts on the executors, when not ~/.claude/projects. */
  claudeProjectsRoot?: string;
  /** Codex runner, per-lane usage and timings of the flow engine. */
  engine?: FlowEngineOptions;
  /** Where Saidone runs, and how it is moved; without it, this one was put here by another computer or a test. */
  place?: Place;
  /** Start croner schedules & reconcile missed windows on boot (default: true). */
  startCron?: boolean;
}

export interface RelayAppHandle {
  app: FastifyInstance;
  db: RelayDatabase;
  sse: SseHub;
  registry: RunnerRegistry;
  remoteRunner: RunnerAdapter;
  orchestrator: TaskOrchestrator;
  engine: FlowEngine;
  cronScheduler: CronScheduler;
  automation: Automation;
  intake: Intake;
  compactor: AutoCompactor;
  hookToken: string;
  reconcileResult: ReconcileResult;
  close: () => Promise<void>;
}

export async function createRelayApp(
  options: CreateRelayAppOptions = {},
): Promise<RelayAppHandle> {
  const env = options.env ?? process.env;
  const port =
    options.port ??
    (env.RELAY_PORT ? Number.parseInt(env.RELAY_PORT, 10) || RELAY_SERVER_PORT : RELAY_SERVER_PORT);
  const hookToken = options.hookToken ?? loadHookToken(options.dbPath, env);

  const db = new RelayDatabase(options.dbPath ?? env.RELAY_DB_PATH);

  // Without a folder to begin with, the first project is added on the page.
  const defaultCwd = options.defaultProjectCwd ?? env.RELAY_DEFAULT_PROJECT_CWD;
  if (defaultCwd && (options.seedDefaultProject ?? true) && db.listProjects().length === 0) db.ensureDefaultProject(defaultCwd);

  const registry = new RunnerRegistry(env);
  if (options.runners?.native) {
    registry.register(options.runners.native);
  } else if (options.useMockNative !== false) {
    registry.register(new MockRunner());
  }

  // Red Line 1: ONLY register ApiSdkRunner when valid official API credentials exist
  if (options.runners?.api_sdk) {
    registry.register(options.runners.api_sdk);
  } else if (options.autoRegisterApiSdk !== false && hasValidApiSdkCredentials(env)) {
    registry.register(new ApiSdkRunner({ env }));
  }

  const hookRoute = new HookRoute({ token: hookToken, port, stateDir: relayStateDir(env), ssh: options.remoteSshOpts, env: options.env });
  const remoteRunner: RunnerAdapter =
    options.remoteRunner ??
    createRemoteNativeCliRunner({
      sshBinary: options.remoteSshOpts?.sshBinary,
      controlDir: options.remoteSshOpts?.controlDir,
      connectTimeoutSec: options.remoteSshOpts?.connectTimeoutSec,
      controlPersist: options.remoteSshOpts?.controlPersist,
      execFileFn: options.remoteSshOpts?.execFileFn,
      remoteClaudeProjectsRoot: options.claudeProjectsRoot,
      tmux: tmuxOptionsFromEnv(env),
      hooks: hookRoute,
      statusLine: true,
    });

  const reconcileResult = db.reconcileOnStartup((session) => session.runner_mode === 'native' && !session.archived &&
    Boolean(session.remote_host_id ? remoteRunner.persistent && db.getRemoteHost(session.remote_host_id) : registry.get('native')?.persistent));

  const sse = new SseHub({
    heartbeatMs: options.heartbeatMs,
    isAllowedOrigin,
  });

  const ctx = new RouteContext({
    db,
    sse,
    registry,
    hookToken,
    port,
    remoteRunner,
    remoteSshOpts: options.remoteSshOpts,
    runGateFn: options.runGateFn,
    ghExec: options.ghExec,
    gitRunner: options.gitRunner,
    claudeProjectsRoot: options.claudeProjectsRoot,
    tmux: tmuxOptionsFromEnv(env),
    stateDir: relayStateDir(env),
  });

  const engine = new FlowEngine(ctx, options.engine);
  const orchestrator = new TaskOrchestrator({
    db,
    sse,
    registry,
    createRunnerCallbacks: (session) => ctx.createRunnerCallbacks(session),
    markSessionActive: (sid) => ctx.markSessionActive(sid),
    getRemoteRunner: () => ctx.remoteRunner,
    engine,
  });

  const cronScheduler = new CronScheduler({
    db,
    registry,
    orchestrator,
  });

  ctx.attachScheduler(orchestrator, cronScheduler, engine);
  ctx.subagents.resume();
  ctx.tabs.resume();
  await ctx.reattachUnfinished();
  engine.start();

  const automation = new Automation(ctx);
  ctx.automation = automation;
  if (options.startCron !== false) {
    cronScheduler.syncSchedules();
    void cronScheduler.reconcileMissedWindows().catch(() => {});
    automation.start();
  }
  const intake = new Intake(ctx, hookRoute);
  ctx.intake = intake;
  if (options.startCron !== false) intake.start();
  const compactor = new AutoCompactor(ctx);
  if (options.startCron !== false) compactor.start();

  const app = Fastify({
    logger: options.logger ?? false,
    // Previews come in on the same port under names of their own, and never get to the routes.
    serverFactory: (handler) => {
      const { previews } = ctx.tabs;
      const server = http.createServer((req, res) => {
        const tab = Previews.tabOf(req.headers.host);
        if (tab) void previews.handle(tab, req, res);
        else handler(req, res);
      });
      server.keepAliveTimeout = 72_000;
      server.requestTimeout = 0;
      server.on('upgrade', (req, socket, head) => {
        const tab = Previews.tabOf(req.headers.host);
        if (tab) void previews.upgrade(tab, req, socket, head);
        else socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      });
      return server;
    },
  });

  // A previewed page is refused like any foreign one: its origin is not an allowed one, and what
  // carries no origin, such as a picture or a script, is told by where the browser says it comes from.
  app.addHook('onRequest', async (req, reply) => {
    if (req.headers[PREVIEW_HEADER] !== undefined || isForeignLoad(req)) {
      return reply.code(403).send({ error: 'Saidone is not available to previewed pages' });
    }
  });

  // Security guard: strictly enforce Host (127.0.0.1 / localhost) and Origin (http://127.0.0.1:* / http://localhost:*)
  app.addHook('onRequest', async (req, reply) => {
    if (!isAllowedHost(req.headers.host)) {
      return reply.code(403).send({ error: 'Forbidden host: only 127.0.0.1 and localhost are allowed' });
    }
    const origin = req.headers.origin;
    if (typeof origin === 'string' && !isAllowedOrigin(origin) && !isPreviewAsset(req)) {
      return reply.code(403).send({
        error: 'Forbidden origin: only http://127.0.0.1:* and http://localhost:* are allowed',
      });
    }
  });

  await app.register(cors, {
    origin: (origin, cb) => {
      if (!origin) {
        cb(null, true);
        return;
      }
      cb(null, isAllowedOrigin(origin));
    },
    methods: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'X-Relay-Hook-Token'],
  });

  // Global SSE stream
  app.get('/api/stream', (req, reply) => {
    sse.handleStream(req, reply);
  });

  // REST routes
  registerAttachmentRoutes(app, ctx);
  registerHealthRoutes(app, ctx);
  registerProjectRoutes(app, ctx);
  registerRemoteHostRoutes(app, ctx);
  registerSessionRoutes(app, ctx);
  registerFileOpsRoutes(app, ctx);
  registerHookRoutes(app, ctx);
  registerNeedsYouRoutes(app, ctx);
  registerInsightsRoutes(app, ctx);
  registerTabRoutes(app, ctx);
  registerTaskRoutes(app, ctx);
  registerTrainRoutes(app, ctx);
  registerFlowRoutes(app, ctx);
  registerBatchRoutes(app, ctx);
  registerDepartureRoutes(app, ctx);
  registerScheduleRoutes(app, ctx);
  registerRunRoutes(app, ctx);
  registerSettingsRoutes(app, ctx);
  registerToolRoutes(app, ctx);
  registerLimitsRoutes(app, ctx);
  registerGitRoutes(app, ctx);
  registerPlaceRoutes(app, ctx, options.place ?? null, env);

  // Optional static web UI fallback when apps/web/dist exists (never intercepts /api/*)
  const webDistDir = resolveWebDistDir();
  app.setNotFoundHandler(async (req, reply) => {
    const rawUrl = req.url.split('?')[0] ?? '/';
    if (rawUrl.startsWith('/api/') || rawUrl === '/api' || req.method !== 'GET' || !webDistDir) {
      return reply.code(404).send({ error: 'Not found', path: rawUrl });
    }

    const page = readPage(webDistDir, rawUrl);
    if (!page) return reply.code(404).send({ error: 'Not found' });
    return reply.headers(page.headers).send(page.body);
  });

  let closed = false;
  const cleanupResources = async () => {
    if (closed) return;
    closed = true;
    ctx.isClosed = true;
    cronScheduler.stopAll();
    compactor.close();
    await intake.stop();
    await engine.stop();
    await Promise.race([automation.stop(), new Promise((r) => setTimeout(r, 3_000).unref())]);
    ctx.subagents.close();
    ctx.menus.close();
    ctx.suggestions.close();
    ctx.commandWatch.close();
    ctx.limits.close();
    ctx.git.close();
    ctx.cancelAllPendingNeedsYou();
    const activeIds = ctx.getActiveSessionIds();
    await registry.disposeAll(activeIds);
    const maybeDisposeAll = remoteRunner as RunnerAdapter & {
      disposeAll?: () => Promise<void>;
    };
    if (typeof maybeDisposeAll.disposeAll === 'function') {
      await maybeDisposeAll.disposeAll().catch(() => {});
    } else {
      for (const sid of activeIds) {
        await remoteRunner.dispose(sid).catch(() => {});
      }
    }
    await ctx.tabs.shutdown();
    ctx.disposeTerminals();
    sse.closeAll();
    db.close();
  };

  // An open browser tab holds its event stream forever; end those first or the
  // server waits on them and never reaches the cleanup below.
  app.addHook('preClose', async () => { sse.closeAll(); await ctx.tabs.previews.closeAll(); });
  app.addHook('onClose', async () => {
    await cleanupResources();
  });

  return {
    app,
    db,
    sse,
    registry,
    remoteRunner,
    orchestrator,
    engine,
    cronScheduler,
    automation,
    intake,
    compactor,
    hookToken,
    reconcileResult,
    close: async () => {
      await app.close();
      await cleanupResources();
    },
  };
}
