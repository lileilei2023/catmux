import type { MessageMode, MessageModeOption } from '../utils/messageMode';
import { ContextMenu, useContextMenu } from './ContextMenu';
import { Icon } from './Icon';

/** How the message is handled; each choice says what it does. */
export function MessageModePicker({ value, options, disabled, onChange }: {
  value: MessageMode; options: MessageModeOption[]; disabled?: boolean; onChange: (mode: MessageMode) => void;
}) {
  const { menu, openMenuAt, closeMenu } = useContextMenu();
  const current = options.find(o => o.mode === value) ?? options[0];
  return <>
    <button type="button" className="template-select" aria-haspopup="menu" aria-expanded={!!menu} disabled={disabled}
      aria-label={`这条消息怎么处理：${current.label}`} title={current.hint}
      onClick={e => {
        const { left, top } = e.currentTarget.getBoundingClientRect();
        // Rows of a menu with hints are about this high; it moves itself back into the window if not.
        openMenuAt(left, top - options.length * 58 - 52, options.map(o => ({
          id: o.mode || 'default', label: o.label, hint: o.hint, checked: o.mode === current.mode, onSelect: () => onChange(o.mode),
        })), '这条消息怎么处理');
      }}>
      {current.label}<Icon name="ChevronDown" size={12} />
    </button>
    <ContextMenu className="explained" menu={menu} onClose={closeMenu} />
  </>;
}
