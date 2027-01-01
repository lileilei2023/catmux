import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { withOutputNote } from '@relay/shared';
import { transcriptImageBlocks } from '../../routes/transcript-images.js';
import type {
  CanUseTool,
  ModelUsage,
  Options as SdkQueryOptions,
  PermissionResult,
  SDKAssistantMessage,
  SDKMessage,
  SDKResultMessage,
  SDKSystemMessage,
  SDKUserMessage,
  SDKUserMessageReplay,
} from '@anthropic-ai/claude-agent-sdk';
import {
  DEFAULT_TASK_BUDGET_USD,
  DEFAULT_TASK_MAX_TURNS,
  type EffortLevel,
  type NeedsYouResolution,
  type PermissionMode,
  type RunnerAdapter,
  type RunnerCallbacks,
  type StartSessionInput,
  type SubagentEventPayload,
  type SystemEventPayload,
  type ThinkingEventPayload,
  type ToolResultEventPayload,
  type ToolUseEventPayload,
  type UsageDelta,
} from '@relay/shared';
import {
  DEFAULT_ALLOWED_BASH_PREFIXES,
  evaluateToolPermission,
  type ToolPermissionEvaluationResult,
} from './permissions.js';

export type ApiSdkAuthMode = 'anthropic_api_key' | 'bedrock' | 'vertex';

/**
 * Red Line 1 compliance error thrown when Engine B (`ApiSdkRunner`) is invoked
 * without explicit official API Key / Bedrock / Vertex credentials.
 */
export class ApiSdkComplianceError extends Error {
  public readonly code: string;
  public readonly statusCode: number;

  constructor(
    message = 'ApiSdkRunner 需要显式配置 ANTHROPIC_API_KEY 或 CLAUDE_CODE_USE_BEDROCK=1 / CLAUDE_CODE_USE_VERTEX=1；严禁回退或读取 Claude Pro/Max 消费者订阅 OAuth 凭据。',
    code = 'COMPLIANCE_API_KEY_REQUIRED',
    statusCode = 403,
  ) {
    super(message);
    this.name = 'ApiSdkComplianceError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

const CONSUMER_OAUTH_ENV_KEYS = [
  'CLAUDE_CODE_OAUTH_TOKEN',
  'CLAUDE_CODE_OAUTH_ACCESS_TOKEN',
  'CLAUDE_CODE_OAUTH_REFRESH_TOKEN',
  'ANTHROPIC_OAUTH_TOKEN',
  'CLAUDE_CODE_USE_OAUTH',
] as const;

/**
 * Red Line 1: Strictly verify that official API Key or enterprise cloud credentials exist.
 * Never falls back to consumer Pro/Max OAuth sessions.
 */
export function hasApiSdkComplianceCredentials(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const apiKey = env.ANTHROPIC_API_KEY;
  if (typeof apiKey === 'string' && apiKey.trim().length > 0) {
    return true;
  }
  if (env.CLAUDE_CODE_USE_BEDROCK === '1') {
    return true;
  }
  if (env.CLAUDE_CODE_USE_VERTEX === '1') {
    return true;
  }
  return false;
}

export function assertApiSdkCompliance(
  env: NodeJS.ProcessEnv = process.env,
): ApiSdkAuthMode {
  const apiKey = env.ANTHROPIC_API_KEY;
  if (typeof apiKey === 'string' && apiKey.trim().length > 0) {
    return 'anthropic_api_key';
  }
  if (env.CLAUDE_CODE_USE_BEDROCK === '1') {
    return 'bedrock';
  }
  if (env.CLAUDE_CODE_USE_VERTEX === '1') {
    return 'vertex';
  }
  throw new ApiSdkComplianceError();
}

/**
 * Build a sanitized environment object for the Agent SDK subprocess that enforces
 * explicit API credential mode and strips consumer OAuth environment tokens.
 */
export function buildCompliantSdkEnv(
  sourceEnv: NodeJS.ProcessEnv = process.env,
): Record<string, string | undefined> {
  const authMode = assertApiSdkCompliance(sourceEnv);
  const sdkEnv: Record<string, string | undefined> = { ...sourceEnv };

  for (const oauthKey of CONSUMER_OAUTH_ENV_KEYS) {
    delete sdkEnv[oauthKey];
  }

  if (authMode === 'anthropic_api_key' && sourceEnv.ANTHROPIC_API_KEY) {
    sdkEnv.ANTHROPIC_API_KEY = sourceEnv.ANTHROPIC_API_KEY.trim();
  } else if (authMode === 'bedrock') {
    sdkEnv.CLAUDE_CODE_USE_BEDROCK = '1';
  } else if (authMode === 'vertex') {
    sdkEnv.CLAUDE_CODE_USE_VERTEX = '1';
  }

  sdkEnv.GIT_TERMINAL_PROMPT = '0';
  if (!sdkEnv.CLAUDE_AGENT_SDK_CLIENT_APP) {
    sdkEnv.CLAUDE_AGENT_SDK_CLIENT_APP = 'relay-workbench/2.0';
  }

  return sdkEnv;
}

export interface ApiSdkQueryParams {
  prompt: string;
  options?: SdkQueryOptions;
}

export type ApiSdkQueryStream = AsyncIterable<SDKMessage> & {
  close?: () => void;
  interrupt?: () => Promise<unknown>;
};

export type ApiSdkQueryFn = (params: ApiSdkQueryParams) => ApiSdkQueryStream;

export interface ApiSdkRunnerOptions {
  /** Inject custom SDK `query` function for deterministic testing without API spend. */
  queryFn?: ApiSdkQueryFn;
  /** Environment variables checked for compliance and passed to SDK (default: `process.env`). */
  env?: NodeJS.ProcessEnv;
  /** Optional model override. */
  model?: string;
  /** Default single-task USD budget ceiling (default: DEFAULT_TASK_BUDGET_USD = 1.5). */
  defaultBudgetUsd?: number;
  /** Default max turns ceiling (default: DEFAULT_TASK_MAX_TURNS = 25). */
  defaultMaxTurns?: number;
  /** Default allowed Bash prefixes when StartSessionInput omits them. */
  defaultAllowedBashPrefixes?: string[];
  /**
   * Optional immutable static systemPrompt.
   * Red Line 3: NEVER interpolate timestamps, dynamic task status, or changing fields.
   */
  staticSystemPrompt?: SdkQueryOptions['systemPrompt'];
}

interface UsageAccumulator {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreateTokens: number;
  ephemeral5mTokens: number;
  ephemeral1hTokens: number;
  costUsd: number;
  model?: string;
}

interface ManagedApiSdkSession {
  relayOut?: string;
  sessionId: string;
  claudeSessionId: string;
  /** True once a real session exists on disk/API and subsequent turns should use `resume`. */
  hasEstablishedSession: boolean;
  /** Warm-cache fork source only when caller explicitly supplied `forkFromClaudeSessionId`. */
  pendingForkFromSessionId?: string;
  cwd: string;
  model: string | null;
  effort: EffortLevel;
  fastMode: boolean;
  permissionMode: PermissionMode;
  allowedWriteRoot?: string;
  allowedBashPrefixes: string[];
  budgetUsd: number;
  maxTurns: number;
  callbacks: RunnerCallbacks;
  abortController: AbortController | null;
  activeQuery: ApiSdkQueryStream | null;
  activeTurnPromise: Promise<void> | null;
  aborted: boolean;
  disposing: boolean;
  /** Tracking across turns */
  seenToolUseIds: Set<string>;
  seenToolResultIds: Set<string>;
  seenArtifactToolUseIds: Set<string>;
  toolNameById: Map<string, string>;
  activeSubagentToolIds: Set<string>;
  subagentMetaById: Map<string, { agentType?: string; description?: string }>;
}

const SUBAGENT_TOOL_NAMES = new Set(['Agent', 'Task', 'dispatch_agent']);
const CREATE_ARTIFACT_TOOLS = new Set(['Write']);
const EDIT_ARTIFACT_TOOLS = new Set(['Edit', 'MultiEdit', 'NotebookEdit']);
const WRITE_EDIT_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
const READ_SAFE_TOOLS = new Set(['Read', 'Glob', 'Grep']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function asNonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function asNonNegNumber(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function stringifyToolResultContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const item of content) {
      if (isRecord(item) && item.type === 'image') continue;
      if (typeof item === 'string') {
        parts.push(item);
      } else if (isRecord(item) && typeof item.text === 'string') {
        parts.push(item.text);
      } else {
        try {
          parts.push(JSON.stringify(item));
        } catch {
          // ignore
        }
      }
    }
    return parts.join('\n');
  }
  if (content === null || content === undefined) return '';
  try {
    return JSON.stringify(content);
  } catch {
    return String(content);
  }
}

function buildPermissionTitle(
  toolName: string,
  toolInput: Record<string, unknown>,
  evaluation: ToolPermissionEvaluationResult,
): string {
  const target =
    evaluation.target ??
    asNonEmptyString(toolInput.command) ??
    asNonEmptyString(toolInput.file_path) ??
    asNonEmptyString(toolInput.path);
  if (target) {
    const compact = target.length > 64 ? `${target.slice(0, 63)}…` : target;
    return `请求批准 ${toolName}：${compact}`;
  }
  return `请求批准工具操作：${toolName}`;
}

async function awaitResolutionWithAbort(
  promise: Promise<NeedsYouResolution>,
  ...signals: Array<AbortSignal | undefined>
): Promise<{ aborted: true } | { aborted: false; value: NeedsYouResolution }> {
  const activeSignals = signals.filter((s): s is AbortSignal => Boolean(s));
  if (activeSignals.some((s) => s.aborted)) {
    return { aborted: true };
  }

  if (activeSignals.length === 0) {
    const value = await promise;
    return { aborted: false, value };
  }

  return new Promise((resolve, reject) => {
    let settled = false;

    const cleanup = () => {
      for (const sig of activeSignals) {
        sig.removeEventListener('abort', onAbort);
      }
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({ aborted: true });
    };

    for (const sig of activeSignals) {
      sig.addEventListener('abort', onAbort, { once: true });
    }

    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve({ aborted: false, value });
      },
      (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      },
    );
  });
}

