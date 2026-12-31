import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';
import {
  getPermissionOptionsForAgent,
  normalizePermissionModeForAgent,
  type AgentCli,
  type PermissionMode,
} from '@relay/shared';
import { Icon } from './Icon';
import type { IconName } from './icons';

export interface PermissionPickerProps {
  agentCli: AgentCli;
  value: PermissionMode;
  onChange: (next: PermissionMode) => void;
  align?: 'up' | 'down';
  compact?: boolean;
  fullWidth?: boolean;
  disabled?: boolean;
  triggerClassName?: string;
}

const AGENT_DISPLAY_LABELS: Record<AgentCli, string> = {
  claude: 'Claude Code',
  codex: 'Codex',
  agy: 'Antigravity',
  custom: '自定义 CLI',
};

export function getPermissionIcon(mode: PermissionMode): IconName {
  switch (mode) {
    case 'ask':
      return 'Hand';
    case 'accept_edits':
      return 'FilePenLine';
    case 'auto':
      return 'ShieldCheck';
    case 'full_access':
      return 'ShieldAlert';
    default:
      return 'Hand';
  }
}

export function getPermissionLabel(agentCli: AgentCli, mode?: PermissionMode | null): string {
  const normalized = normalizePermissionModeForAgent(agentCli, mode);
  const options = getPermissionOptionsForAgent(agentCli);
  return options.find((opt) => opt.mode === normalized)?.label ?? '请求批准';
}

export function PermissionBadge({
  agentCli,
  mode,
  compact,
  className,
}: {
  agentCli?: AgentCli | null;
  mode?: PermissionMode | null;
  compact?: boolean;
  className?: string;
}): JSX.Element {
  const resolvedAgent: AgentCli = agentCli ?? 'claude';
  const normalized = normalizePermissionModeForAgent(resolvedAgent, mode);
  const label = getPermissionLabel(resolvedAgent, normalized);
  const icon = getPermissionIcon(normalized);
  const isDanger = normalized === 'full_access';

  return (
    <span
      className={[
        'perm-badge',
        compact ? 'compact' : '',
        isDanger ? 'is-danger' : '',
        className ?? '',
      ]
        .filter(Boolean)
        .join(' ')}
      title={`${AGENT_DISPLAY_LABELS[resolvedAgent]} · ${label}`}
    >
      <Icon name={icon} size={compact ? 11 : 12} />
      <span>{label}</span>
    </span>
  );
}

