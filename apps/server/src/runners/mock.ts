import { randomUUID } from 'node:crypto';
import type {
  RunnerAdapter,
  RunnerCallbacks,
  StartSessionInput,
} from '@relay/shared';

interface MockSessionState {
  sessionId: string;
  claudeSessionId: string;
  cwd: string;
  callbacks: RunnerCallbacks;
  aborted: boolean;
  turnCount: number;
  cols: number;
  rows: number;
  activeTimers: Set<ReturnType<typeof setTimeout>>;
}

export interface MockRunnerOptions {
  /** Artificial delay between simulated steps in milliseconds (default: 15ms). */
  stepDelayMs?: number;
}

const PERMISSION_TRIGGER_RE = /permission|审批|deploy/i;

export class MockRunner implements RunnerAdapter {
  public readonly mode = 'native' as const;
  public readonly supportsUnattended = false as const;

  private readonly sessions = new Map<string, MockSessionState>();
  private readonly stepDelayMs: number;

  constructor(options?: MockRunnerOptions) {
    this.stepDelayMs = options?.stepDelayMs ?? 15;
  }

  public async start(
    input: StartSessionInput,
    cb: RunnerCallbacks,
  ): Promise<{ claudeSessionId: string }> {
    const claudeSessionId = input.claudeSessionId ?? randomUUID();
    const state: MockSessionState = {
      sessionId: input.sessionId,
      claudeSessionId,
      cwd: input.cwd,
      callbacks: cb,
      aborted: false,
      turnCount: 0,
      cols: input.cols ?? 120,
      rows: input.rows ?? 32,
      activeTimers: new Set(),
    };
    this.sessions.set(input.sessionId, state);

    cb.onTerminalData?.(
      `\r\n[relay-mock] claude --session-id ${claudeSessionId} (cwd: ${input.cwd})\r\n`,
    );
    cb.onStatus('idle');

    if (input.prompt && input.prompt.trim().length > 0) {
      void this.runTurn(state, input.prompt);
    }

    return { claudeSessionId };
  }

  public async sendMessage(sessionId: string, text: string): Promise<void> {
    const state = this.sessions.get(sessionId);
    if (!state) {
      throw new Error(`MockRunner session not found: ${sessionId}`);
    }
    state.aborted = false;
    void this.runTurn(state, text);
  }

  public async abort(sessionId: string): Promise<void> {
    const state = this.sessions.get(sessionId);
    if (!state) return;
    state.aborted = true;
    for (const timer of state.activeTimers) {
      clearTimeout(timer);
    }
    state.activeTimers.clear();
    state.callbacks.onSubagentCount?.(0);
    state.callbacks.onEvent({
      kind: 'system',
      payload: {
        level: 'warn',
        code: 'USER_ABORTED',
        message: '已中止当前模拟执行。',
      },
    });
    state.callbacks.onStatus('idle');
  }

  public async dispose(sessionId: string): Promise<void> {
    const state = this.sessions.get(sessionId);
    if (!state) return;
    state.aborted = true;
    for (const timer of state.activeTimers) {
      clearTimeout(timer);
    }
    state.activeTimers.clear();
    this.sessions.delete(sessionId);
  }

  public async writeTerminal(sessionId: string, data: string): Promise<void> {
    const state = this.sessions.get(sessionId);
    if (!state) {
      throw new Error(`MockRunner session not found: ${sessionId}`);
    }
    state.callbacks.onTerminalData?.(data);
  }

  public async resizeTerminal(sessionId: string, cols: number, rows: number): Promise<void> {
    const state = this.sessions.get(sessionId);
    if (!state) {
      throw new Error(`MockRunner session not found: ${sessionId}`);
    }
    state.cols = cols;
    state.rows = rows;
  }