function createDefaultSdkQueryFn(): ApiSdkQueryFn {
  return (params: ApiSdkQueryParams): ApiSdkQueryStream => {
    let underlying: { close?: () => void; interrupt?: () => Promise<unknown> } | null = null;
    let closedEarly = false;

    async function* streamGenerator(): AsyncGenerator<SDKMessage, void> {
      const sdk = await import('@anthropic-ai/claude-agent-sdk');
      if (closedEarly) return;
      const q = sdk.query({
        prompt: params.prompt,
        options: params.options,
      });
      underlying = q;
      try {
        for await (const msg of q) {
          if (closedEarly) break;
          yield msg;
        }
      } finally {
        q.close?.();
      }
    }

    const gen = streamGenerator();
    return Object.assign(gen, {
      close: () => {
        closedEarly = true;
        underlying?.close?.();
      },
      interrupt: async () => underlying?.interrupt?.(),
    });
  };
}

/**
 * Engine B: Official API Key Unattended Compliant Runner (`@anthropic-ai/claude-agent-sdk`).
 *
 * Enforces:
 * - Red Line 1: Hard API Key / Bedrock / Vertex isolation (never falls back to consumer OAuth).
 * - Red Line 3: Immutable system prompt prefix (no timestamps or dynamic task status appended).
 * - Red Line 4: Clean fresh sessions by default; `resume + forkSession` only on explicit warm fork.
 * - Deterministic `canUseTool` permission guardrails with `onNeedsYou` suspension/resume.
 * - Single-task `maxBudgetUsd` / `maxTurns` hard caps and `AbortController` cancellation.
 */
export class ApiSdkRunner implements RunnerAdapter {
  public readonly mode = 'api_sdk' as const;
  public readonly supportsUnattended = true as const;

  private readonly options: ApiSdkRunnerOptions;
  private readonly queryFn: ApiSdkQueryFn;
  private readonly sessions = new Map<string, ManagedApiSdkSession>();

  constructor(options: ApiSdkRunnerOptions = {}) {
    this.options = options;
    this.queryFn = options.queryFn ?? createDefaultSdkQueryFn();
  }

  private resolveEnv(): NodeJS.ProcessEnv {
    return this.options.env ?? process.env;
  }

  public hasSession(sessionId: string): boolean {
    return this.sessions.has(sessionId);
  }

  public getClaudeSessionId(sessionId: string): string | undefined {
    return this.sessions.get(sessionId)?.claudeSessionId;
  }

