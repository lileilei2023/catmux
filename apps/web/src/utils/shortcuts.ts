// Every keyboard shortcut of the app: what it is called, which keys it takes and how they are written.

export type ShortcutId = 'search' | 'files' | 'chat' | 'terminal' | 'close' | 'prev' | 'next' | 'left' | 'right' | 'help';

/** `mod` is Cmd on a Mac and Ctrl elsewhere; `ctrl` is Ctrl everywhere. */
interface Shortcut { label: string; key: string; mod?: true; ctrl?: true; alt?: true }

export const SHORTCUTS: Record<ShortcutId, Shortcut> = {
  search: { label: '搜索对话、文件和页面', key: 'k', mod: true },
  files: { label: '打开文件', key: 'p', mod: true },
  chat: { label: '新建对话', key: 'n', mod: true },
  terminal: { label: '新开终端', key: '`', ctrl: true },
  close: { label: '关闭当前标签', key: 'w', alt: true },
  prev: { label: '上一个标签', key: 'ArrowLeft', mod: true, alt: true },
  next: { label: '下一个标签', key: 'ArrowRight', mod: true, alt: true },
  left: { label: '显示或隐藏左侧栏', key: 'b', mod: true },
  right: { label: '显示或隐藏右侧栏', key: 'b', mod: true, alt: true },
  help: { label: '键盘快捷键', key: '?' },
};

export const onMac = typeof navigator !== 'undefined' && /mac|iphone|ipad/i.test(navigator.platform ?? '');

const NAMES: Record<string, string> = { ArrowLeft: '←', ArrowRight: '→' };

/** One text per key. */
export function shortcutKeys(id: ShortcutId, mac = onMac): string[] {
  const { key, mod, ctrl, alt } = SHORTCUTS[id];
  const name = NAMES[key] ?? key.toUpperCase();
  return mac ? [ctrl && '⌃', alt && '⌥', mod && '⌘', name].filter((x): x is string => Boolean(x))
    : [(mod || ctrl) && 'Ctrl', alt && 'Alt', name].filter((x): x is string => Boolean(x));
}
export const shortcutText = (id: ShortcutId, mac = onMac) => shortcutKeys(id, mac).join(mac ? '' : '+');

type Press = Pick<KeyboardEvent, 'key' | 'code' | 'metaKey' | 'ctrlKey' | 'altKey' | 'isComposing' | 'keyCode'> &
  { target: unknown; getModifierState?: (key: string) => boolean };

const inside = (target: unknown, selector: string) => Boolean((target as Element | null)?.closest?.(selector));

/** Alt makes another letter of a key on a Mac, and a Chinese keyboard may say nothing useful: then its place counts. */
function keyOf({ key, code }: Press): string {
  if (/^[a-z`]$/i.test(key)) return key.toLowerCase();
  if (/^Key[A-Z]$/.test(code)) return code.slice(3).toLowerCase();
  return code === 'Backquote' ? '`' : key;
}

/** The shortcut that was pressed; null for a key that belongs to a terminal, an input method or a text. */
export function shortcutOf(e: Press, mac = onMac): ShortcutId | null {
  if (e.isComposing || e.keyCode === 229 || inside(e.target, '.xterm') || e.getModifierState?.('AltGraph')) return null;
  if (e.key === '?' && !e.metaKey && !e.ctrlKey && !e.altKey) {
    return inside(e.target, 'input, textarea, select, [contenteditable]:not([contenteditable="false"])') ? null : 'help';
  }
  const key = keyOf(e);
  for (const [id, want] of Object.entries(SHORTCUTS) as [ShortcutId, Shortcut][]) {
    const ctrl = Boolean(want.ctrl || (!mac && want.mod));
    if (id !== 'help' && want.key === key && e.metaKey === Boolean(mac && want.mod) && e.ctrlKey === ctrl && e.altKey === Boolean(want.alt)) return id;
  }
  return null;
}
