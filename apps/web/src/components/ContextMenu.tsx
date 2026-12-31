import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
} from 'react';
import { createPortal } from 'react-dom';
import { Icon } from './Icon';
import type { IconName } from './icons';

export type ContextMenuEntry =
  | {
      type: 'separator';
      id?: string;
    }
  | {
      type: 'label';
      id?: string;
      label: string;
    }
  | {
      type?: 'item';
      id: string;
      label: string;
      icon?: IconName;
      shortcut?: string;
      hint?: string;
      danger?: boolean;
      disabled?: boolean;
      checked?: boolean;
      onSelect: () => void | Promise<void>;
    };

export interface ContextMenuState {
  x: number;
  y: number;
  title?: string;
  items: ContextMenuEntry[];
}

type ActionMenuItem = Extract<ContextMenuEntry, { onSelect: () => void | Promise<void> }>;

function isActionItem(entry: ContextMenuEntry): entry is ActionMenuItem {
  return entry.type !== 'separator' && entry.type !== 'label';
}

export function useContextMenu(): {
  menu: ContextMenuState | null;
  openMenu: (e: ReactMouseEvent, items: ContextMenuEntry[], title?: string) => void;
  openMenuAt: (x: number, y: number, items: ContextMenuEntry[], title?: string) => void;
  closeMenu: () => void;
} {
  const [menu, setMenu] = useState<ContextMenuState | null>(null);

  const openMenu = useCallback(
    (e: ReactMouseEvent, items: ContextMenuEntry[], title?: string) => {
      e.preventDefault();
      e.stopPropagation();
      setMenu({
        x: e.clientX,
        y: e.clientY,
        title,
        items,
      });
    },
    [],
  );

  const openMenuAt = useCallback(
    (x: number, y: number, items: ContextMenuEntry[], title?: string) => {
      setMenu({ x, y, title, items });
    },
    [],
  );

  const closeMenu = useCallback(() => {
    setMenu(null);
  }, []);

  return { menu, openMenu, openMenuAt, closeMenu };
}