  public updateSessionConfig(
    sessionId: string,
    patch: {
      permissionMode?: PermissionMode;
      model?: string | null;
      effort?: EffortLevel;
      fastMode?: boolean;
    },
  ): void {
    const managed = this.sessions.get(sessionId);
    if (!managed) return;
    if (patch.permissionMode !== undefined) {
      managed.permissionMode = patch.permissionMode;
    }
    if (patch.model !== undefined) {
      managed.model =
        typeof patch.model === 'string' && patch.model.trim().length > 0
          ? patch.model.trim()
          : (this.options.model ?? null);
    }
    if (patch.effort !== undefined) {
      managed.effort = patch.effort;
    }
    if (patch.fastMode !== undefined) {
      managed.fastMode = patch.fastMode;
    }
  }

  public async waitForTurn(sessionId: string): Promise<void> {
    const managed = this.sessions.get(sessionId);
    if (managed?.activeTurnPromise) {
      await managed.activeTurnPromise;
    }
  }

  public async start(
    input: StartSessionInput,
    cb: RunnerCallbacks,
  ): Promise<{ claudeSessionId: string }> {
    // Red Line 1: Hard compliance check before allocating any session state
    assertApiSdkCompliance(this.resolveEnv());

    if (this.sessions.has(input.sessionId)) {
      await this.dispose(input.sessionId);
    }

    const isExplicitFork =
      typeof input.forkFromClaudeSessionId === 'string' &&
      input.forkFromClaudeSessionId.trim().length > 0;
    const isExplicitResume =
      !isExplicitFork &&
      typeof input.claudeSessionId === 'string' &&
      input.claudeSessionId.trim().length > 0;

    const claudeSessionId = isExplicitFork
      ? (input.claudeSessionId?.trim() || randomUUID())
      : isExplicitResume
        ? input.claudeSessionId!.trim()
        : randomUUID();

    const allowedBashPrefixes =
      input.allowedBashPrefixes && input.allowedBashPrefixes.length > 0
        ? [...input.allowedBashPrefixes]
        : this.options.defaultAllowedBashPrefixes &&
            this.options.defaultAllowedBashPrefixes.length > 0
          ? [...this.options.defaultAllowedBashPrefixes]
          : [...DEFAULT_ALLOWED_BASH_PREFIXES];

    const managed: ManagedApiSdkSession = {
      relayOut: input.relayOut,
      sessionId: input.sessionId,
      claudeSessionId,
      hasEstablishedSession: isExplicitResume,
      pendingForkFromSessionId: isExplicitFork
        ? input.forkFromClaudeSessionId!.trim()
        : undefined,
      cwd: input.cwd,
      model:
        typeof input.model === 'string' && input.model.trim().length > 0
          ? input.model.trim()
          : (this.options.model ?? null),
      effort: input.effort ?? 'default',
      fastMode: input.fastMode === true,
      permissionMode: input.permissionMode ?? 'ask',
      allowedWriteRoot: input.allowedWriteRoot ?? input.cwd,
      allowedBashPrefixes,
      budgetUsd: input.budgetUsd ?? this.options.defaultBudgetUsd ?? DEFAULT_TASK_BUDGET_USD,
      maxTurns: input.maxTurns ?? this.options.defaultMaxTurns ?? DEFAULT_TASK_MAX_TURNS,
      callbacks: cb,
      abortController: null,
      activeQuery: null,
      activeTurnPromise: null,
      aborted: false,
      disposing: false,
      seenToolUseIds: new Set(),
      seenToolResultIds: new Set(),
      seenArtifactToolUseIds: new Set(),
      toolNameById: new Map(),
      activeSubagentToolIds: new Set(),
      subagentMetaById: new Map(),
    };

    this.sessions.set(input.sessionId, managed);

    const initialPrompt =
      typeof input.prompt === 'string' && input.prompt.trim().length > 0
        ? input.prompt
        : null;

    if (initialPrompt) {
      this.launchTurn(managed, initialPrompt);
    } else {
      cb.onStatus('idle');
    }

    return { claudeSessionId: managed.claudeSessionId };
  }

  public async sendMessage(sessionId: string, text: string): Promise<void> {
    assertApiSdkCompliance(this.resolveEnv());

    const managed = this.sessions.get(sessionId);
    if (!managed) {
      throw new Error(`ApiSdkRunner: session "${sessionId}" is not active`);
    }
    if (managed.activeTurnPromise) {
      throw new Error(`ApiSdkRunner: session "${sessionId}" already has an active turn`);
    }

    managed.aborted = false;
    this.launchTurn(managed, text);
  }

  public async abort(sessionId: string): Promise<void> {
    const managed = this.sessions.get(sessionId);
    if (!managed) return;

    managed.aborted = true;
    const controller = managed.abortController;
    const activeQuery = managed.activeQuery;

    if (controller && !controller.signal.aborted) {
      controller.abort(new Error('Session aborted by user'));
    }
    try {
      activeQuery?.close?.();
    } catch {
      // ignore close errors during abort
    }

    if (managed.activeSubagentToolIds.size > 0) {
      managed.activeSubagentToolIds.clear();
      managed.callbacks.onSubagentCount?.(0);
    }

    const sysPayload: SystemEventPayload = {
      level: 'warn',
      code: 'API_SDK_ABORTED',
      message: '已中止当前 API SDK 查询执行',
    };
    managed.callbacks.onEvent({
      kind: 'system',
      payload: sysPayload as unknown as Record<string, unknown>,
      createdAt: Date.now(),
    });
    managed.callbacks.onStatus('interrupted', 'aborted by user');
  }

  public async dispose(sessionId: string): Promise<void> {
    const managed = this.sessions.get(sessionId);
    if (!managed) return;

    managed.disposing = true;
    managed.aborted = true;
    this.sessions.delete(sessionId);

    const controller = managed.abortController;
    const activeQuery = managed.activeQuery;
    managed.abortController = null;
    managed.activeQuery = null;

    if (controller && !controller.signal.aborted) {
      controller.abort(new Error('Session disposed'));
    }
    try {
      activeQuery?.close?.();
    } catch {
      // ignore
    }
  }

  public async disposeAll(): Promise<void> {
    const ids = [...this.sessions.keys()];
    await Promise.all(ids.map((id) => this.dispose(id)));
  }

