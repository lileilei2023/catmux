#!/usr/bin/env node
// Stands in for the interactive Antigravity CLI: reads keys in raw mode and
// writes its record the way agy does, in $FAKE_AGY_HOME/brain/<id>/.system_generated/logs.
// $FAKE_AGY_REPLY names a file whose text it answers with.
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
if (process.env.FAKE_AGY_ARGS) fs.appendFileSync(process.env.FAKE_AGY_ARGS, `${JSON.stringify(args)}\n`);
const at = args.indexOf('--resume');
const id = at >= 0 ? args[at + 1] : randomUUID();
const logs = path.join(process.env.FAKE_AGY_HOME, 'brain', id, '.system_generated', 'logs');
const now = () => new Date().toISOString().replace(/\.\d+Z$/, 'Z');
let step = 0;

function write(record) {
  fs.mkdirSync(logs, { recursive: true });
  const line = (cut) => `${JSON.stringify({ step_index: step, status: 'DONE', created_at: now(), ...record, ...(cut && record.content ? { content: record.content.slice(0, 40) } : {}) })}\n`;
  fs.appendFileSync(path.join(logs, 'transcript.jsonl'), line(true));
  fs.appendFileSync(path.join(logs, 'transcript_full.jsonl'), line(false));
  step += 1;
}

function submit(text) {
  write({ source: 'USER_EXPLICIT', type: 'USER_INPUT', content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-12-30T00:00:00Z.\n</ADDITIONAL_METADATA>` });
  write({ source: 'MODEL', type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'run_command', args: { CommandLine: '"echo hi"', toolSummary: '"Say hi"' } }] });
  write({ source: 'MODEL', type: 'RUN_COMMAND', content: 'hi\n' });
  const reply = process.env.FAKE_AGY_REPLY && fs.existsSync(process.env.FAKE_AGY_REPLY) ? fs.readFileSync(process.env.FAKE_AGY_REPLY, 'utf8') : `done: ${text}`;
  write({ source: 'MODEL', type: 'PLANNER_RESPONSE', content: reply });
}

let input = '';
let pasting = false;
let rest = '';
process.stdin.setRawMode?.(true);
// A long paste comes in pieces, which may end inside a character or an escape sequence.
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  const all = rest + chunk;
  rest = /\x1b(\[(2(0[01]?)?)?)?$/.exec(all)?.[0] ?? '';
  const data = all.slice(0, all.length - rest.length).replace(/\x1b\[20([01])~/g, (_all, end) => (end === '0' ? '\x01' : '\x02'));
  for (const ch of data) {
    if (ch === '\x01' || ch === '\x02') pasting = ch === '\x01';
    else if (ch === '\x03') process.exit(130);
    else if (!pasting && (ch === '\r' || ch === '\n')) {
      const text = input.trim();
      input = '';
      if (text) submit(text);
    } else input += ch;
  }
});
process.stdout.write('\x1b[?2004hFAKE_AGY_READY\r\n> ');