export function ContextMenu({
  menu,
  onClose,
  className,
}: {
  className?: string;
  menu: ContextMenuState | null;
  onClose: () => void;
}): JSX.Element | null {
  const menuRef = useRef<HTMLDivElement | null>(null);
  const [pos, setPos] = useState<{ left: number; top: number }>({
    left: menu?.x ?? 0,
    top: menu?.y ?? 0,
  });
  const [focusedIndex, setFocusedIndex] = useState<number>(-1);

  const enabledItems = useMemo(() => {
    if (!menu) return [] as ActionMenuItem[];
    return menu.items.filter((entry): entry is ActionMenuItem => isActionItem(entry) && !entry.disabled);
  }, [menu]);

  useEffect(() => {
    setFocusedIndex(-1);
    if (menu) {
      setPos({ left: menu.x, top: menu.y });
    }
  }, [menu]);

  useLayoutEffect(() => {
    if (!menu || !menuRef.current) return;
    const rect = menuRef.current.getBoundingClientRect();
    const pad = 8;
    const vw = window.innerWidth;
    const vh = window.innerHeight;

    let left = menu.x;
    let top = menu.y;

    if (left + rect.width > vw - pad) {
      left = Math.max(pad, vw - rect.width - pad);
    }
    if (top + rect.height > vh - pad) {
      top = Math.max(pad, vh - rect.height - pad);
    }
    if (left < pad) left = pad;
    if (top < pad) top = pad;

    setPos({ left, top });
  }, [menu]);

  const handleSelect = useCallback(
    (item: ActionMenuItem) => {
      if (item.disabled) return;
      onClose();
      void Promise.resolve(item.onSelect()).catch(() => {});
    },
    [onClose],
  );

  useEffect(() => {
    if (!menu) return;

    const onMouseDown = (e: MouseEvent) => {
      if (menuRef.current && menuRef.current.contains(e.target as Node)) return;
      onClose();
    };

    const onContextMenu = (e: MouseEvent) => {
      if (menuRef.current && menuRef.current.contains(e.target as Node)) {
        e.preventDefault();
        return;
      }
      onClose();
    };

    const onResize = () => {
      onClose();
    };

    const onScroll = (e: Event) => {
      if (e.target instanceof Node && menuRef.current?.contains(e.target)) return;
      onClose();
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onClose();
        return;
      }
      if (enabledItems.length === 0) return;

      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setFocusedIndex((prev) => (prev < 0 ? 0 : (prev + 1) % enabledItems.length));
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        setFocusedIndex((prev) =>
          prev < 0 ? enabledItems.length - 1 : (prev - 1 + enabledItems.length) % enabledItems.length,
        );
      } else if (e.key === 'Home') {
        e.preventDefault();
        setFocusedIndex(0);
      } else if (e.key === 'End') {
        e.preventDefault();
        setFocusedIndex(enabledItems.length - 1);
      } else if (e.key === 'Enter') {
        if (focusedIndex >= 0 && focusedIndex < enabledItems.length) {
          e.preventDefault();
          handleSelect(enabledItems[focusedIndex]);
        }
      }
    };

    document.addEventListener('mousedown', onMouseDown, true);
    window.addEventListener('contextmenu', onContextMenu);
    window.addEventListener('resize', onResize);
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('keydown', onKeyDown, true);

    return () => {
      document.removeEventListener('mousedown', onMouseDown, true);
      window.removeEventListener('contextmenu', onContextMenu);
      window.removeEventListener('resize', onResize);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [menu, onClose, enabledItems, focusedIndex, handleSelect]);

  if (!menu || typeof document === 'undefined') return null;

  const focusedItemId =
    focusedIndex >= 0 && focusedIndex < enabledItems.length ? enabledItems[focusedIndex].id : null;

  return createPortal(
    <div
      ref={menuRef}
      className={`ctx-menu${className ? ` ${className}` : ''}`}
      role="menu"
      aria-label={menu.title || '上下文菜单'}
      style={{
        position: 'fixed',
        left: pos.left,
        top: pos.top,
        zIndex: 1200,
      }}
      onContextMenu={(e) => e.preventDefault()}
    >
      {menu.title && <div className="ctx-menu-head">{menu.title}</div>}
      {menu.items.map((entry, idx) => {
        if (entry.type === 'separator') {
          return <div key={entry.id ?? `sep-${idx}`} className="ctx-menu-sep" role="separator" />;
        }
        if (entry.type === 'label') {
          return (
            <div key={entry.id ?? `lbl-${idx}`} className="ctx-menu-label" role="presentation">
              {entry.label}
            </div>
          );
        }

        const isFocused = !entry.disabled && focusedItemId === entry.id;
        const enabledIdx = entry.disabled
          ? -1
          : enabledItems.findIndex((item) => item.id === entry.id);

        return (
          <button
            key={entry.id}
            type="button"
            role="menuitem"
            aria-disabled={entry.disabled || undefined}
            disabled={entry.disabled}
            className={[
              'ctx-menu-item',
              entry.danger ? 'danger' : '',
              entry.disabled ? 'disabled' : '',
              entry.checked ? 'checked' : '',
              isFocused ? 'focused' : '',
            ]
              .filter(Boolean)
              .join(' ')}
            onMouseEnter={() => {
              if (!entry.disabled && enabledIdx >= 0) {
                setFocusedIndex(enabledIdx);
              }
            }}
            onClick={() => handleSelect(entry)}
          >
            {entry.icon && (
              <span className="ctx-menu-icon">
                <Icon name={entry.icon} size={14} />
              </span>
            )}
            <span className="ctx-menu-text">
              <span>{entry.label}</span>
              {entry.hint && <span className="ctx-menu-hint">{entry.hint}</span>}
            </span>
            {entry.shortcut && <span className="ctx-menu-shortcut">{entry.shortcut}</span>}
            {entry.checked && (
              <span className="ctx-menu-check">
                <Icon name="Check" size={13} />
              </span>
            )}
          </button>
        );
      })}
    </div>,
    document.body,
  );
}
