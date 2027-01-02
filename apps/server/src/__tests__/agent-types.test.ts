import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { hostExec } from '../runners/detached.js';
import { prepareAgentTypes } from '../scheduler/lane-agents.js';

const old = process.env.CLAUDE_CONFIG_DIR;
let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-types-')); process.env.CLAUDE_CONFIG_DIR = dir; });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); if (old === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = old; });
const read = (name: string) => fs.readFileSync(path.join(dir, 'agents', `${name}.md`), 'utf8');

it('gives a read-only type nothing but the tools that read, under a name of its own', async () => {
  await prepareAgentTypes(hostExec(null), [{ readOnly: true }, { readOnly: true, model: 'claude-opus-5-5' }, { model: 'claude-opus-5-5' }], { noticeMs: 0 });
  expect(read('saidone-readonly')).toContain('\ntools: Read, Grep, Glob\n');
  expect(read('saidone-readonly')).not.toContain('model:');
  expect(read('saidone-claude-opus-5-5-readonly')).toContain('model: "claude-opus-5-5"\ntools: Read, Grep, Glob\n');
  expect(read('saidone-claude-opus-5-5')).not.toContain('tools:');
});

it('holds everyone back until a new type can have been noticed, and nobody after that', async () => {
  const timed = async () => { const at = Date.now(); await prepareAgentTypes(hostExec(null), [{ readOnly: true }], { noticeMs: 1200 }); return Date.now() - at; };
  const [first, second] = [timed(), new Promise((r) => setTimeout(r, 400)).then(timed)];
  expect(await first).toBeGreaterThanOrEqual(1100);
  // The file is there already, but a chat may not have seen it yet.
  expect(await second).toBeGreaterThanOrEqual(500);
  expect(await timed()).toBeLessThan(500);
});

it('says why when the types cannot be written', async () => {
  fs.writeFileSync(path.join(dir, 'agents'), 'a file where the folder belongs');
  await expect(prepareAgentTypes(hostExec(null), [{ readOnly: true }], { noticeMs: 0 })).rejects.toThrow(/写不进执行机的 ~\/\.claude\/agents：\S/);
});
