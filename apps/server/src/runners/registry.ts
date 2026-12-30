import type { RunnerAdapter, RunnerInfo, RunnerMode, ToolStatus } from '@relay/shared';

export class RunnerComplianceError extends Error {
  public readonly statusCode: number;
  public readonly code: string;

  constructor(message: string, code = 'COMPLIANCE_API_KEY_REQUIRED', statusCode = 403) {
    super(message);
    this.name = 'RunnerComplianceError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

/**
 * Red Line 1: Strict compliance check for Engine B (`api_sdk`).
 * Only official API Key or Bedrock/Vertex enterprise credentials unlock `api_sdk`.
 * NEVER falls back to consumer subscription OAuth credentials.
 */
export function hasValidApiSdkCredentials(env: NodeJS.ProcessEnv = process.env): boolean {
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

export class RunnerRegistry {
  private readonly adapters = new Map<RunnerMode, RunnerAdapter>();
  private readonly env: NodeJS.ProcessEnv;

  constructor(env: NodeJS.ProcessEnv = process.env) {
    this.env = env;
  }

  public register(adapter: RunnerAdapter): void {
    this.adapters.set(adapter.mode, adapter);
  }

  public unregister(mode: RunnerMode): void {
    this.adapters.delete(mode);
  }

  public hasApiSdkCredentials(): boolean {
    return hasValidApiSdkCredentials(this.env);
  }

  public get(mode: RunnerMode): RunnerAdapter | undefined {
    if (mode === 'api_sdk' && !this.hasApiSdkCredentials()) {
      return undefined;
    }
    return this.adapters.get(mode);
  }

  public requireRunner(
    mode: RunnerMode,
    options?: { unattended?: boolean },
  ): RunnerAdapter {
    if (options?.unattended) {
      if (mode !== 'api_sdk') {
        throw new RunnerComplianceError(
          '无人值守与定时任务禁止使用消费者订阅（native）执行器，必须绑定官方 API Key（api_sdk）模式。',
          'COMPLIANCE_UNATTENDED_REQUIRES_API_SDK',
          403,
        );
      }
      if (!this.hasApiSdkCredentials()) {
        throw new RunnerComplianceError(
          '无人值守模式需要配置 ANTHROPIC_API_KEY（或 CLAUDE_CODE_USE_BEDROCK=1 / CLAUDE_CODE_USE_VERTEX=1），严禁回退消费者订阅 OAuth。',
          'COMPLIANCE_API_KEY_REQUIRED',
          403,
        );
      }
    }

    if (mode === 'api_sdk' && !this.hasApiSdkCredentials()) {
      throw new RunnerComplianceError(
        'api_sdk 执行器需要配置 ANTHROPIC_API_KEY（或 Bedrock/Vertex 凭据），严禁回退消费者订阅 OAuth。',
        'COMPLIANCE_API_KEY_REQUIRED',
        403,
      );
    }

    const adapter = this.adapters.get(mode);
    if (!adapter) {
      throw new RunnerComplianceError(
        `执行器 ${mode} 当前未注册或不可用。`,
        'RUNNER_UNAVAILABLE',
        503,
      );
    }

    if (options?.unattended && !adapter.supportsUnattended) {
      throw new RunnerComplianceError(
        `执行器 ${mode} 不支持无人值守执行。`,
        'COMPLIANCE_UNATTENDED_UNSUPPORTED',
        403,
      );
    }

    return adapter;
  }

  public assertUnattendedScheduleAllowed(): void {
    if (!this.hasApiSdkCredentials()) {
      throw new RunnerComplianceError(
        '定时自动化计划仅允许在配置 ANTHROPIC_API_KEY（或 CLAUDE_CODE_USE_BEDROCK=1 / CLAUDE_CODE_USE_VERTEX=1）的合规 api_sdk 模式下创建，禁止绑定消费者订阅账号。',
        'COMPLIANCE_API_KEY_REQUIRED',
        403,
      );
    }
  }

  /** `localTools`: what this machine has; null while that is not known. */
  public getRunnerInfos(localTools: ToolStatus[] | null = null): RunnerInfo[] {
    const nativeAdapter = this.adapters.get('native');
    const apiSdkAdapter = this.adapters.get('api_sdk');
    const hasApiCreds = this.hasApiSdkCredentials();

    const claude = nativeAdapter?.needsCli ? localTools?.find((x) => x.name === 'claude') : undefined;
    const nativeReason = !nativeAdapter ? '未注册 Native CLI 执行器'
      : nativeAdapter.needsCli && !localTools ? '还没查到这台机器上有没有 claude 命令'
        : claude && !claude.found ? '这台机器上找不到 claude 命令，本机项目开不了对话' : claude?.note;
    const nativeInfo: RunnerInfo = {
      mode: 'native',
      name: 'Native Claude CLI',
      available: Boolean(nativeAdapter) && (!nativeAdapter?.needsCli || claude?.found === true),
      supportsUnattended: false,
      complianceLabel: '订阅安全伴侣（仅交互）',
      ...(nativeReason ? { reason: nativeReason } : {}),
    };

    let apiSdkReason: string | undefined;
    if (!hasApiCreds) {
      apiSdkReason =
        '未配置 ANTHROPIC_API_KEY / CLAUDE_CODE_USE_BEDROCK=1 / CLAUDE_CODE_USE_VERTEX=1（严禁回退消费者订阅 OAuth）';
    } else if (!apiSdkAdapter) {
      apiSdkReason = 'API SDK 执行器尚未加载（Wave 3）';
    }

    const apiSdkInfo: RunnerInfo = {
      mode: 'api_sdk',
      name: 'Claude Agent SDK (API Key)',
      available: hasApiCreds && Boolean(apiSdkAdapter),
      supportsUnattended: true,
      complianceLabel: 'API Key 无人值守合规模式',
      ...(apiSdkReason ? { reason: apiSdkReason } : {}),
    };

    return [nativeInfo, apiSdkInfo];
  }

  /** Relay is closing. CLIs that can go on without it do. */
  public async disposeAll(sessionIds: string[]): Promise<void> {
    for (const adapter of this.adapters.values()) {
      for (const sid of sessionIds) {
        try {
          await (adapter.persistent && adapter.detach ? adapter.detach(sid) : adapter.dispose(sid));
        } catch {
          // ignore
        }
      }
    }
  }
}
