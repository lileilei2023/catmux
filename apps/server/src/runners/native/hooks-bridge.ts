import fs from 'node:fs';
import path from 'node:path';
import type {
  ClaudeHookPayload,
  RunnerCallbacks,
  SubagentEventPayload,
  SystemEventPayload,
} from '@relay/shared';

export const RELAY_CLAUDE_HOOK_EVENTS = [
  'Notification',
  'PermissionRequest',
  'SubagentStart',
  'SubagentStop',
  'Stop',
] as const;

export type RelayClaudeHookEventName = (typeof RELAY_CLAUDE_HOOK_EVENTS)[number];

export interface ClaudeHookCommandEntry {
  type: 'command';
  command: string;
}

export interface ClaudeHookMatcherGroup {
  matcher?: string;
  hooks: ClaudeHookCommandEntry[];
}

export interface ClaudeHooksConfig {
  hooks: Record<RelayClaudeHookEventName, ClaudeHookMatcherGroup[]>;
}

export interface GenerateClaudeHooksOptions {
  hookUrl: string;
  hookToken: string;
}

export interface InstallHooksResult {
  filePath: string;
  updated: boolean;
}

export interface UninstallHooksResult {
  filePath: string;
  removed: boolean;
}

export interface HookBridgeState {
  activeSubagentIds: Set<string>;
  anonymousSubagents: number;
  activeSubagents: number;
}

export function createHookBridgeState(): HookBridgeState {
  return {
    activeSubagentIds: new Set<string>(),
    anonymousSubagents: 0,
    activeSubagents: 0,
  };
}

