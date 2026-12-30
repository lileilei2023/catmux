// Everything Relay passes to Claude at start. Claude takes --settings only once,
// so all parts meet here; nothing is written into the user's own settings.

import type { HookRoute } from './hook-route.js';
import { withStatusLine } from './status-line.js';

export interface ClaudeSettingsParts {
  /** Reports hook events to Relay. */
  hooks?: HookRoute;
  /** Keeps the plan's limits for Relay. */
  statusLine?: boolean;
}

/** Value for `claude --settings`, or null when there is nothing to set. */
export function claudeSettingsArg(parts: ClaudeSettingsParts): string | null {
  const own = parts.hooks ? { hooks: parts.hooks.settings() } : {};
  const settings = parts.statusLine ? withStatusLine(own) : own;
  return Object.keys(settings).length ? JSON.stringify(settings) : null;
}
