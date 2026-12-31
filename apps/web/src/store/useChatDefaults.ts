import { useSyncExternalStore } from 'react';
import { AGENT_ORDER, getDefaultModelForAgent, normalizeEffort, type ModelEffortValue } from '../components/ModelEffortPicker';
import type { AgentCli, EffortLevel } from '@relay/shared';

const MODEL_KEY = 'relay:new-chat-model';
type PreferenceStorage = Pick<Storage, 'getItem' | 'setItem'>;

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

function localStorage(): PreferenceStorage | undefined {
  try { return typeof window === 'undefined' ? undefined : window.localStorage; } catch { return undefined; }
}

let modelChoice = readChatModel(localStorage());
const listeners = new Set<() => void>();
const subscribe = (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; };
const publish = () => listeners.forEach(fn => fn());

if (typeof window !== 'undefined') {
  window.addEventListener('storage', event => {
    if (event.key !== MODEL_KEY && event.key !== null) return;
    modelChoice = readChatModel(localStorage());
    publish();
  });
}

/** Hosts supply the initial default only until the user fixes a choice. */
export function useChatDefaults(agent: AgentCli) {
  const savedModel = useSyncExternalStore(subscribe, () => modelChoice, () => null);
  const model: ModelEffortValue = savedModel ?? { agentCli: agent, model: getDefaultModelForAgent(agent), effort: 'default', fastMode: false };
  function setModel(next: ModelEffortValue) {
    modelChoice = next;
    writeChatModel(next, localStorage());
    publish();
  }
  return { model, setModel };
}