function escapeSingleQuotedShell(value: string): string {
  return value.replace(/'/g, "'\\''");
}

function formatShellUrl(url: string): string {
  if (/^[A-Za-z0-9:/.?&_=%-]+$/.test(url)) {
    return url;
  }
  return `'${escapeSingleQuotedShell(url)}'`;
}

const RELAY_HOOK_MARKER = 'X-Relay-Hook-Token:';

export function buildRelayHookCommand(options: GenerateClaudeHooksOptions): string {
  const safeToken = escapeSingleQuotedShell(options.hookToken);
  const safeUrl = formatShellUrl(options.hookUrl);
  // Mandatory --noproxy '*' --max-time 5 so loopback hook callbacks bypass HTTP proxies and never hang Claude.
  return `curl --noproxy '*' --max-time 5 -sS -X POST -H 'Content-Type: application/json' -H 'X-Relay-Hook-Token: ${safeToken}' --data-binary @- ${safeUrl} || true`;
}

export function isRelayHookCommand(command: unknown): boolean {
  return typeof command === 'string' && command.includes(RELAY_HOOK_MARKER);
}

/**
 * Generate an official Claude Code `hooks` configuration covering Notification,
 * PermissionRequest, SubagentStart, SubagentStop, and Stop.
 */
export function generateClaudeHooksConfig(
  options: GenerateClaudeHooksOptions,
): ClaudeHooksConfig {
  const command = buildRelayHookCommand(options);
  const hooks = {} as Record<RelayClaudeHookEventName, ClaudeHookMatcherGroup[]>;

  for (const eventName of RELAY_CLAUDE_HOOK_EVENTS) {
    hooks[eventName] = [
      {
        hooks: [
          {
            type: 'command',
            command,
          },
        ],
      },
    ];
  }

  return { hooks };
}

function readSettingsLocalJson(filePath: string): Record<string, unknown> {
  if (!fs.existsSync(filePath)) return {};
  const raw = fs.readFileSync(filePath, 'utf8').trim();
  if (!raw) return {};
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Invalid JSON object in ${filePath}`);
  }
  return parsed as Record<string, unknown>;
}

function stripRelayEntriesFromGroupList(groups: unknown): {
  cleaned: unknown[];
  removedAny: boolean;
} {
  if (!Array.isArray(groups)) {
    return { cleaned: [], removedAny: false };
  }

  const cleaned: unknown[] = [];
  let removedAny = false;

  for (const group of groups) {
    if (!group || typeof group !== 'object' || Array.isArray(group)) {
      cleaned.push(group);
      continue;
    }
    const groupObj = group as Record<string, unknown>;
    if (!Array.isArray(groupObj.hooks)) {
      cleaned.push(group);
      continue;
    }
    const remainingHooks = groupObj.hooks.filter((entry) => {
      if (
        entry &&
        typeof entry === 'object' &&
        !Array.isArray(entry) &&
        isRelayHookCommand((entry as Record<string, unknown>).command)
      ) {
        removedAny = true;
        return false;
      }
      return true;
    });
    if (remainingHooks.length > 0) {
      cleaned.push({ ...groupObj, hooks: remainingHooks });
    }
  }

  return { cleaned, removedAny };
}

/**
 * Idempotently merge Relay's official Claude hooks into `<projectCwd>/.claude/settings.local.json`
 * while preserving all existing user settings and custom hooks.
 */
export function installProjectClaudeHooks(
  projectCwd: string,
  options: GenerateClaudeHooksOptions,
): InstallHooksResult {
  const claudeDir = path.join(projectCwd, '.claude');
  const filePath = path.join(claudeDir, 'settings.local.json');
  fs.mkdirSync(claudeDir, { recursive: true });

  const existing = readSettingsLocalJson(filePath);
  const existingHooks =
    existing.hooks && typeof existing.hooks === 'object' && !Array.isArray(existing.hooks)
      ? ({ ...(existing.hooks as Record<string, unknown>) } as Record<string, unknown>)
      : {};

  const generated = generateClaudeHooksConfig(options).hooks;

  for (const eventName of RELAY_CLAUDE_HOOK_EVENTS) {
    const { cleaned } = stripRelayEntriesFromGroupList(existingHooks[eventName]);
    existingHooks[eventName] = [...cleaned, ...generated[eventName]];
  }

  const merged: Record<string, unknown> = {
    ...existing,
    hooks: existingHooks,
  };

  fs.writeFileSync(filePath, `${JSON.stringify(merged, null, 2)}\n`, 'utf8');
  return { filePath, updated: true };
}

/**
 * Idempotently remove only Relay-managed hooks from `<projectCwd>/.claude/settings.local.json`,
 * preserving all user settings and non-Relay hooks.
 */
export function uninstallProjectClaudeHooks(projectCwd: string): UninstallHooksResult {
  const filePath = path.join(projectCwd, '.claude', 'settings.local.json');
  if (!fs.existsSync(filePath)) {
    return { filePath, removed: false };
  }

  const existing = readSettingsLocalJson(filePath);
  if (!existing.hooks || typeof existing.hooks !== 'object' || Array.isArray(existing.hooks)) {
    return { filePath, removed: false };
  }

  const hooksObj = { ...(existing.hooks as Record<string, unknown>) };
  let removed = false;

  for (const key of Object.keys(hooksObj)) {
    const { cleaned, removedAny } = stripRelayEntriesFromGroupList(hooksObj[key]);
    if (removedAny) {
      removed = true;
      if (cleaned.length === 0) {
        delete hooksObj[key];
      } else {
        hooksObj[key] = cleaned;
      }
    }
  }

  if (!removed) {
    return { filePath, removed: false };
  }

  const nextSettings: Record<string, unknown> = { ...existing };
  if (Object.keys(hooksObj).length === 0) {
    delete nextSettings.hooks;
  } else {
    nextSettings.hooks = hooksObj;
  }

  fs.writeFileSync(filePath, `${JSON.stringify(nextSettings, null, 2)}\n`, 'utf8');
  return { filePath, removed: true };
}

const INFO_ONLY_NOTIFICATION_TYPES = new Set(['info', 'status', 'auth_success', 'progress']);

/**
 * Route an official Claude Code Hook payload into RunnerCallbacks and maintain subagent count.
 */
export function handleClaudeHookEvent(
  sessionId: string,
  payload: ClaudeHookPayload,
  callbacks: RunnerCallbacks,
  state: HookBridgeState,
): void {
  const now = Date.now();
  const eventName = payload.hook_event_name;

  switch (eventName) {
    case 'PermissionRequest': {
      const toolName = typeof payload.tool_name === 'string' ? payload.tool_name : undefined;
      const title = toolName
        ? `请求权限：${toolName}`
        : typeof payload.title === 'string' && payload.title
          ? payload.title
          : 'Claude 请求操作权限';

      void Promise.resolve(
        callbacks.onNeedsYou({
          sessionId,
          kind: 'permission',
          title,
          payload: {
            hookEvent: 'PermissionRequest',
            toolName,
            toolInput: payload.tool_input ?? {},
            message: payload.message ?? '',
            claudeSessionId: payload.session_id,
          },
        }),
      ).catch(() => {});

      callbacks.onStatus('needs_you', title);

      const sysPayload: SystemEventPayload = {
        level: 'warn',
        message: title,
        code: 'claude_permission_request',
        meta: {
          toolName,
          claudeSessionId: payload.session_id,
        },
      };
      callbacks.onEvent({
        kind: 'system',
        payload: sysPayload as unknown as Record<string, unknown>,
        createdAt: now,
      });
      return;
    }

    case 'Notification': {
      const notifType =
        typeof payload.notification_type === 'string' ? payload.notification_type : undefined;
      const title =
        typeof payload.title === 'string' && payload.title
          ? payload.title
          : 'Claude 等待你的输入';
      const message = typeof payload.message === 'string' ? payload.message : '';

      if (notifType && INFO_ONLY_NOTIFICATION_TYPES.has(notifType)) {
        const sysPayload: SystemEventPayload = {
          level: 'info',
          message: message || title,
          code: 'claude_notification',
          meta: {
            notificationType: notifType,
            claudeSessionId: payload.session_id,
          },
        };
        callbacks.onEvent({
          kind: 'system',
          payload: sysPayload as unknown as Record<string, unknown>,
          createdAt: now,
        });
        return;
      }

      const kind = notifType === 'permission_prompt' ? 'permission' : 'question';
      void Promise.resolve(
        callbacks.onNeedsYou({
          sessionId,
          kind,
          title: message ? `${title}: ${message.slice(0, 80)}` : title,
          payload: {
            hookEvent: 'Notification',
            notificationType: notifType,
            title,
            message,
            claudeSessionId: payload.session_id,
          },
        }),
      ).catch(() => {});

      callbacks.onStatus('needs_you', message || title);

      const sysPayload: SystemEventPayload = {
        level: 'info',
        message: message || title,
        code: 'claude_notification',
        meta: {
          notificationType: notifType,
          claudeSessionId: payload.session_id,
        },
      };
      callbacks.onEvent({
        kind: 'system',
        payload: sysPayload as unknown as Record<string, unknown>,
        createdAt: now,
      });
      return;
    }

    case 'SubagentStart': {
      const agentId = typeof payload.agent_id === 'string' && payload.agent_id ? payload.agent_id : undefined;
      const agentType =
        typeof payload.agent_type === 'string' && payload.agent_type ? payload.agent_type : undefined;

      if (agentId) {
        state.activeSubagentIds.add(agentId);
      } else {
        state.anonymousSubagents += 1;
      }
      state.activeSubagents = state.activeSubagentIds.size + state.anonymousSubagents;

      callbacks.onSubagentCount?.(state.activeSubagents);

      const subPayload: SubagentEventPayload = {
        agentId,
        agentType,
        description: typeof payload.message === 'string' ? payload.message : undefined,
        state: 'started',
      };
      callbacks.onEvent({
        kind: 'subagent',
        payload: subPayload as unknown as Record<string, unknown>,
        createdAt: now,
      });
      return;
    }

    case 'SubagentStop': {
      const agentId = typeof payload.agent_id === 'string' && payload.agent_id ? payload.agent_id : undefined;
      const agentType =
        typeof payload.agent_type === 'string' && payload.agent_type ? payload.agent_type : undefined;

      if (agentId && state.activeSubagentIds.has(agentId)) {
        state.activeSubagentIds.delete(agentId);
      } else if (state.anonymousSubagents > 0) {
        state.anonymousSubagents -= 1;
      } else if (!agentId && state.activeSubagentIds.size > 0) {
        const first = state.activeSubagentIds.values().next().value;
        if (first !== undefined) {
          state.activeSubagentIds.delete(first);
        }
      }
      state.activeSubagents = state.activeSubagentIds.size + state.anonymousSubagents;

      callbacks.onSubagentCount?.(state.activeSubagents);

      const subPayload: SubagentEventPayload = {
        agentId,
        agentType,
        state: 'completed',
        summary: typeof payload.message === 'string' ? payload.message : undefined,
      };
      callbacks.onEvent({
        kind: 'subagent',
        payload: subPayload as unknown as Record<string, unknown>,
        createdAt: now,
      });
      return;
    }

    case 'Stop': {
      callbacks.onStatus('idle', 'claude_stop');
      const sysPayload: SystemEventPayload = {
        level: 'info',
        message: 'Claude 本轮执行已结束',
        code: 'claude_stop',
        meta: {
          claudeSessionId: payload.session_id,
          stopHookActive: payload.stop_hook_active,
        },
      };
      callbacks.onEvent({
        kind: 'system',
        payload: sysPayload as unknown as Record<string, unknown>,
        createdAt: now,
      });
      return;
    }

    default: {
      const sysPayload: SystemEventPayload = {
        level: 'info',
        message: `Claude Hook: ${eventName}`,
        code: 'claude_hook',
        meta: {
          hookEvent: eventName,
          claudeSessionId: payload.session_id,
        },
      };
      callbacks.onEvent({
        kind: 'system',
        payload: sysPayload as unknown as Record<string, unknown>,
        createdAt: now,
      });
    }
  }
}
