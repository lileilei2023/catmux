// Everything Relay passes to Claude at start. Claude takes --settings only once,
// so all parts meet here; nothing is written into the user's own settings.

import type { HookRoute } from './hook-route.js';
import { withStatusLine } from './status-line.js';

export interface ClaudeSettingsParts {
  /** Reports hook events to Relay. */
  hooks?: HookRoute;
  /** Keeps the plan's limits for Relay. */
  statusLine?: boolean;
  /** Said either way, so that the chat's switch wins over the user's own default. */
  fastMode?: boolean;
}

/** Value for `claude --settings`, or null when there is nothing to set. */
export function claudeSettingsArg(parts: ClaudeSettingsParts): string | null {
  const own = {
    ...(parts.hooks ? { hooks: parts.hooks.settings() } : {}),
    ...(parts.fastMode === undefined ? {} : { fastMode: parts.fastMode }),
  };
  const settings = parts.statusLine ? withStatusLine(own) : own;
  return Object.keys(settings).length ? JSON.stringify(settings) : null;
}