  private launchTurn(managed: ManagedApiSdkSession, prompt: string): void {
    const abortController = new AbortController();
    managed.abortController = abortController;
    managed.aborted = false;

    const turnPromise = this.executeTurn(managed, prompt, abortController).finally(() => {
      if (managed.activeTurnPromise === turnPromise) {
        managed.activeTurnPromise = null;
      }
      if (managed.abortController === abortController) {
        managed.abortController = null;
      }
      managed.activeQuery = null;
    });

    managed.activeTurnPromise = turnPromise;
    // Prevent unhandled rejection if caller doesn't await waitForTurn
    turnPromise.catch(() => {});
  }

  private buildQueryOptions(
    managed: ManagedApiSdkSession,
    abortController: AbortController,
  ): SdkQueryOptions {
    const sdkEnv = buildCompliantSdkEnv(this.resolveEnv());
    if (managed.relayOut) sdkEnv.RELAY_OUT = managed.relayOut;

    const canUseTool: CanUseTool = async (
      toolName,
      toolInput,
      toolOptions,
    ): Promise<PermissionResult> => {
      if (
        managed.disposing ||
        managed.aborted ||
        abortController.signal.aborted ||
        toolOptions.signal.aborted
      ) {
        return {
          behavior: 'deny',
          message: '会话已中止，取消工具调用',
          interrupt: true,
          toolUseID: toolOptions.toolUseID,
          decisionClassification: 'config',
        };
      }

      if (managed.permissionMode === 'full_access') {
        return {
          behavior: 'allow',
          toolUseID: toolOptions.toolUseID,
          decisionClassification: 'config',
        };
      }

      const evaluation = evaluateToolPermission({
        toolName,
        toolInput,
        cwd: managed.cwd,
        allowedWriteRoot: managed.allowedWriteRoot,
        allowedBashPrefixes: managed.allowedBashPrefixes,
      });

      if (evaluation.decision === 'allow') {
        return {
          behavior: 'allow',
          toolUseID: toolOptions.toolUseID,
          decisionClassification: 'config',
        };
      }

      if (evaluation.decision === 'deny') {
        const denyEvent: SystemEventPayload = {
          level: 'warn',
          code: 'PERMISSION_AUTO_DENIED',
          message: `权限护卫已拦截工具 ${toolName}：${evaluation.reason}`,
          meta: {
            toolName,
            riskLevel: evaluation.riskLevel,
            target: evaluation.target,
          },
        };
        managed.callbacks.onEvent({
          kind: 'system',
          payload: denyEvent as unknown as Record<string, unknown>,
          createdAt: Date.now(),
        });
        return {
          behavior: 'deny',
          message: evaluation.reason,
          interrupt: false,
          toolUseID: toolOptions.toolUseID,
          decisionClassification: 'config',
        };
      }

      // Mode-specific auto-allow when evaluation was 'ask' (never bypass high-risk forbidden/out-of-root/sensitive guards)
      if (
        managed.permissionMode === 'accept_edits' &&
        WRITE_EDIT_TOOLS.has(toolName) &&
        evaluation.riskLevel !== 'high'
      ) {
        return {
          behavior: 'allow',
          toolUseID: toolOptions.toolUseID,
          decisionClassification: 'config',
        };
      }

      if (
        managed.permissionMode === 'auto' &&
        (WRITE_EDIT_TOOLS.has(toolName) || READ_SAFE_TOOLS.has(toolName)) &&
        evaluation.riskLevel !== 'high'
      ) {
        return {
          behavior: 'allow',
          toolUseID: toolOptions.toolUseID,
          decisionClassification: 'config',
        };
      }

      // Suspend until user approves or denies in NeedsYou inbox
      managed.callbacks.onStatus('needs_you', evaluation.reason);

      const resolutionResult = await awaitResolutionWithAbort(
        managed.callbacks.onNeedsYou({
          sessionId: managed.sessionId,
          kind: 'permission',
          title: buildPermissionTitle(toolName, toolInput, evaluation),
          payload: {
            toolName,
            toolInput,
            toolUseId: toolOptions.toolUseID,
            agentId: toolOptions.agentID,
            blockedPath: toolOptions.blockedPath,
            decisionReason: toolOptions.decisionReason ?? evaluation.reason,
            reason: evaluation.reason,
            riskLevel: evaluation.riskLevel,
            target: evaluation.target,
            cwd: managed.cwd,
            allowedWriteRoot: managed.allowedWriteRoot,
          },
        }),
        toolOptions.signal,
        abortController.signal,
      );

      if (
        resolutionResult.aborted ||
        managed.disposing ||
        managed.aborted ||
        abortController.signal.aborted
      ) {
        return {
          behavior: 'deny',
          message: '等待人工审批期间会话已中止',
          interrupt: true,
          toolUseID: toolOptions.toolUseID,
          decisionClassification: 'config',
        };
      }

      const resolution = resolutionResult.value;
      const approved =
        resolution.decision === 'approve' || resolution.decision === 'accept';

      const auditPayload: SystemEventPayload = {
        level: approved ? 'info' : 'warn',
        code: approved ? 'PERMISSION_APPROVED' : 'PERMISSION_DENIED',
        message: approved
          ? `用户已批准 ${toolName} 操作${resolution.note ? `：${resolution.note}` : ''}`
          : `用户已拒绝 ${toolName} 操作${resolution.note ? `：${resolution.note}` : ''}`,
        meta: {
          toolName,
          toolUseId: toolOptions.toolUseID,
          decision: resolution.decision,
          riskLevel: evaluation.riskLevel,
        },
      };
      managed.callbacks.onEvent({
        kind: 'system',
        payload: auditPayload as unknown as Record<string, unknown>,
        createdAt: Date.now(),
      });

      managed.callbacks.onStatus('running');

      if (approved) {
        return {
          behavior: 'allow',
          ...(resolution.updatedInput ? { updatedInput: resolution.updatedInput } : {}),
          toolUseID: toolOptions.toolUseID,
          decisionClassification: 'user_temporary',
        };
      }

      return {
        behavior: 'deny',
        message: resolution.note
          ? `用户拒绝了操作：${resolution.note}`
          : `用户拒绝了 ${toolName} 操作（${evaluation.reason}）`,
        interrupt: false,
        toolUseID: toolOptions.toolUseID,
        decisionClassification: 'user_reject',
      };
    };

    const sdkPermissionMode: SdkQueryOptions['permissionMode'] =
      managed.permissionMode === 'full_access'
        ? 'bypassPermissions'
        : managed.permissionMode === 'accept_edits'
          ? 'acceptEdits'
          : managed.permissionMode === 'auto'
            ? 'auto'
            : 'default';

    const sdkOptions: SdkQueryOptions = {
      cwd: managed.cwd,
      env: sdkEnv,
      ...(managed.relayOut ? { additionalDirectories: [managed.relayOut] } : {}),
      abortController,
      maxBudgetUsd: managed.budgetUsd,
      maxTurns: managed.maxTurns,
      permissionMode: sdkPermissionMode,
      ...(managed.permissionMode === 'full_access'
        ? { allowDangerouslySkipPermissions: true }
        : {}),
      canUseTool,
    };

    if (managed.model) {
      sdkOptions.model = managed.model;
    }

    // Red Line 3: Never append timestamps or dynamic state to systemPrompt.
    if (this.options.staticSystemPrompt !== undefined) {
      sdkOptions.systemPrompt = this.options.staticSystemPrompt;
    }

    // Red Line 4: Clean fresh session by default; resume+forkSession ONLY on explicit warm fork.
    if (managed.pendingForkFromSessionId) {
      sdkOptions.resume = managed.pendingForkFromSessionId;
      sdkOptions.forkSession = true;
      sdkOptions.sessionId = managed.claudeSessionId;
    } else if (managed.hasEstablishedSession) {
      sdkOptions.resume = managed.claudeSessionId;
    } else {
      sdkOptions.sessionId = managed.claudeSessionId;
    }

    return sdkOptions;
  }

