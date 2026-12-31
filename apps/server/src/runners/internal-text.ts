// Claude Code keeps some of its own bookkeeping as messages of the user: slash
// commands as tags, what they printed, the summary after compacting, reminders.
// Only a text that is nothing but such an envelope counts; a message that
// mentions the tags is an ordinary message.

import { stripFlowNote } from '@relay/shared';

export type InternalText =
  | { kind: 'command'; text: string }
  | { kind: 'output'; stdout: string; stderr: string }
  | { kind: 'summary'; text: string }
  | { kind: 'reminder'; text: string }
  | { kind: 'caveat' };

const COMMAND_TAG = /^<command-(name|message|args)>([\s\S]*?)<\/command-\1>\s*/;
const OUTPUT_TAG = /^<(?:local-command|bash)-(stdout|stderr)>([\s\S]*?)<\/(?:local-command|bash)-\1>\s*/;
const REMINDER_TAG = /^<system-reminder>([\s\S]*?)<\/system-reminder>\s*/;
const SUMMARY = /^(?:<artifact-content-authored-by-others\/>\n[^\n]*\n)?This session is being continued from a previous conversation that ran out of context\. (?:The summary below covers|The conversation is summarized below)/;
// Colours and other terminal sequences.
const ANSI = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))/g;

/** The contents of the tags when the text consists of them and nothing else. */
function onlyTags(text: string, tag: RegExp): Array<[name: string, content: string]> | null {
  const found: Array<[string, string]> = [];
  let rest = text.trim();
  while (rest) {
    const m = tag.exec(rest);
    if (!m) return null;
    found.push(m.length > 2 ? [m[1], m[2]] : ['', m[1]]);
    rest = rest.slice(m[0].length);
  }
  return found.length ? found : null;
}

export function readInternalText(text: string): InternalText | null {
  const start = text.trimStart();
  if (SUMMARY.test(start)) return { kind: 'summary', text: start };
  if (!start.startsWith('<')) return null;

  const command = onlyTags(start, COMMAND_TAG);
  if (command) {
    const parts = new Map(command);
    const name = parts.get('name')?.trim();
    return name ? { kind: 'command', text: stripFlowNote(`${name} ${parts.get('args') ?? ''}`).trim() } : null;
  }
  const typed = /^<bash-input>([\s\S]*?)<\/bash-input>\s*$/.exec(start)?.[1].trim();
  if (typed) return { kind: 'command', text: `!${typed}` };

  const output = onlyTags(start, OUTPUT_TAG);
  if (output) {
    const all = (name: string) => output.filter(([n]) => n === name).map(([, s]) => s.replace(ANSI, '').trim()).filter(Boolean).join('\n');
    return { kind: 'output', stdout: all('stdout'), stderr: all('stderr') };
  }
  const reminder = onlyTags(start, REMINDER_TAG);
  if (reminder) return { kind: 'reminder', text: reminder.map(([, s]) => s.trim()).join('\n\n') };
  return /^<local-command-caveat>[\s\S]*<\/local-command-caveat>\s*$/.test(start) ? { kind: 'caveat' } : null;
}

/** The system event shown instead; null when there is nothing worth showing. */
export function internalNotice(internal: Exclude<InternalText, { kind: 'command' }>): Record<string, unknown> | null {
  switch (internal.kind) {
    case 'summary':
      return { level: 'info', code: 'claude_context_compacted', message: '上下文已压缩', detail: summaryBody(internal.text) };
    case 'reminder':
      return internal.text ? { level: 'info', code: 'claude_reminder', message: '系统提醒', detail: internal.text } : null;
    case 'caveat':
      return null;
    case 'output': {
      const { stdout, stderr } = internal;
      // What follows in this output is what the compact hooks printed.
      if (/^Compacted\b/.test(stdout)) return { level: 'info', code: 'claude_command_output', message: '压缩完成' };
      const text = [stdout, stderr].filter(Boolean).join('\n');
      if (!text) return null;
      const level = stderr ? 'warn' : 'info';
      return text.includes('\n') || text.length > 200
        ? { level, code: 'claude_command_output', message: stderr ? '命令输出（有报错）' : '命令输出', detail: text }
        : { level, code: 'claude_command_output', message: text };
    }
  }
}

/** Without the notes to Claude that come before the summary itself. */
function summaryBody(text: string): string {
  return text
    .replace(/^<artifact-content-authored-by-others\/>\n[^\n]*\n/, '')
    .replace(/^([^\n]*\n\s*)(?:<system-reminder>[\s\S]*?<\/system-reminder>|<tools-used-before-summary>[\s\S]*?<\/tools-used-before-summary>)\s*/, '$1')
    .trim();
}
