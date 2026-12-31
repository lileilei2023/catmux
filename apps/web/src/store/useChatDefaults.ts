import { useSyncExternalStore } from 'react';
import { AGENT_ORDER, getDefaultModelForAgent, normalizeEffort, type ModelEffortValue } from '../components/ModelEffortPicker';
import { getPermissionOptionsForAgent, type AgentCli, type EffortLevel, type PermissionMode } from '@relay/shared';

const MODEL_KEY = 'relay:new-chat-model';
const PERMISSION_KEY = 'relay:new-chat-permission';
type PreferenceStorage = Pick<Storage, 'getItem' | 'setItem'>;
const isPermission = (value: unknown): value is PermissionMode =>
  AGENT_ORDER.some(agent => getPermissionOptionsForAgent(agent).some(option => option.mode === value));

/** Existing sessions are never consulted or changed by these creation defaults. */
export function readChatModel(storage?: PreferenceStorage): ModelEffortValue | null {
  try {
    const value = JSON.parse(storage?.getItem(MODEL_KEY) ?? 'null') as ModelEffortValue | null;
    if (!value || !AGENT_ORDER.includes(value.agentCli) || typeof value.model !== 'string' ||
        /[\x00-\x1f\x7f]/.test(value.model) || typeof value.fastMode !== 'boolean') return null;
    return { agentCli: value.agentCli, model: value.model.trim(), effort: normalizeEffort(value.effort as EffortLevel), fastMode: value.fastMode };
  } catch { return null; }
}

export function writeChatModel(value: ModelEffortValue, storage?: PreferenceStorage): void {
  try { storage?.setItem(MODEL_KEY, JSON.stringify(value)); } catch { /* keep it for this page */ }
}

/** An incompatible preference always means ask, never the next higher mode. */
export function chatPermissionFor(agent: AgentCli, saved: PermissionMode): PermissionMode {
  return getPermissionOptionsForAgent(agent).some(option => option.mode === saved) ? saved : 'ask';
}

export function readChatPermission(storage?: PreferenceStorage): PermissionMode {
  try {
    const mode = storage?.getItem(PERMISSION_KEY);
    return isPermission(mode) ? mode : 'ask';
  } catch { return 'ask'; }
}

export function writeChatPermission(value: PermissionMode, storage?: PreferenceStorage): void {
  try { storage?.setItem(PERMISSION_KEY, value); } catch { /* keep it for this page */ }
}

function localStorage(): PreferenceStorage | undefined {
  try { return typeof window === 'undefined' ? undefined : window.localStorage; } catch { return undefined; }
}

let modelChoice = readChatModel(localStorage());
let permissionChoice = readChatPermission(localStorage());
const listeners = new Set<() => void>();
const subscribe = (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; };
const publish = () => listeners.forEach(fn => fn());

if (typeof window !== 'undefined') {
  window.addEventListener('storage', event => {
    if (event.key !== MODEL_KEY && event.key !== PERMISSION_KEY && event.key !== null) return;
    if (event.key === MODEL_KEY || event.key === null) modelChoice = readChatModel(localStorage());
    if (event.key === PERMISSION_KEY || event.key === null) permissionChoice = readChatPermission(localStorage());
    publish();
  });
}

/** Hosts supply the initial default only until the user fixes a choice. */
export function useChatDefaults(agent: AgentCli) {
  const savedModel = useSyncExternalStore(subscribe, () => modelChoice, () => null);
  const savedPermission = useSyncExternalStore(subscribe, () => permissionChoice, () => 'ask' as const);
  const model: ModelEffortValue = savedModel ?? { agentCli: agent, model: getDefaultModelForAgent(agent), effort: 'default', fastMode: false };
  function setModel(next: ModelEffortValue) {
    modelChoice = next;
    writeChatModel(next, localStorage());
    publish();
  }
  function setPermission(agentCli: AgentCli, value: PermissionMode) {
    if (chatPermissionFor(agentCli, value) !== value) return;
    permissionChoice = value;
    writeChatPermission(value, localStorage());
    publish();
  }
  return { model, setModel, permissionFor: (agentCli: AgentCli) => chatPermissionFor(agentCli, savedPermission), setPermission };
}