  private async executeTurn(
    managed: ManagedApiSdkSession,
    prompt: string,
    abortController: AbortController,
  ): Promise<void> {
    managed.callbacks.onStatus('running');

    const sdkOptions = this.buildQueryOptions(managed, abortController);
    // Consume one-shot warm fork target once query options are constructed
    managed.pendingForkFromSessionId = undefined;

    let sawResult = false;
    const seenAssistantUsageByMsgId = new Map<string, UsageAccumulator>();
    const reportedResultTotals: UsageAccumulator = {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheCreateTokens: 0,
      ephemeral5mTokens: 0,
      ephemeral1hTokens: 0,
      costUsd: 0,
    };

    try {
      const stream = this.queryFn({ prompt: managed.relayOut ? withOutputNote(prompt) : prompt, options: sdkOptions });
      managed.activeQuery = stream;

      for await (const msg of stream) {
        if (managed.disposing || managed.aborted || abortController.signal.aborted) {
          break;
        }
        if (!msg || typeof msg !== 'object') continue;

        if (msg.type === 'system' && msg.subtype === 'init') {
          this.handleSystemInitMessage(managed, msg as SDKSystemMessage);
        } else if (msg.type === 'assistant') {
          this.handleAssistantMessage(
            managed,
            msg as SDKAssistantMessage,
            seenAssistantUsageByMsgId,
          );
        } else if (msg.type === 'user') {
          this.handleUserMessage(
            managed,
            msg as SDKUserMessage | SDKUserMessageReplay,
          );
        } else if (msg.type === 'result') {
          sawResult = true;
          this.handleResultMessage(
            managed,
            msg as SDKResultMessage,
            reportedResultTotals,
          );
        }
      }

      // Mark session established after a turn ran cleanly so follow-up sendMessage uses resume
      if (!managed.disposing) {
        managed.hasEstablishedSession = true;
      }

      if (
        !sawResult &&
        !managed.disposing &&
        !managed.aborted &&
        !abortController.signal.aborted
      ) {
        this.flushFallbackUsage(managed, seenAssistantUsageByMsgId);
        this.resetSubagentCountIfNeeded(managed);
        managed.callbacks.onStatus('done');
      }
    } catch (err) {
      if (managed.disposing) return;

      this.resetSubagentCountIfNeeded(managed);
      if (!sawResult) {
        this.flushFallbackUsage(managed, seenAssistantUsageByMsgId);
      }

      const isAbort =
        managed.aborted ||
        abortController.signal.aborted ||
        (err instanceof Error && err.name === 'AbortError');

      if (isAbort) {
        return;
      }

      const errMessage = err instanceof Error ? err.message : String(err);
      const sysPayload: SystemEventPayload = {
        level: 'error',
        code: 'API_SDK_EXECUTION_ERROR',
        message: `API SDK 执行异常：${errMessage}`,
      };
      managed.callbacks.onEvent({
        kind: 'system',
        payload: sysPayload as unknown as Record<string, unknown>,
        createdAt: Date.now(),
      });
      managed.callbacks.onStatus('error', errMessage);
    }
  }

  private handleSystemInitMessage(
    managed: ManagedApiSdkSession,
    msg: SDKSystemMessage,
  ): void {
    if (typeof msg.session_id === 'string' && msg.session_id.trim().length > 0) {
      managed.claudeSessionId = msg.session_id.trim();
      managed.hasEstablishedSession = true;
    }

    const level: SystemEventPayload['level'] =
      msg.apiKeySource === 'oauth' ? 'warn' : 'info';
    const sysPayload: SystemEventPayload = {
      level,
      code: 'SDK_INIT',
      message:
        msg.apiKeySource === 'oauth'
          ? '警告：检测到非预期的 OAuth 凭据来源，请检查 API Key 配置'
          : `API SDK 会话已就绪（模型：${msg.model || 'default'}）`,
      meta: {
        claudeSessionId: managed.claudeSessionId,
        model: msg.model,
        apiKeySource: msg.apiKeySource,
        permissionMode: msg.permissionMode,
        cwd: msg.cwd,
      },
    };
    managed.callbacks.onEvent({
      kind: 'system',
      payload: sysPayload as unknown as Record<string, unknown>,
      createdAt: Date.now(),
    });
  }

