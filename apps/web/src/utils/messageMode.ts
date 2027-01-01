import type { FlowMode } from '@relay/shared';

/** '' is what the project does by itself: split when something is to be built, or just an ordinary chat. */
export type MessageMode = '' | 'train' | 'direct' | 'plain';

export interface MessageModeOption { mode: MessageMode; label: string; hint: string }

const TRAIN: MessageModeOption = { mode: 'train', label: '按需求做完并发布', hint: '把消息拆成需求，逐项做完、检查，再按流水线合并和发布' };

/** `splits`: the project's work ends in a pull request, so requirements are split without asking. */
export function messageModes(splits: boolean): MessageModeOption[] {
  return splits ? [
    { mode: '', label: '自动拆需求', hint: '提问就直接回答；要改代码时先拆成需求，再到独立工作树里做' },
    TRAIN,
    { mode: 'direct', label: '直接做', hint: '不拆需求、不走流水线，在当前目录一口气改完；没有独立工作树和自动检查' },
    { mode: 'plain', label: '只聊天', hint: '照常回答，不拆需求，也不登记' },
  ] : [
    { mode: '', label: '普通对话', hint: '照常回答，要改代码就在当前目录直接改，不拆需求' },
    TRAIN,
  ];
}

/** What the server is told; it decides whether Claude still needs the explanation. */
export function flowOf(mode: MessageMode, splits: boolean): FlowMode {
  return mode === 'train' || mode === 'direct' ? mode : mode === '' && splits ? 'auto' : 'plain';
}

const KEY = 'relay_message_modes';
const KEPT = 300;
type Store = Pick<Storage, 'getItem' | 'setItem'>;
const browser = (): Store | null => { try { return window.localStorage; } catch { return null; } };

/** Per chat, newest last. */
function readAll(store: Store | null): Array<[string, MessageMode]> {
  try {
    const saved: unknown = JSON.parse(store?.getItem(KEY) ?? '[]');
    return Array.isArray(saved) ? saved.filter((x): x is [string, MessageMode] => Array.isArray(x) && typeof x[0] === 'string' && ['train', 'direct', 'plain'].includes(x[1])) : [];
  } catch { return []; }
}

export function loadMessageMode(chat: string, store = browser()): MessageMode {
  return readAll(store).find(([id]) => id === chat)?.[1] ?? '';
}

export function saveMessageMode(chat: string, mode: MessageMode, store = browser()): void {
  const others = readAll(store).filter(([id]) => id !== chat);
  try { store?.setItem(KEY, JSON.stringify([...others, ...(mode ? [[chat, mode]] : [])].slice(-KEPT))); } catch { /* only until the page is left */ }
}
