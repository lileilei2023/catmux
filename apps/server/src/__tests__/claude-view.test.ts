// Screens captured from Claude Code 2.1.354 with background subagents running.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { claudeView, IN_AGENT_FUNCTION, stepToMain } from '../runners/claude-view.js';

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures/claude-screens');
const screen = (name: string) => fs.readFileSync(path.join(dir, `${name}.txt`), 'utf8').split('\n');
/** The shell test, with the screen standing in for tmux. */
const inAgentBySh = (file: string) => {
  try {
    execFileSync('/bin/sh', ['-c', `T() { cat "$F"; }\nS=x\n${IN_AGENT_FUNCTION}inagent`], { env: { ...process.env, F: file } });
    return true;
  } catch {
    return false;
  }
};

describe('claudeView', () => {
  it.each([
    ['main-cursor-on-stopped-agent', 'main', null, { focused: true, cursor: 1, main: 0, size: 2 }],
    ['main-focused-on-main', 'main', null, { focused: true, cursor: 0, main: 0, size: 2 }],
    ['main-focused-on-agent', 'main', null, { focused: true, cursor: 1, main: 0, size: 2 }],
    ['agent-unfocused', 'agent', 'napper', { focused: false, cursor: -1, main: 0, size: 3 }],
    ['agent-focused-on-agent', 'agent', 'napper', { focused: true, cursor: 1, main: 0, size: 3 }],
    ['agent-focused-on-main', 'agent', 'napper', { focused: true, cursor: 0, main: 0, size: 3 }],
    ['agent-draft', 'agent', 'napper', { focused: false, cursor: -1, main: 0, size: 3 }],
  ])('%s', (name, view, agent, list) => {
    const seen = claudeView(screen(name))!;
    expect(seen).toMatchObject({ view, agent, list, draft: name === 'agent-draft' });
    expect(inAgentBySh(path.join(dir, `${name}.txt`))).toBe(view === 'agent');
  });

  it('finds the way back one key at a time, and never through a draft', () => {
    expect(stepToMain(claudeView(screen('agent-unfocused')))).toEqual({ key: 'Down' });
    expect(stepToMain(claudeView(screen('agent-focused-on-agent')))).toEqual({ key: 'Up' });
    expect(stepToMain(claudeView(screen('agent-focused-on-main')))).toEqual({ key: 'Enter' });
    expect(stepToMain(claudeView(screen('agent-draft')))).toEqual({ stuck: 'draft' });
    expect(stepToMain(claudeView(screen('main-focused-on-agent')))).toEqual({ done: true });
    expect(stepToMain(null)).toEqual({ stuck: 'unknown' });
    // Before Esc: out of the list as well, where Esc would only leave the list.
    expect(stepToMain(claudeView(screen('main-focused-on-agent')), true)).toEqual({ key: 'Up' });
    expect(stepToMain(claudeView(screen('main-focused-on-main')), true)).toEqual({ key: 'Up' });
    expect(stepToMain(claudeView(screen('agent-focused-on-main')), true)).toEqual({ key: 'Enter' });
  });

  it('knows a subagent screen without a list by its input line, and an empty main input line', () => {
    const rule = '─'.repeat(40);
    const bare = [`${rule} napper ─`, '❯\u00a0Message @general-purpose…', rule, ''];
    expect(claudeView(bare)).toMatchObject({ view: 'agent', agent: 'napper', list: null, draft: false });
    expect(stepToMain(claudeView(bare))).toEqual({ stuck: 'no_list' });
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'claude-view-')), 'bare.txt');
    fs.writeFileSync(file, bare.join('\n'));
    expect(inAgentBySh(file)).toBe(true);
    const plain = ['ready', rule, '❯\u00a0', rule, '', '  ⏵⏵ auto mode on'];
    expect(claudeView(plain)).toEqual({ view: 'main', agent: null, list: null, draft: false });
  });

  it('does not take a quoted line of the conversation for the list', () => {
    const rule = '─'.repeat(40);
    const rows = ['  ◯ main is what I would call it', rule, '❯\u00a0', rule, '', '  ⏺ main', '  ◯ general-purpose  napper'];
    expect(claudeView(rows)?.view).toBe('main');
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'claude-view-')), 'quoted.txt');
    fs.writeFileSync(file, rows.join('\n'));
    expect(inAgentBySh(file)).toBe(false);
  });
});
