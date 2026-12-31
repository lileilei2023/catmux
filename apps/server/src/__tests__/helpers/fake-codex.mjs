#!/usr/bin/env node
// Stands in for the interactive Codex CLI: reads keys in raw mode and writes a
// session record the way Codex does, in $CODEX_HOME/sessions. The record is
// created with the first message and stays open while the process runs.
//
// A message containing "slow" runs until Esc stops it; "fail" ends with an error.
// Esc while idle does nothing; Ctrl-C quits with 130, as a signal would.
// FAKE_CODEX_CLOSE=1: the record is only open while it is written, as some Codex builds do when idle.
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
if (process.env.FAKE_CODEX_ARGS) fs.appendFileSync(process.env.FAKE_CODEX_ARGS, `${JSON.stringify(args)}\n`);
const home = process.env.CODEX_HOME;
const sessions = path.join(home, 'sessions', '2026', '12', '30');
const resumeAt = args.indexOf('resume');
let id = resumeAt >= 0 ? args[resumeAt + 1] : null;
let fd = null;
let file = null;
const closing = process.env.FAKE_CODEX_CLOSE === '1';
let running = null;
let input = '';

function open() {
  if (file !== null) return;
  fs.mkdirSync(sessions, { recursive: true });
  file = id && fs.readdirSync(sessions).find((f) => f.endsWith(`-${id}.jsonl`));
  if (file) file = path.join(sessions, file);
  else {
    id ??= randomUUID();
    file = path.join(sessions, `rollout-2026-12-30T00-00-00-${id}.jsonl`);
  }
  const fresh = !fs.existsSync(file);
  if (!closing) fd = fs.openSync(file, 'a');
  if (fresh) write('session_meta', { id, timestamp: new Date().toISOString(), cwd: process.cwd(), originator: 'codex_cli_rs' });
}

function write(type, payload) {
  const text = `${JSON.stringify({ timestamp: new Date().toISOString(), type, payload })}\n`;
  if (closing) fs.appendFileSync(file, text);
  else fs.writeSync(fd, text);
}

function submit(text) {
  open();
  const turn = randomUUID();
  write('event_msg', { type: 'task_started', turn_id: turn });
  write('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context>x</environment_context>' }] });
  write('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text }] });
  write('event_msg', { type: 'user_message', message: text });
  write('response_item', { type: 'message', id: `msg_${turn}_a`, role: 'assistant', content: [{ type: 'output_text', text: `on it: ${text}` }], phase: 'commentary' });
  write('event_msg', { type: 'agent_message', message: `on it: ${text}` });
  write('response_item', { type: 'function_call', name: 'shell', arguments: JSON.stringify({ command: ['bash', '-lc', 'echo hi'] }), call_id: `call_${turn}` });
  write('response_item', { type: 'function_call_output', call_id: `call_${turn}`, output: 'hi\n' });
  process.stdout.write(`\r\nCODEX_GOT:${text}\r\n`);
  if (/slow/.test(text)) {
    running = turn;
    return;
  }
  if (/fail/.test(text)) {
    write('event_msg', { type: 'error', message: 'stream disconnected' });
    write('event_msg', { type: 'task_complete', turn_id: turn, last_agent_message: null });
    return;
  }
  write('response_item', { type: 'message', id: `msg_${turn}_b`, role: 'assistant', content: [{ type: 'output_text', text: `done: ${text}` }], phase: 'final_answer' });
  write('event_msg', { type: 'task_complete', turn_id: turn, last_agent_message: `done: ${text}` });
  process.stdout.write('› ');
}

let pasting = false;
process.stdin.setRawMode?.(true);
process.stdin.on('data', (buf) => {
  let data = buf.toString('utf8');
  // Bracketed paste, which it turns on below like Codex: the text between the marks is taken as it is.
  data = data.replace(/\x1b\[20([01])~/g, (_all, end) => {
    pasting = end === '0';
    if (pasting && process.env.FAKE_CODEX_PASTES) fs.appendFileSync(process.env.FAKE_CODEX_PASTES, 'paste\n');
    return '';
  });
  for (const ch of data) {
    if (pasting) {
      input += ch;
      continue;
    }
    if (ch === '\x03') process.exit(130);
    if (ch === '\x1b') {
      if (running) {
        write('event_msg', { type: 'turn_aborted', turn_id: running, reason: 'interrupted' });
        running = null;
        process.stdout.write('\r\nCODEX_INTERRUPTED\r\n› ');
      }
      continue;
    }
    if (ch === '\r' || ch === '\n') {
      const text = input.trim();
      input = '';
      if (text) submit(text);
      continue;
    }
    input += ch;
  }
});
process.on('SIGINT', () => process.exit(130));
process.stdout.write('\x1b[?2004hFAKE_CODEX_READY\r\n› ');