  private delay(state: MockSessionState, ms: number): Promise<boolean> {
    if (state.aborted) return Promise.resolve(false);
    if (ms <= 0) return Promise.resolve(!state.aborted);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        state.activeTimers.delete(timer);
        resolve(!state.aborted);
      }, ms);
      state.activeTimers.add(timer);
    });
  }

  private async runTurn(state: MockSessionState, text: string): Promise<void> {
    const cb = state.callbacks;
    state.turnCount += 1;
    const turn = state.turnCount;

    cb.onStatus('running');
    cb.onTerminalData?.(`\r\n> ${text}\r\n`);

    if (!(await this.delay(state, this.stepDelayMs))) return;

    // 1. Thinking step
    cb.onEvent({
      kind: 'thinking',
      payload: {
        thinking: `正在分析用户请求（第 ${turn} 轮）：${text.slice(0, 80)}`,
        summary: '拆解上下文并调度原生子代理检索',
      },
    });

    if (!(await this.delay(state, this.stepDelayMs))) return;

    // 2. Agent subagent tool_use + sidechain events with parentToolUseId
    const agentToolUseId = `toolu_agent_${randomUUID().slice(0, 8)}`;
    cb.onEvent({
      kind: 'tool_use',
      payload: {
        toolUseId: agentToolUseId,
        name: 'Agent',
        input: {
          subagent_type: 'Explore',
          description: '检索相关模块与测试基线',
          prompt: `Inspect repository context for: ${text.slice(0, 60)}`,
        },
      },
    });
    cb.onEvent({
      kind: 'subagent',
      parentToolUseId: agentToolUseId,
      payload: {
        agentId: `sub_${agentToolUseId.slice(-6)}`,
        parentToolUseId: agentToolUseId,
        agentType: 'Explore',
        description: '检索相关模块与测试基线',
        state: 'started',
      },
    });
    cb.onSubagentCount?.(1);

    if (!(await this.delay(state, this.stepDelayMs))) return;

    const sideReadToolId = `toolu_read_${randomUUID().slice(0, 8)}`;
    cb.onEvent({
      kind: 'tool_use',
      parentToolUseId: agentToolUseId,
      payload: {
        toolUseId: sideReadToolId,
        name: 'Read',
        input: { file_path: 'package.json' },
      },
    });
    cb.onEvent({
      kind: 'tool_result',
      parentToolUseId: agentToolUseId,
      payload: {
        toolUseId: sideReadToolId,
        name: 'Read',
        content: '{"name":"relay-monorepo","private":true}',
        isError: false,
      },
    });

    // Subagent usage delta (attributed to subagentTokens in Insights)
    cb.onUsage({
      inputTokens: 180,
      cacheReadTokens: 6400,
      cacheCreateTokens: 200,
      outputTokens: 140,
      ephemeral1hTokens: 200,
      costUsd: 0.0042,
      contextPct: Math.min(95, 8 + turn * 2.5),
      model: 'claude-sonnet-4-6-mock',
      isSubagent: true,
    });

    if (!(await this.delay(state, this.stepDelayMs))) return;

    cb.onEvent({
      kind: 'subagent',
      parentToolUseId: agentToolUseId,
      payload: {
        agentId: `sub_${agentToolUseId.slice(-6)}`,
        parentToolUseId: agentToolUseId,
        agentType: 'Explore',
        description: '检索相关模块与测试基线',
        state: 'completed',
        summary: '已定位关键文件与依赖配置',
      },
    });
    cb.onSubagentCount?.(0);
    cb.onEvent({
      kind: 'tool_result',
      payload: {
        toolUseId: agentToolUseId,
        name: 'Agent',
        content: 'Subagent Explore 完成：已定位关键文件与依赖配置。',
        isError: false,
      },
    });

    // 3. Optional permission card when user prompt mentions permission / 审批 / deploy
    let denied = false;
    if (PERMISSION_TRIGGER_RE.test(text)) {
      cb.onTerminalData?.('[relay-mock] waiting for permission approval...\r\n');
      const resolution = await cb.onNeedsYou({
        sessionId: state.sessionId,
        kind: 'permission',
        title: '请求批准敏感操作（MockRunner）',
        payload: {
          toolName: 'Bash',
          command: text,
          cwd: state.cwd,
          reason: '检测到敏感关键词（permission / 审批 / deploy），需人工确认后继续。',
        },
      });
      if (state.aborted) return;
      denied = resolution.decision === 'deny' || resolution.decision === 'dismiss';
      cb.onEvent({
        kind: 'system',
        payload: {
          level: denied ? 'warn' : 'info',
          code: denied ? 'PERMISSION_DENIED' : 'PERMISSION_APPROVED',
          message: denied
            ? `用户已拒绝权限请求${resolution.note ? `：${resolution.note}` : ''}`
            : `用户已批准权限请求${resolution.note ? `：${resolution.note}` : ''}`,
        },
      });
      if (denied) {
        cb.onEvent({
          kind: 'assistant',
          payload: {
            text: '已收到拒绝指令，本次敏感操作未执行。',
            messageId: `msg_${randomUUID().slice(0, 8)}`,
            stopReason: 'end_turn',
            model: 'claude-sonnet-4-6-mock',
          },
        });
        cb.onStatus('idle');
        return;
      }
      cb.onStatus('running');
    }

    if (!(await this.delay(state, this.stepDelayMs))) return;

    // 4. Simulated Edit/Write tool + 0-Token Artifact callback
    const editToolId = `toolu_edit_${randomUUID().slice(0, 8)}`;
    const editedPath = 'src/relay-demo.ts';
    cb.onEvent({
      kind: 'tool_use',
      payload: {
        toolUseId: editToolId,
        name: 'Edit',
        input: {
          file_path: editedPath,
          old_string: '// TODO',
          new_string: `// Updated for turn ${turn}`,
        },
      },
    });
    cb.onEvent({
      kind: 'tool_result',
      payload: {
        toolUseId: editToolId,
        name: 'Edit',
        content: `Successfully updated ${editedPath}`,
        isError: false,
      },
    });
    cb.onArtifact?.({
      sessionId: state.sessionId,
      kind: 'file_edit',
      pathOrRef: editedPath,
      summary: `MockRunner 更新 ${editedPath}`,
      meta: { tool: 'Edit', turn, additions: 4, deletions: 1 },
    });

    if (!(await this.delay(state, this.stepDelayMs))) return;

    // 5. Assistant response + PTY output
    const replyText = `已完成处理（MockRunner · 第 ${turn} 轮）：\n- 已通过子代理检查上下文并更新 \`${editedPath}\`\n- 原始指令：${text}`;
    cb.onEvent({
      kind: 'assistant',
      payload: {
        text: replyText,
        messageId: `msg_${randomUUID().slice(0, 8)}`,
        stopReason: 'end_turn',
        model: 'claude-sonnet-4-6-mock',
      },
    });
    cb.onTerminalData?.(`${replyText}\r\n`);

    // 6. Main session usage with 1h ephemeral cache tier & high cache hit rate
    cb.onUsage({
      inputTokens: 320,
      cacheReadTokens: 18_400,
      cacheCreateTokens: 960,
      outputTokens: 360,
      ephemeral1hTokens: 960,
      costUsd: 0.0138,
      contextPct: Math.min(95, 11.5 + turn * 3),
      model: 'claude-sonnet-4-6-mock',
      isSubagent: false,
    });

    cb.onStatus('idle');
  }
}
