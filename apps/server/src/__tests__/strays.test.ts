// Messages for the chat that reached a subagent, because the terminal showed it.
// The records have the shape Claude Code 2.1.354 writes.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { arrivedText, claudeEntries, findStrays, readRunLog } from '../runners/run-log.js';
import { plainExec } from '../runners/transcript-files.js';

const at = (s: number) => `2026-12-31T02:${String(10 + s).padStart(2, '0')}:00.000Z`;
const human = { kind: 'human' };
const records = [
  { type: 'user', message: { role: 'user', content: 'Build lane A' }, timestamp: at(0) },
  { type: 'assistant', message: { id: 'm1', role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'npm test' } }] }, timestamp: at(1) },
  { type: 'attachment', attachment: { type: 'queued_command', prompt: '<task-notification>\n<summary>Background command done</summary>\n</task-notification>', origin: { kind: 'task-notification' } }, timestamp: at(2) },
  // Queued while the subagent worked, and taken in again a little later.
  { type: 'attachment', attachment: { type: 'queued_command', prompt: '\n\n<pasted_content id="ab12">\nlane C conflicts:\n- a.css\n</pasted_content id="ab12">', origin: human, isMeta: false }, timestamp: at(3) },
  { type: 'user', isMeta: true, origin: human, message: { role: 'user', content: 'The user sent a new message while you were working:\n\n\n<pasted_content id="ab12">\nlane C conflicts:\n- a.css\n</pasted_content id="ab12">\n\n\nThis is how Claude Code surfaces messages the user sends mid-turn — within the running turn. Address the message above as you continue this turn.' }, timestamp: at(4) },
  { type: 'assistant', message: { id: 'm2', role: 'assistant', content: [{ type: 'text', text: 'Merged lane C.' }] }, timestamp: at(5) },
  { type: 'user', isMeta: true, message: { role: 'user', content: '[Image: original 10x10]' }, timestamp: at(6) },
  { type: 'user', isMeta: true, origin: { kind: 'coordinator' }, message: { role: 'user', content: 'The coordinator sent a message while you were working:\nAlso check b.css' }, timestamp: at(7) },
  { type: 'user', isMeta: true, origin: human, message: { role: 'user', content: 'The user sent a new message while you were working:\nhas the train left?\n\nThis is how Claude Code surfaces messages the user sends mid-turn.' }, timestamp: at(8) },
  { type: 'assistant', message: { id: 'm3', role: 'assistant', content: [{ type: 'text', text: 'It left at 02:18.' }] }, timestamp: at(9) },
  // Without an origin, as some versions write it.
  { type: 'attachment', attachment: { type: 'queued_command', prompt: 'reply GOTIT', isMeta: false, humanTurn: true }, timestamp: at(10) },
];

function transcript(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'strays-'));
  const file = path.join(dir, 'agent-a1.jsonl');
  fs.writeFileSync(file, records.map((r) => JSON.stringify(r)).join('\n') + '\n');
  return file;
}

describe('messages that reached a subagent', () => {
  it('takes off what Claude Code puts around them', () => {
    expect(arrivedText('The user sent a new message while you were working:\nhi\n\nThis is how Claude Code surfaces messages …')).toBe('hi');
    expect(arrivedText('\n\n<pasted_content id="x1">\na\nb\n</pasted_content id="x1">')).toBe('a\nb');
  });

  it('shows them in the log as sent by the user, and the chat’s own messages as instructions', () => {
    const entries = records.flatMap((r) => claudeEntries(r));
    expect(entries.filter((e) => e.kind === 'task')).toEqual([
      { kind: 'task', text: 'Build lane A', at: Date.parse(at(0)) },
      { kind: 'task', text: 'lane C conflicts:\n- a.css', at: Date.parse(at(3)), stray: true },
      { kind: 'task', text: 'lane C conflicts:\n- a.css', at: Date.parse(at(4)), stray: true },
      { kind: 'task', text: 'Also check b.css', at: Date.parse(at(7)) },
      { kind: 'task', text: 'has the train left?', at: Date.parse(at(8)), stray: true },
      { kind: 'task', text: 'reply GOTIT', at: Date.parse(at(10)), stray: true },
    ]);
    expect(entries).toContainEqual({ kind: 'note', text: 'Background command done', at: Date.parse(at(2)) });
    expect(entries.some((e) => e.text.includes('Image'))).toBe(false);
  });

  it('finds each once, and the log read from one shows what the subagent did with it', async () => {
    const file = transcript();
    const exec = plainExec(null);
    const strays = await findStrays(exec, [{ id: 'run1', log_ref: file }, { id: 'run2', log_ref: path.join(path.dirname(file), 'gone.jsonl') }]);
    expect(strays.map(({ runId, text, at: when }) => ({ runId, text, when }))).toEqual([
      { runId: 'run1', text: 'lane C conflicts:\n- a.css', when: Date.parse(at(3)) },
      { runId: 'run1', text: 'has the train left?', when: Date.parse(at(8)) },
      { runId: 'run1', text: 'reply GOTIT', when: Date.parse(at(10)) },
    ]);
    const lines = fs.readFileSync(file, 'utf8').split('\n');
    expect(strays[1].offset).toBe(Buffer.byteLength(lines.slice(0, 8).join('\n')) + 1);

    const log = await readRunLog(exec, { log_ref: file, status: 'passed' }, strays[1].offset);
    expect(log!.entries).toEqual([
      { kind: 'task', text: 'has the train left?', at: Date.parse(at(8)), stray: true },
      { kind: 'text', text: 'It left at 02:18.', at: Date.parse(at(9)) },
      { kind: 'task', text: 'reply GOTIT', at: Date.parse(at(10)), stray: true },
    ]);
    // Up to the next message of the user's only, also while the subagent still runs.
    const first = await readRunLog(exec, { log_ref: file, status: 'running' }, strays[0].offset, strays[1].offset);
    expect(first!.entries.map((e) => e.text)).toEqual(['lane C conflicts:\n- a.css', 'Merged lane C.', 'Also check b.css']);
    expect(first!).toMatchObject({ next: strays[1].offset, done: true });
    const whole = await readRunLog(exec, { log_ref: file, status: 'passed' }, 0);
    expect(whole!.entries.filter((e) => e.stray).map((e) => e.text)).toEqual(['lane C conflicts:\n- a.css', 'has the train left?', 'reply GOTIT']);
  });
});
