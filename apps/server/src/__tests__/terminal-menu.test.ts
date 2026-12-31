import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parseMenu } from '../runners/terminal-menu.js';

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures/screens');
const screen = (name: string) => fs.readFileSync(path.join(dir, `${name}.txt`), 'utf8').split('\n');

describe('menus on recorded screens', () => {
  it.each([
    ['trust', 'Trust this folder?', 0, ['No, exit', 'Yes, I trust this folder']],
    ['command', 'Do you want to proceed?', 0, ['Yes', 'Yes, and always allow access to /home/me/demo from this project',
      'Yes, and switch to auto mode · auto mode handles these prompts for you', 'No']],
    ['long-command', 'Do you want to proceed?', 0, ['Yes', 'No']],
    ['subagent-command', 'Do you want to proceed?', 0, ['Yes', 'No']],
    ['question', '文件名用 a.md 还是 b.md？', 0, ['a.md 新建 a.md，内容 hi', 'b.md 新建 b.md，内容 hi', 'Type something else']],
    ['plan', 'Would you like to proceed?', 0, ['Yes, and use auto mode', 'Yes, manually approve edits', 'Tell Claude what to change shift+tab to approve with this feedback']],
    ['login', 'Select login method:', 0, ['Claude account with subscription · Individual, Team, or Enterprise', 'Anthropic Console account · API usage billing',
      '3rd-party platform · Bedrock, Microsoft Foundry, Google Vertex AI']],
    ['codex-command', 'Would you like to run the following command?', 0, ['Yes, proceed (y)', "Yes, and don't ask again for commands that start with `touch` (p)", 'No, and tell Codex what to do differently (esc)']],
    // Recorded from a real Codex that asked for more rights, with its reason.
    ['codex-reason', 'Would you like to run the following command?', 0, ['Yes, proceed (y)', "Yes, and don't ask again for commands that start with `date > /work/cx-out.txt` (p)", 'No, and tell Codex what to do differently (esc)']],
    ['codex-reason-wrapped', 'Would you like to run the following command?', 0, ['Yes, proceed (y)', "Yes, and don't ask again for commands that start with `date > /work/cx- out2.txt` (p)", 'No, and tell Codex what to do differently (esc)']],
  ])('%s', (name, title, selected, labels) => {
    const menu = parseMenu(screen(name));
    expect(menu).not.toBeNull();
    expect(menu!.options).toEqual(labels.map((label, i) => ({ index: i + 1, label })));
    expect(menu!.selected).toBe(selected);
    expect(menu!.title).toBe(title);
  });

  it('knows where the cursor is in a longer list', () => {
    const menu = parseMenu(screen('model-picker'))!;
    expect(menu.options).toHaveLength(5);
    expect(menu.selected).toBe(4);
  });

  it('describes a command that does not fit on the screen, and says so', () => {
    const { prompt } = parseMenu(screen('long-command'))!;
    expect(prompt).toContain("Claude Code can't be sure it read this command");
    expect(prompt).toContain('完整内容见终端');
    expect(prompt).toContain('复制在终端里接着这段对话的命令');
    expect(prompt).not.toContain('more lines');
    expect(parseMenu(screen('subagent-command'))!.prompt).toMatch(/^Bash command · from the general-purpose agent[\s\S]*Dangerous rm operation/);
  });

  it('keeps the key when only the cursor moves', () => {
    const rows = screen('command');
    const moved = rows.map((r) => (r.includes('1. Yes') ? '   1. Yes' : r.includes('4. No') ? ' ❯ 4. No' : r));
    expect(parseMenu(moved)).toMatchObject({ selected: 3, key: parseMenu(rows)!.key });
  });

  it.each(['no-slash-list', 'no-slash-filter', 'no-settings-panel', 'no-codex-idle', 'no-idle', 'no-list-in-answer', 'no-codex-draft'])('%s is not a menu', (name) => {
    expect(parseMenu(screen(name))).toBeNull();
  });
});