  private handleAssistantMessage(
    managed: ManagedApiSdkSession,
    msg: SDKAssistantMessage,
    usageByMsgId: Map<string, UsageAccumulator>,
  ): void {
    if (typeof msg.session_id === 'string' && msg.session_id.trim().length > 0) {
      managed.claudeSessionId = msg.session_id.trim();
      managed.hasEstablishedSession = true;
    }

    const createdAt = Date.now();
    const parentToolUseId = asNonEmptyString(msg.parent_tool_use_id);
    const betaMessage = msg.message as unknown as Record<string, unknown> | undefined;
    if (!isRecord(betaMessage)) return;

    const messageId = asNonEmptyString(betaMessage.id) ?? undefined;
    const model = asNonEmptyString(betaMessage.model) ?? undefined;
    const stopReason =
      betaMessage.stop_reason === null || typeof betaMessage.stop_reason === 'string'
        ? (betaMessage.stop_reason as string | null)
        : undefined;

    const content = betaMessage.content;
    if (typeof content === 'string' && content.length > 0) {
      managed.callbacks.onEvent({
        kind: 'assistant',
        parentToolUseId,
        payload: { text: content, messageId, stopReason, model },
        createdAt,
      });
    } else if (Array.isArray(content)) {
      for (const block of content) {
        if (!isRecord(block)) continue;
        const blockType = asNonEmptyString(block.type);

        if (blockType === 'thinking') {
          const thinking =
            typeof block.thinking === 'string'
              ? block.thinking
              : typeof block.text === 'string'
                ? block.text
                : '';
          if (!thinking) continue;
          const payload: ThinkingEventPayload = {
            thinking,
            summary: asNonEmptyString(block.summary) ?? undefined,
          };
          managed.callbacks.onEvent({
            kind: 'thinking',
            parentToolUseId,
            payload: payload as unknown as Record<string, unknown>,
            createdAt,
          });
        } else if (blockType === 'text') {
          const text = typeof block.text === 'string' ? block.text : '';
          if (!text) continue;
          managed.callbacks.onEvent({
            kind: 'assistant',
            parentToolUseId,
            payload: { text, messageId, stopReason, model },
            createdAt,
          });
        } else if (blockType === 'tool_use') {
          this.handleToolUseBlock(managed, block, parentToolUseId, createdAt);
        }
      }
    }

    if (msg.error) {
      const errPayload: SystemEventPayload = {
        level: 'error',
        code: 'SDK_ASSISTANT_ERROR',
        message: `模型响应错误：${msg.error}`,
        meta: { error: msg.error, messageId },
      };
      managed.callbacks.onEvent({
        kind: 'system',
        parentToolUseId,
        payload: errPayload as unknown as Record<string, unknown>,
        createdAt,
      });
    }

    // Track message-level usage snapshot as fallback in case stream aborts before `result`
    if (isRecord(betaMessage.usage)) {
      const u = betaMessage.usage;
      const cacheCreation = isRecord(u.cache_creation) ? u.cache_creation : null;
      const snapshot: UsageAccumulator = {
        inputTokens: asNonNegNumber(u.input_tokens),
        outputTokens: asNonNegNumber(u.output_tokens),
        cacheReadTokens: asNonNegNumber(u.cache_read_input_tokens),
        cacheCreateTokens: asNonNegNumber(u.cache_creation_input_tokens),
        ephemeral5mTokens: cacheCreation
          ? asNonNegNumber(cacheCreation.ephemeral_5m_input_tokens)
          : 0,
        ephemeral1hTokens: cacheCreation
          ? asNonNegNumber(cacheCreation.ephemeral_1h_input_tokens)
          : 0,
        costUsd: 0,
        model,
      };
      const key = messageId ?? `anon_${usageByMsgId.size}`;
      const prev = usageByMsgId.get(key);
      if (!prev) {
        usageByMsgId.set(key, snapshot);
      } else {
        usageByMsgId.set(key, {
          inputTokens: Math.max(prev.inputTokens, snapshot.inputTokens),
          outputTokens: Math.max(prev.outputTokens, snapshot.outputTokens),
          cacheReadTokens: Math.max(prev.cacheReadTokens, snapshot.cacheReadTokens),
          cacheCreateTokens: Math.max(prev.cacheCreateTokens, snapshot.cacheCreateTokens),
          ephemeral5mTokens: Math.max(prev.ephemeral5mTokens, snapshot.ephemeral5mTokens),
          ephemeral1hTokens: Math.max(prev.ephemeral1hTokens, snapshot.ephemeral1hTokens),
          costUsd: Math.max(prev.costUsd, snapshot.costUsd),
          model: snapshot.model ?? prev.model,
        });
      }
    }
  }

  private handleToolUseBlock(
    managed: ManagedApiSdkSession,
    block: Record<string, unknown>,
    parentToolUseId: string | null,
    createdAt: number,
  ): void {
    const toolUseId = asNonEmptyString(block.id) ?? '';
    const name = asNonEmptyString(block.name) ?? 'unknown';
    const input = isRecord(block.input) ? block.input : {};

    if (toolUseId) {
      if (managed.seenToolUseIds.has(toolUseId)) return;
      managed.seenToolUseIds.add(toolUseId);
      managed.toolNameById.set(toolUseId, name);
    }

    const payload: ToolUseEventPayload = { toolUseId, name, input };
    managed.callbacks.onEvent({
      kind: 'tool_use',
      parentToolUseId,
      payload: payload as unknown as Record<string, unknown>,
      createdAt,
    });

    // Subagent sidechain start tracking (0-Token)
    if (SUBAGENT_TOOL_NAMES.has(name) && toolUseId) {
      const agentType =
        asNonEmptyString(input.subagent_type) ??
        asNonEmptyString(input.agent_type) ??
        name;
      const description =
        asNonEmptyString(input.description) ??
        asNonEmptyString(input.prompt)?.slice(0, 120) ??
        undefined;
      managed.activeSubagentToolIds.add(toolUseId);
      managed.subagentMetaById.set(toolUseId, { agentType, description });

      const subPayload: SubagentEventPayload = {
        parentToolUseId: toolUseId,
        agentType,
        description,
        state: 'started',
      };
      managed.callbacks.onEvent({
        kind: 'subagent',
        parentToolUseId: toolUseId,
        payload: subPayload as unknown as Record<string, unknown>,
        createdAt,
      });
      managed.callbacks.onSubagentCount?.(managed.activeSubagentToolIds.size);
    }

    // 0-Token artifact extraction for Write / Edit / MultiEdit / NotebookEdit
    this.maybeEmitArtifact(managed, toolUseId, name, input, parentToolUseId);
  }

