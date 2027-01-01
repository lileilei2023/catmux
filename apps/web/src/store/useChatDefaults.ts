import { useSyncExternalStore } from 'react';
import { AGENT_ORDER, getDefaultModelForAgent, normalizeEffort, type ModelEffortValue } from '../components/ModelEffortPicker';
import { getPermissionOptionsForAgent, type AgentCli, type EffortLevel, type PermissionMode } from '@relay/shared';

const MODEL_KEY = 'relay:new-chat-model';
/** The last choice for each agent; the key above has the last one of all. */
const AGENT_MODELS_KEY = 'relay:new-chat-models';
const PERMISSION_KEY = 'relay:new-chat-permission';
type PreferenceStorage = Pick<Storage, 'getItem' | 'setItem'>;
const isPermission = (value: unknown): value is PermissionMode =>
  AGENT_ORDER.some(agent => getPermissionOptionsForAgent(agent).some(option => option.mode === value));

function validModel(value: ModelEffortValue | null | undefined): ModelEffortValue | null {
  if (!value || !AGENT_ORDER.includes(value.agentCli) || typeof value.model !== 'string' ||
      /[\x00-\x1f\x7f]/.test(value.model) || typeof value.fastMode !== 'boolean') return null;
  return { agentCli: value.agentCli, model: value.model.trim(), effort: normalizeEffort(value.effort as EffortLevel), fastMode: value.fastMode };
}

/** Existing sessions are never consulted or changed by these creation defaults. */
export function readChatModel(storage?: PreferenceStorage): ModelEffortValue | null {
  try { return validModel(JSON.parse(storage?.getItem(MODEL_KEY) ?? 'null') as ModelEffortValue | null); } catch { return null; }
}

/** What was last picked for this agent, also when another one was picked since. */
export function readAgentModel(agent: AgentCli, storage?: PreferenceStorage): ModelEffortValue {
  const last = readChatModel(storage);
  if (last?.agentCli === agent) return last;
  let own: ModelEffortValue | null = null;
  try { own = validModel((JSON.parse(storage?.getItem(AGENT_MODELS_KEY) ?? 'null') as Record<string, ModelEffortValue> | null)?.[agent]); } catch { /* nothing usable */ }
  return own?.agentCli === agent ? own : { agentCli: agent, model: getDefaultModelForAgent(agent), effort: 'default', fastMode: false };
}

export function writeChatModel(value: ModelEffortValue, storage?: PreferenceStorage): void {
  try {
    storage?.setItem(MODEL_KEY, JSON.stringify(value));
    let all: object = {};
    try { all = JSON.parse(storage?.getItem(AGENT_MODELS_KEY) ?? '{}') as object ?? {}; } catch { /* start over */ }
    storage?.setItem(AGENT_MODELS_KEY, JSON.stringify({ ...all, [value.agentCli]: value }));
  } catch { /* keep it for this page */ }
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
  const modelFor = (agentCli: AgentCli) => (savedModel?.agentCli === agentCli ? savedModel : readAgentModel(agentCli, localStorage()));
  return { model, modelFor, setModel, permissionFor: (agentCli: AgentCli) => chatPermissionFor(agentCli, savedPermission), setPermission };
}
