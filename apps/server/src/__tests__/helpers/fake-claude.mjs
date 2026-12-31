#!/usr/bin/env node
// Stands in for Claude Code: its input line, menus, transcript and hooks, no model.
//   "slow <ms> ..."  works that long before it answers
//   "ask ..."        shows a permission menu first
//   "pick"           shows a menu that no hook announces
//   "sub ..."        ends its turn, then a background subagent asks for permission
//   "bg ..."         leaves a background subagent running, listed under the input line:
//                    ↓ selects in the list, Enter shows the one selected; on its screen
//                    Enter sends to it, and Esc stops it, as does "x" on its row
//   "crash"          exits with code 3
// ~/replies/<n>.sh, when there, answers the n-th message: gets it on stdin, prints the reply.
import { execFile, execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('2.1.354 (Claude Code)'); process.exit(0); }
if (args[0] === 'auth') {
  console.log(JSON.stringify({ loggedIn: true, loginExpiresAt: new Date(Date.now() + 3 * 86_400_000 + 60_000).toISOString() }));
  process.exit(0);
}
if (args[0] === 'debug') {
  // As Codex lists its models, with more in it than anybody should pass on.
  const models = path.join(process.env.HOME, 'codex-models.json');
  if (!fs.existsSync(models)) { console.error("error: unrecognized subcommand 'debug'"); process.exit(2); }
  process.stdout.write(fs.readFileSync(models, 'utf8'));
  process.exit(0);
}
const flag = (name) => { const at = args.indexOf(name); return at < 0 ? null : args[at + 1]; };
const id = flag('--resume') ?? flag('--session-id');
const dir = path.join(process.env.HOME, '.claude/projects', fs.realpathSync(process.cwd()).replace(/[^a-zA-Z0-9-]/g, '-'));
const file = path.join(dir, `${id}.jsonl`);
const journal = path.join(process.env.HOME, 'fake.log');
const log = (entry) => fs.appendFileSync(journal, `${JSON.stringify({ id, ...entry })}\n`);
if (flag('--resume') && !fs.existsSync(file)) { console.log(`No conversation found with session ID: ${id}`); process.exit(1); }
log({ start: args, tmux: process.env.TMUX ?? null, relayOut: process.env.RELAY_OUT });

// Keep the wire text in the transcript; fixture commands and canned answers
// operate on the user message, just as they did before Relay's fixed note.
const userText = text => text.replace(/\s*<relay-flow>[\s\S]*?<\/relay-flow>\s*$/, '');

const row = (type, extra) => {
  fs.mkdirSync(dir, { recursive: true });
  fs.appendFileSync(file, `${JSON.stringify({ type, ...extra, timestamp: new Date().toISOString(), sessionId: id })}\n`);
};
const hook = (name, extra = {}) => {
  const command = JSON.parse(flag('--settings') ?? '{}').hooks?.[name]?.[0].hooks[0].command;
  const from = Date.now();
  if (command) execSync(command, { input: JSON.stringify({ session_id: id, transcript_path: file, hook_event_name: name, ...extra }) });
  log({ hook: name, ms: Date.now() - from });
};

let input = '';
let menu = null;
let working = false;
let turns = 0;
const queue = [];
const sent = [];
/** The background subagent: whether it runs, whose screen is shown, where the list's cursor is. */
const agent = { on: false, running: false, viewing: false, cursor: null };
const draw = () => {
  const rule = '─'.repeat(40);
  process.stdout.write('\x1b[2J\x1b[H');
  if (menu) {
    const rows = menu.options.map((o, i) => ` ${i === menu.at ? '❯' : ' '} ${i + 1}. ${o}`);
    process.stdout.write([rule, ...menu.text, ...rows, '', ' esc to cancel'].join('\r\n'));
  }
  else if (agent.on) {
    const line = agent.viewing && !input ? 'Message @general-purpose…' : input.replace(/\n/g, '\r\n  ');
    const mark = (shown, at) => `${agent.cursor === at ? '❯ ' : '  '}${shown ? '⏺' : '◯'} `;
    process.stdout.write([
      working ? 'esc to interrupt' : 'ready', agent.viewing ? `${rule} napper ─` : rule, `❯\u00a0${line}`, rule, '',
      agent.cursor === null ? '  ↓ to manage' : '  ↑/↓ to select', '',
      `${mark(!agent.viewing, 0)}main`, `${mark(agent.viewing, 1)}general-purpose  ${agent.running ? 'Sleeping' : 'stopped'}`,
    ].join('\r\n'));
  }
  else process.stdout.write(`${working ? 'esc to interrupt' : 'ready'}\r\n${rule}\r\n❯\u00a0${input.replace(/\n/g, '\r\n  ')}\r\n${rule}\r\n`);
};
const stopAgent = (how) => { if (agent.running) { agent.running = false; log({ stopped: how }); } };

const ask = (text, options) => new Promise((resolve) => {
  menu = { text, options, at: 0, resolve: (at) => { menu = null; draw(); log({ chose: at }); resolve(at); } };
  draw();
});
const review = (command) => ask([' Bash command', '╌'.repeat(40), ` ${command}`, '╌'.repeat(40), ' Do you want to proceed?'], ['Yes', 'Yes, and always', 'No']);