  private handleUserMessage(
    managed: ManagedApiSdkSession,
    msg: SDKUserMessage | SDKUserMessageReplay,
  ): void {
    const createdAt = Date.now();
    const parentToolUseId = asNonEmptyString(msg.parent_tool_use_id);
    const rawMessage = msg.message as unknown as Record<string, unknown> | undefined;
    if (!isRecord(rawMessage)) return;

    const content = rawMessage.content;
    if (!Array.isArray(content)) return;

    for (const block of content) {
      if (!isRecord(block)) continue;
      if (asNonEmptyString(block.type) !== 'tool_result') continue;

      const toolUseId =
        asNonEmptyString(block.tool_use_id) ?? asNonEmptyString(block.toolUseId) ?? '';
      if (toolUseId) {
        if (managed.seenToolResultIds.has(toolUseId)) continue;
        managed.seenToolResultIds.add(toolUseId);
      }

      const textContent = stringifyToolResultContent(block.content);
      const isError = block.is_error === true || block.isError === true;
      const name = toolUseId ? managed.toolNameById.get(toolUseId) : undefined;

      const images = transcriptImageBlocks(block.content);
      const payload: ToolResultEventPayload = {
        toolUseId,
        name,
        content: textContent,
        ...(images.length ? { images } : {}),
        isError: isError || undefined,
      };
      managed.callbacks.onEvent({
        kind: 'tool_result',
        parentToolUseId,
        payload: payload as unknown as Record<string, unknown>,
        createdAt,
      });

      if (toolUseId && managed.activeSubagentToolIds.has(toolUseId)) {
        managed.activeSubagentToolIds.delete(toolUseId);
        const meta = managed.subagentMetaById.get(toolUseId);
        const subPayload: SubagentEventPayload = {
          parentToolUseId: toolUseId,
          agentType: meta?.agentType,
          description: meta?.description,
          state: isError ? 'failed' : 'completed',
          summary: textContent ? textContent.slice(0, 240) : undefined,
        };
        managed.callbacks.onEvent({
          kind: 'subagent',
          parentToolUseId: toolUseId,
          payload: subPayload as unknown as Record<string, unknown>,
          createdAt,
        });
        managed.callbacks.onSubagentCount?.(managed.activeSubagentToolIds.size);
      }
    }
  }

  private maybeEmitArtifact(
    managed: ManagedApiSdkSession,
    toolUseId: string,
    toolName: string,
    input: Record<string, unknown>,
    parentToolUseId: string | null,
  ): void {
    if (!managed.callbacks.onArtifact) return;
    const isCreate = CREATE_ARTIFACT_TOOLS.has(toolName);
    const isEdit = EDIT_ARTIFACT_TOOLS.has(toolName);
    if (!isCreate && !isEdit) return;

    if (toolUseId && managed.seenArtifactToolUseIds.has(toolUseId)) return;

    const filePath =
      asNonEmptyString(input.file_path) ??
      asNonEmptyString(input.notebook_path) ??
      asNonEmptyString(input.path);
    if (!filePath) return;

    if (toolUseId) managed.seenArtifactToolUseIds.add(toolUseId);
    const basename = path.basename(filePath);
    managed.callbacks.onArtifact({
      sessionId: managed.sessionId,
      kind: isCreate ? 'file_create' : 'file_edit',
      pathOrRef: filePath,
      summary: isCreate ? `Create ${basename}` : `Edit ${basename}`,
      meta: {
        toolUseId: toolUseId || undefined,
        toolName,
        parentToolUseId: parentToolUseId ?? undefined,
      },
    });
  }

  private handleResultMessage(
    managed: ManagedApiSdkSession,
    msg: SDKResultMessage,
    reported: UsageAccumulator,
  ): void {
    if (typeof msg.session_id === 'string' && msg.session_id.trim().length > 0) {
      managed.claudeSessionId = msg.session_id.trim();
      managed.hasEstablishedSession = true;
    }

    this.resetSubagentCountIfNeeded(managed);

    // Extract authoritative token & cost accounting from modelUsage (preferred) or usage
    const { totals, contextWindow, model } = this.extractResultUsage(msg);
    const delta: UsageDelta = {
      inputTokens: Math.max(0, totals.inputTokens - reported.inputTokens),
      cacheReadTokens: Math.max(0, totals.cacheReadTokens - reported.cacheReadTokens),
      cacheCreateTokens: Math.max(0, totals.cacheCreateTokens - reported.cacheCreateTokens),
      outputTokens: Math.max(0, totals.outputTokens - reported.outputTokens),
      ephemeral5mTokens: Math.max(0, totals.ephemeral5mTokens - reported.ephemeral5mTokens),
      ephemeral1hTokens: Math.max(0, totals.ephemeral1hTokens - reported.ephemeral1hTokens),
      costUsd: Math.max(0, Number((totals.costUsd - reported.costUsd).toFixed(6))),
      ...(contextWindow > 0
        ? {
            contextPct: Math.min(
              100,
              Number(
                (
                  ((totals.inputTokens + totals.cacheReadTokens + totals.cacheCreateTokens) /
                    contextWindow) *
                  100
                ).toFixed(2),
              ),
            ),
          }
        : {}),
      ...(model ? { model } : {}),
      isSubagent: false,
    };

    reported.inputTokens = Math.max(reported.inputTokens, totals.inputTokens);
    reported.outputTokens = Math.max(reported.outputTokens, totals.outputTokens);
    reported.cacheReadTokens = Math.max(reported.cacheReadTokens, totals.cacheReadTokens);
    reported.cacheCreateTokens = Math.max(reported.cacheCreateTokens, totals.cacheCreateTokens);
    reported.ephemeral5mTokens = Math.max(reported.ephemeral5mTokens, totals.ephemeral5mTokens);
    reported.ephemeral1hTokens = Math.max(reported.ephemeral1hTokens, totals.ephemeral1hTokens);
    reported.costUsd = Math.max(reported.costUsd, totals.costUsd);

    const hasUsageSignal =
      delta.inputTokens > 0 ||
      delta.outputTokens > 0 ||
      delta.cacheReadTokens > 0 ||
      delta.cacheCreateTokens > 0 ||
      (delta.costUsd ?? 0) > 0;
    if (hasUsageSignal) {
      managed.callbacks.onUsage(delta);
    }

    if (msg.subtype === 'success' && !msg.is_error) {
      managed.callbacks.onStatus('done');
      return;
    }

    if (msg.subtype === 'error_max_budget_usd') {
      const payload: SystemEventPayload = {
        level: 'warn',
        code: 'MAX_BUDGET_EXCEEDED',
        message: `已触发单任务预算熔断（$${totals.costUsd.toFixed(4)} / 上限 $${managed.budgetUsd.toFixed(2)}）`,
        meta: {
          subtype: msg.subtype,
          totalCostUsd: totals.costUsd,
          budgetUsd: managed.budgetUsd,
          numTurns: msg.num_turns,
        },
      };
      managed.callbacks.onEvent({
        kind: 'system',
        payload: payload as unknown as Record<string, unknown>,
        createdAt: Date.now(),
      });
      managed.callbacks.onStatus('error', 'error_max_budget_usd');
      return;
    }

    if (msg.subtype === 'error_max_turns') {
      const payload: SystemEventPayload = {
        level: 'warn',
        code: 'MAX_TURNS_EXCEEDED',
        message: `已达到最大执行轮次上限（${msg.num_turns} / ${managed.maxTurns}）`,
        meta: {
          subtype: msg.subtype,
          numTurns: msg.num_turns,
          maxTurns: managed.maxTurns,
          totalCostUsd: totals.costUsd,
        },
      };
      managed.callbacks.onEvent({
        kind: 'system',
        payload: payload as unknown as Record<string, unknown>,
        createdAt: Date.now(),
      });
      managed.callbacks.onStatus('error', 'error_max_turns');
      return;
    }

    const detail =
      msg.subtype === 'success'
        ? msg.result || 'API SDK 执行返回错误状态'
        : Array.isArray(msg.errors) && msg.errors.length > 0
          ? msg.errors.join('; ')
          : msg.subtype;

    const errPayload: SystemEventPayload = {
      level: 'error',
      code: msg.subtype.toUpperCase(),
      message: detail,
      meta: {
        subtype: msg.subtype,
        numTurns: msg.num_turns,
        totalCostUsd: totals.costUsd,
      },
    };
    managed.callbacks.onEvent({
      kind: 'system',
      payload: errPayload as unknown as Record<string, unknown>,
      createdAt: Date.now(),
    });
    managed.callbacks.onStatus('error', detail);
  }

