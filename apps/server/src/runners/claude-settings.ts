// Everything Relay passes to Claude at start. Claude takes --settings only once,
// so all parts meet here; nothing is written into the user's own settings.

import type { HookRoute } from './hook-route.js';
import { withStatusLine } from './status-line.js';

export interface ClaudeSettingsParts {
  /** Reports hook events to Relay. */
  hooks?: HookRoute;
  /** Keeps the plan's limits for Relay. */
  statusLine?: boolean;
  /** The chat's folder for deliverables. Only files in it may be read and written: as an added directory Claude asks about it every time, and would load what lies there. */
  relayOut?: string;
  /** Said either way, so that the chat's switch wins over the user's own default. */
  fastMode?: boolean;
  /** Grey text on the input line after a turn. Only the variable turns it on; the setting of that name is not enough. */
  promptSuggestions?: boolean;
}

/** Value for `claude --settings`, or null when there is nothing to set. */
export function claudeSettingsArg(parts: ClaudeSettingsParts): string | null {
  // "//" stands for the root of the disk in these rules; a name with pattern characters is left to Claude to ask about.
  const out = parts.relayOut?.startsWith('/') && !/[*?[\]{}()!\\]/.test(parts.relayOut) ? parts.relayOut : null;
  const own = {
    ...(out ? { permissions: { allow: [`Read(/${out}/**)`, `Edit(/${out}/**)`] } } : {}),
    ...(parts.hooks ? { hooks: parts.hooks.settings() } : {}),
    ...(parts.fastMode === undefined ? {} : { fastMode: parts.fastMode }),
    ...(parts.promptSuggestions === undefined ? {} : { env: { CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION: parts.promptSuggestions ? '1' : '0' } }),
  };
  const settings = parts.statusLine ? withStatusLine(own) : own;
  return Object.keys(settings).length ? JSON.stringify(settings) : null;
}