async function turn(wireText) {
  const text = userText(wireText);
  working = true;
  draw();
  row('user', { message: { role: 'user', content: wireText } });
  if (text === 'crash') process.exit(3);
  const wait = Number(/^slow (\d+)/.exec(text)?.[1] ?? 0);
  if (wait) await new Promise((resolve) => setTimeout(resolve, wait));
  turns += 1;
  const script = path.join(process.env.HOME, 'replies', `${turns}.sh`);
  const reply = fs.existsSync(script) ? await new Promise((resolve) => {
    execFile('/bin/sh', [script], (_err, stdout, stderr) => resolve(stdout || stderr)).stdin.end(text);
  }) : `answer to ${text}`;
  const message = { id: `msg_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`, role: 'assistant', model: 'claude-haiku-5-5', usage: { input_tokens: 10, output_tokens: 5 } };
  if (text.startsWith('ask')) {
    const tool = { id: `toolu_${Date.now()}`, name: 'Bash', input: { command: 'touch x' } };
    row('assistant', { message: { ...message, stop_reason: 'tool_use', content: [{ type: 'tool_use', ...tool }] } });
    const answer = review('touch x');
    hook('PermissionRequest', { tool_name: tool.name, tool_input: tool.input });
    const allowed = [0, 1].includes(await answer);
    log({ allowed });
    row('user', { message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: tool.id, content: allowed ? 'ok' : 'rejected', is_error: !allowed }] } });
  }
  if (text.startsWith('pick')) await ask([' Which one?'], ['Red', 'Green', 'Blue']);
  if (text.startsWith('bg')) Object.assign(agent, { on: true, running: true });
  row('assistant', { message: { ...message, id: `${message.id}b`, stop_reason: 'end_turn', content: [{ type: 'text', text: reply }] } });
  working = false;
  draw();
  hook('Stop');
  if (text.startsWith('sub')) {
    await new Promise((resolve) => setTimeout(resolve, 600));
    const command = `rm -rf ./build/${'x'.repeat(700)}`;
    const answer = review(command);
    hook('PermissionRequest', { tool_name: 'Bash', tool_input: { command, description: 'Clean up' }, agent_id: 'a1', agent_type: 'general-purpose' });
    await answer;
  }
}

async function run() {
  if (working) return;
  while (queue.length) await turn(queue.shift());
}

process.stdin.setRawMode?.(true);
process.stdin.setEncoding('utf8');
process.stdout.write('\x1b[?2004h');
let pasting = false;
process.stdin.on('data', (chunk) => {
  log({ keys: chunk });
  let burst = chunk.length > 1;
  for (let i = 0; i < chunk.length; i += 1) {
    if (chunk.startsWith('\x1b[200~', i)) { pasting = true; i += 5; continue; }
    if (chunk.startsWith('\x1b[201~', i)) { pasting = false; i += 5; continue; }
    const c = chunk[i];
    if (menu) {
      const arrow = /^\x1b[[O]([AB])/.exec(chunk.slice(i));
      if (arrow) { menu.at = Math.max(0, Math.min(menu.options.length - 1, menu.at + (arrow[1] === 'B' ? 1 : -1))); i += 2; }
      else if (c === '\r') menu.resolve(menu.at);
      else if (menu.options[Number(c) - 1]) menu.resolve(Number(c) - 1);
      else if (c === '\x1b') menu.resolve(null);
      continue;
    }
    const arrow = /^\x1b[[O]([AB])/.exec(chunk.slice(i));
    if (arrow && agent.on) {
      i += 2;
      if (arrow[1] === 'B') {
        if (agent.cursor !== null) agent.cursor = Math.min(1, agent.cursor + 1);
        else if (!input) agent.cursor = 0;
      } else if (agent.cursor) agent.cursor -= 1;
      else if (agent.cursor === 0) agent.cursor = null;
      else input = sent.at(-1) ?? '';
    } else if (arrow) i += 2;
    else if (agent.cursor !== null && c === '\r' && !pasting) agent.viewing = agent.cursor === 1;
    else if (agent.cursor === 1 && c === 'x' && !pasting && !burst) stopAgent('x');
    // The list keeps the keys after Enter; Esc there only leaves it.
    else if (c === '\x1b' && agent.cursor !== null && !pasting) agent.cursor = null;
    else if (c === '\x1b' && agent.viewing && !pasting) stopAgent('esc');
    else if (c === '\x1b' && working && !pasting) log({ interrupted: true });
    else if (c === '\x03') input = '';
    else if (c === '\x15') input = input.slice(0, Math.max(0, input.lastIndexOf('\n')));
    else if (c === '\r' && !pasting && !burst) {
      if (input && agent.viewing) { log({ toAgent: input }); input = ''; }
      else if (input) { sent.push(input); queue.push(input); log({ got: userText(input), wireText: input }); input = ''; void run(); }
    } else if (c !== '\x1b') { agent.cursor = null; input += c === '\r' ? '\n' : c; }
  }
  draw();
});
process.stdout.on('resize', draw);
process.on('SIGHUP', () => { log({ hangup: true }); process.exit(0); });
setTimeout(draw, 150);
