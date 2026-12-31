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

export interface RemoveHooksResult {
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

/** Marks the hook commands that earlier versions wrote into projects. */
const RELAY_HOOK_MARKER = 'X-Relay-Hook-Token:';

export function isRelayHookCommand(command: unknown): boolean {
  return typeof command === 'string' && command.includes(RELAY_HOOK_MARKER);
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

/** A settings file without Relay's hooks, or null when it has none. Keeps the file's indentation. */
export function withoutRelayHooks(raw: string): string | null {
  const parsed: unknown = raw.trim() ? JSON.parse(raw) : null;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const settings = parsed as Record<string, unknown>;
  if (!settings.hooks || typeof settings.hooks !== 'object' || Array.isArray(settings.hooks)) return null;

  const hooks = { ...(settings.hooks as Record<string, unknown>) };
  let removed = false;
  for (const key of Object.keys(hooks)) {
    const { cleaned, removedAny } = stripRelayEntriesFromGroupList(hooks[key]);
    if (!removedAny) continue;
    removed = true;
    if (cleaned.length) hooks[key] = cleaned;
    else delete hooks[key];
  }
  if (!removed) return null;
  if (Object.keys(hooks).length) settings.hooks = hooks;
  else delete settings.hooks;
  const indent = /\n([ \t]+)"/.exec(raw)?.[1] ?? (raw.trim().includes('\n') ? 2 : 0);
  return JSON.stringify(settings, null, indent) + (/\n$/.test(raw) ? '\n' : '');
}

/** Removes the hooks Relay used to write into `<project>/.claude/settings.local.json`; the rest stays. */
export function removeProjectClaudeHooks(projectCwd: string): RemoveHooksResult {
  const filePath = path.join(projectCwd, '.claude', 'settings.local.json');
  if (!fs.existsSync(filePath)) return { filePath, removed: false };
  const next = withoutRelayHooks(fs.readFileSync(filePath, 'utf8'));
  if (next === null) return { filePath, removed: false };
  fs.writeFileSync(filePath, next, 'utf8');
  return { filePath, removed: true };
}

const INFO_ONLY_NOTIFICATION_TYPES = new Set(['info', 'status', 'auth_success', 'progress']);
/** Claude finished a while ago and nobody wrote: the chat is idle, not waiting for a decision. */
const IDLE_NOTIFICATION = 'idle_prompt';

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
            // Set when a subagent asks; the chat itself may be idle.
            agentId: payload.agent_id,
            agentType: payload.agent_type,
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
      if (notifType === IDLE_NOTIFICATION) return;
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
      // Claude's own helper, such as the one that suggests the next message: it never started, and has no type.
      if (agentId && !agentType && !state.activeSubagentIds.has(agentId)) return;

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