export function PermissionPicker({
  agentCli,
  value,
  onChange,
  align = 'up',
  compact = false,
  fullWidth = false,
  disabled = false,
  triggerClassName,
}: PermissionPickerProps): JSX.Element {
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const [open, setOpen] = useState(false);
  const [focusedIndex, setFocusedIndex] = useState<number>(-1);
  const [pos, setPos] = useState<{ left: number; top: number; minWidth: number }>({
    left: 0,
    top: 0,
    minWidth: 272,
  });

  const options = useMemo(() => getPermissionOptionsForAgent(agentCli), [agentCli]);
  const normalized = useMemo(
    () => normalizePermissionModeForAgent(agentCli, value),
    [agentCli, value],
  );
  const currentOption = useMemo(
    () => options.find((opt) => opt.mode === normalized) ?? options[0],
    [options, normalized],
  );
  const isDanger = normalized === 'full_access';
  const agentLabel = AGENT_DISPLAY_LABELS[agentCli] ?? 'Agent';

  const close = useCallback(() => {
    setOpen(false);
  }, []);

  const selectMode = useCallback(
    (mode: PermissionMode) => {
      if (disabled || !options.some(option => option.mode === mode)) return;
      onChange(mode);
      setOpen(false);
    },
    [disabled, onChange, options],
  );

  useEffect(() => {
    if (disabled && open) {
      setOpen(false);
    }
  }, [disabled, open]);

  useEffect(() => {
    if (!open) {
      setFocusedIndex(-1);
      return;
    }
    const idx = options.findIndex((opt) => opt.mode === normalized);
    setFocusedIndex(idx >= 0 ? idx : 0);
  }, [open, options, normalized]);

  useLayoutEffect(() => {
    if (!open || !triggerRef.current || !popoverRef.current) return;

    const updatePosition = () => {
      if (!triggerRef.current || !popoverRef.current) return;
      const tRect = triggerRef.current.getBoundingClientRect();
      const pRect = popoverRef.current.getBoundingClientRect();
      const pad = 8;
      const gap = 6;
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const minWidth = Math.max(272, Math.round(tRect.width));
      const popWidth = Math.max(pRect.width, minWidth);
      const popHeight = pRect.height;

      let left = tRect.left;
      if (left + popWidth > vw - pad) {
        left = Math.max(pad, vw - popWidth - pad);
      }
      if (left < pad) left = pad;

      let top: number;
      if (align === 'down') {
        top = tRect.bottom + gap;
        if (top + popHeight > vh - pad && tRect.top - gap - popHeight >= pad) {
          top = tRect.top - gap - popHeight;
        }
      } else {
        top = tRect.top - gap - popHeight;
        if (top < pad && tRect.bottom + gap + popHeight <= vh - pad) {
          top = tRect.bottom + gap;
        }
      }

      if (top + popHeight > vh - pad) {
        top = Math.max(pad, vh - popHeight - pad);
      }
      if (top < pad) top = pad;

      setPos({ left, top, minWidth });
    };

    updatePosition();
  }, [open, align, options]);

  useEffect(() => {
    if (!open) return;

    const onMouseDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (popoverRef.current?.contains(target)) return;
      if (triggerRef.current?.contains(target)) return;
      close();
    };

    const onResize = () => close();

    const onScroll = (e: Event) => {
      if (e.target instanceof Node && popoverRef.current?.contains(e.target)) return;
      close();
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        close();
        triggerRef.current?.focus();
        return;
      }
      if (options.length === 0) return;

      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setFocusedIndex((prev) => (prev < 0 ? 0 : (prev + 1) % options.length));
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        setFocusedIndex((prev) =>
          prev < 0 ? options.length - 1 : (prev - 1 + options.length) % options.length,
        );
      } else if (e.key === 'Home') {
        e.preventDefault();
        setFocusedIndex(0);
      } else if (e.key === 'End') {
        e.preventDefault();
        setFocusedIndex(options.length - 1);
      } else if (e.key === 'Enter' || e.key === ' ') {
        if (focusedIndex >= 0 && focusedIndex < options.length) {
          e.preventDefault();
          selectMode(options[focusedIndex].mode);
          triggerRef.current?.focus();
        }
      }
    };

    document.addEventListener('mousedown', onMouseDown, true);
    window.addEventListener('resize', onResize);
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('keydown', onKeyDown, true);

    return () => {
      document.removeEventListener('mousedown', onMouseDown, true);
      window.removeEventListener('resize', onResize);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [open, close, options, focusedIndex, selectMode]);

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        disabled={disabled}
        aria-haspopup="menu"
        aria-expanded={open}
        data-agent={agentCli}
        data-mode={normalized}
        className={[
          'perm-trigger',
          compact ? 'compact' : '',
          fullWidth ? 'full' : '',
          open ? 'open' : '',
          isDanger ? 'is-danger' : '',
          triggerClassName ?? '',
        ]
          .filter(Boolean)
          .join(' ')}
        title={`${agentLabel} 权限等级：${currentOption?.label ?? '请求批准'} (${currentOption?.cliHint ?? ''})`}
        onClick={(e) => {
          e.stopPropagation();
          if (!disabled) setOpen((prev) => !prev);
        }}
      >
        <Icon name={getPermissionIcon(normalized)} size={compact ? 13 : 14} />
        <span className="perm-trigger-label">{currentOption?.label ?? '请求批准'}</span>
        <Icon name="ChevronDown" size={12} className="perm-trigger-chev" />
      </button>

      {open &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            ref={popoverRef}
            className="perm-popover"
            role="menu"
            aria-label={`${agentLabel} 权限等级`}
            data-agent={agentCli}
            style={{
              position: 'fixed',
              left: pos.left,
              top: pos.top,
              minWidth: pos.minWidth,
              zIndex: 1210,
            }}
          >
            <div className="perm-popover-head">
              <span>{agentLabel} 权限等级</span>
            </div>
            <div className="perm-popover-list">
              {options.map((opt, idx) => {
                const isSelected = opt.mode === normalized;
                const isDangerOpt = Boolean(opt.danger || opt.mode === 'full_access');
                const isFocused = focusedIndex === idx;

                return (
                  <button
                    key={opt.mode}
                    type="button"
                    role="menuitemradio"
                    aria-checked={isSelected}
                    className={[
                      'perm-item',
                      isSelected ? 'active' : '',
                      isDangerOpt ? 'is-danger' : '',
                      isFocused ? 'focused' : '',
                    ]
                      .filter(Boolean)
                      .join(' ')}
                    onMouseEnter={() => setFocusedIndex(idx)}
                    onClick={(e) => {
                      e.stopPropagation();
                      selectMode(opt.mode);
                    }}
                  >
                    <span className="perm-dot" aria-hidden="true" />
                    <span className="perm-item-icon">
                      <Icon name={getPermissionIcon(opt.mode)} size={15} />
                    </span>
                    <span className="perm-item-body">
                      <span className="perm-item-row">
                        <span className="perm-item-title">{opt.label}</span>
                        <code className="perm-item-cli">{opt.cliHint}</code>
                      </span>
                      <span className="perm-item-desc">{opt.description}</span>
                    </span>
                  </button>
                );
              })}
            </div>
          </div>,
          document.body,
        )}
    </>
  );
}