  private extractResultUsage(msg: SDKResultMessage): {
    totals: UsageAccumulator;
    contextWindow: number;
    model?: string;
  } {
    const totals: UsageAccumulator = {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheCreateTokens: 0,
      ephemeral5mTokens: 0,
      ephemeral1hTokens: 0,
      costUsd: asNonNegNumber(msg.total_cost_usd),
    };

    let contextWindow = 0;
    let primaryModel: string | undefined;

    const modelUsage = isRecord(msg.modelUsage)
      ? (msg.modelUsage as Record<string, ModelUsage>)
      : null;
    const modelEntries = modelUsage ? Object.entries(modelUsage) : [];

    if (modelEntries.length > 0) {
      let modelCostSum = 0;
      for (const [modelName, mu] of modelEntries) {
        if (!isRecord(mu)) continue;
        if (!primaryModel) primaryModel = modelName;
        totals.inputTokens += asNonNegNumber(mu.inputTokens);
        totals.outputTokens += asNonNegNumber(mu.outputTokens);
        totals.cacheReadTokens += asNonNegNumber(mu.cacheReadInputTokens);
        totals.cacheCreateTokens += asNonNegNumber(mu.cacheCreationInputTokens);
        totals.ephemeral5mTokens += asNonNegNumber(mu.cacheCreationEphemeral5mInputTokens);
        totals.ephemeral1hTokens += asNonNegNumber(mu.cacheCreationEphemeral1hInputTokens);
        modelCostSum += asNonNegNumber(mu.costUSD);
        if (asNonNegNumber(mu.contextWindow) > contextWindow) {
          contextWindow = asNonNegNumber(mu.contextWindow);
        }
      }
      if (totals.costUsd === 0 && modelCostSum > 0) {
        totals.costUsd = modelCostSum;
      }
    } else if (isRecord(msg.usage)) {
      const u = msg.usage as Record<string, unknown>;
      const cacheCreation = isRecord(u.cache_creation) ? u.cache_creation : null;
      totals.inputTokens = asNonNegNumber(u.input_tokens);
      totals.outputTokens = asNonNegNumber(u.output_tokens);
      totals.cacheReadTokens = asNonNegNumber(u.cache_read_input_tokens);
      totals.cacheCreateTokens = asNonNegNumber(u.cache_creation_input_tokens);
      totals.ephemeral5mTokens = cacheCreation
        ? asNonNegNumber(cacheCreation.ephemeral_5m_input_tokens)
        : 0;
      totals.ephemeral1hTokens = cacheCreation
        ? asNonNegNumber(cacheCreation.ephemeral_1h_input_tokens)
        : 0;
    }

    return { totals, contextWindow, model: primaryModel };
  }

  private flushFallbackUsage(
    managed: ManagedApiSdkSession,
    usageByMsgId: Map<string, UsageAccumulator>,
  ): void {
    if (usageByMsgId.size === 0) return;
    let inputTokens = 0;
    let outputTokens = 0;
    let cacheReadTokens = 0;
    let cacheCreateTokens = 0;
    let ephemeral5mTokens = 0;
    let ephemeral1hTokens = 0;
    let model: string | undefined;

    for (const snap of usageByMsgId.values()) {
      inputTokens += snap.inputTokens;
      outputTokens += snap.outputTokens;
      cacheReadTokens += snap.cacheReadTokens;
      cacheCreateTokens += snap.cacheCreateTokens;
      ephemeral5mTokens += snap.ephemeral5mTokens;
      ephemeral1hTokens += snap.ephemeral1hTokens;
      if (snap.model) model = snap.model;
    }

    if (
      inputTokens > 0 ||
      outputTokens > 0 ||
      cacheReadTokens > 0 ||
      cacheCreateTokens > 0
    ) {
      managed.callbacks.onUsage({
        inputTokens,
        outputTokens,
        cacheReadTokens,
        cacheCreateTokens,
        ephemeral5mTokens,
        ephemeral1hTokens,
        model,
        isSubagent: false,
      });
    }
  }

  private resetSubagentCountIfNeeded(managed: ManagedApiSdkSession): void {
    if (managed.activeSubagentToolIds.size > 0) {
      managed.activeSubagentToolIds.clear();
      managed.callbacks.onSubagentCount?.(0);
    }
  }
}

export function createApiSdkRunner(options?: ApiSdkRunnerOptions): ApiSdkRunner {
  return new ApiSdkRunner(options);
}

export {
  DEFAULT_ALLOWED_BASH_PREFIXES,
  evaluateToolPermission,
  isSensitivePath,
  isWithinRoot,
  resolveCanonicalPath,
  resolveSafeTargetPath,
  type PermissionDecision,
  type PermissionRiskLevel,
  type ToolPermissionEvaluationInput,
  type ToolPermissionEvaluationResult,
} from './permissions.js';
