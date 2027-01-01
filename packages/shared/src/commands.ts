// Slash commands offered in the message box. The CLI of each agent lists what is
// installed for a folder; what it leaves out or Saidone does itself is listed here.

import type { AgentCli } from './types.js';

export type CommandSource = 'saidone' | 'builtin' | 'project' | 'user' | 'plugin';
/** Done by Saidone: inside the CLI these would leave Saidone behind, with another session or model than it shows. */
export type CommandAction = 'new' | 'model' | 'permissions';

export interface SlashCommand {
  /** What goes into the message, with its sign: "/compact", "$pdf". */
  name: string;
  description: string;
  /** What can follow it, e.g. "[low|high]". */
  hint: string;
  source: CommandSource;
  aliases?: string[];
  action?: CommandAction;
  /** Its answer is drawn on the terminal and nowhere else. */
  terminal?: boolean;
}

export interface CommandList {
  commands: SlashCommand[];
  /** False when only the built-in ones are known. */
  detected: boolean;
  note: string | null;
}

const ACTIONS: SlashCommand[] = [
  { name: '/clear', description: '新建对话，当前对话保留', hint: '', source: 'saidone', aliases: ['/new', '/reset'], action: 'new' },
  { name: '/model', description: '切换模型和推理强度', hint: '', source: 'saidone', aliases: ['/effort', '/fast'], action: 'model' },
  { name: '/permissions', description: '切换权限', hint: '', source: 'saidone', aliases: ['/allowed-tools', '/approvals'], action: 'permissions' },
];

/** In this order, before the others; null keeps the CLI's own description. */
const CLAUDE: Array<[name: string, description: string | null, terminal?: boolean]> = [
  ['compact', '压缩上下文，可以写要保留什么'],
  ['context', '查看上下文占用'],
  ['usage', '查看额度和花费', true],
  ['code-review', '检查当前改动有没有问题'],
  ['simplify', '精简刚改过的代码'],
  ['security-review', '检查当前改动的安全问题'],
  ['init', '分析项目，生成 CLAUDE.md'],
  ['goal', '设一个目标，做到为止'],
  ['loop', '按间隔重复执行一条提示或命令'],
  ['recap', '用一句话总结当前对话'],
  ['btw', '顺便问一句，不打断当前任务', true],
  ['plan', '打开计划模式，或查看计划', true],
  ['tasks', '查看和管理后台任务', true],
  ['memory', '编辑 CLAUDE.md 和记忆', true],
  ['skills', '查看可用的技能', true],
  ['mcp', '管理 MCP 服务', true],
  ['hooks', '查看钩子配置', true],
  ['export', '导出这段对话', true],
  ['config', '查看和修改设置', true],
  ['doctor', null],
];
/** Listed by the CLI, but internal, gone, or about the look of its own window. */
const HIDDEN = new Set(['clear', 'model', 'effort', 'fast', 'permissions', 'agents', 'color', 'focus', 'rename', 'heapdump', 'extra-usage',
  'workflow-launch-exec', 'auto-mode-setup', 'run-skill-generator', 'output-style', 'resume', 'rewind', 'exit']);

const CODEX: Array<[name: string, description: string, hint?: string, terminal?: boolean]> = [
  ['compact', '压缩上下文'],
  ['review', '检查当前改动有没有问题', '[要重点看什么]'],
  ['init', '分析项目，生成 AGENTS.md'],
  ['plan', '切换到计划模式', '', true],
  ['goal', '设置或查看长任务的目标', '[目标]', true],
  ['status', '查看会话配置和 token 用量', '', true],
  ['diff', '查看 git 改动，包括新文件', '', true],
  ['recap', '总结当前对话'],
  ['skills', '查看和使用技能', '', true],
  ['mcp', '查看 MCP 工具', '[verbose]', true],
  ['hooks', '查看和管理钩子', '', true],
  ['memories', '设置记忆', '', true],
  ['ps', '查看后台终端', '', true],
  ['stop', '停止全部后台终端', '', true],
];

const builtin = (name: string, description: string, hint = '', terminal = false): SlashCommand =>
  ({ name, description, hint, source: 'builtin', ...(terminal ? { terminal } : {}) });

/** What can be said without asking the device. */
export function knownCommands(agent: AgentCli): SlashCommand[] {
  if (agent === 'claude') return [...ACTIONS, ...CLAUDE.filter(([, d]) => d).map(([n, d, t]) => builtin(`/${n}`, d!, '', t))];
  if (agent === 'codex') return [...ACTIONS, ...CODEX.map(([n, d, h, t]) => builtin(`/${n}`, d, h, t))];
  return ACTIONS;
}

const text = (v: unknown, max: number) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '');
const NAME = /^[\p{L}\p{N}][\p{L}\p{N}:._-]{0,100}$/u;

/** From the answer of `claude` to an "initialize" request. */
export function claudeCommands(listed: unknown): SlashCommand[] {
  const found = new Map<string, SlashCommand>();
  for (const raw of Array.isArray(listed) ? listed as Array<Record<string, unknown>> : []) {
    const name = text(raw?.name, 120);
    if (!NAME.test(name) || HIDDEN.has(name)) continue;
    const ending = typeof raw.descriptionEnding === 'string' ? raw.descriptionEnding : '';
    const full = typeof raw.description === 'string' ? raw.description : '';
    const source: CommandSource = raw.builtin ? 'builtin' : name.includes(':') || raw.source === 'plugin' ? 'plugin' : raw.source === 'project' || raw.source === 'local' ? 'project' : 'user';
    const aliases = (Array.isArray(raw.aliases) ? raw.aliases : []).filter((a): a is string => typeof a === 'string' && NAME.test(a)).map((a) => `/${a}`);
    found.set(name, {
      name: `/${name}`, hint: text(raw.argumentHint, 200), source,
      description: text(raw.menuDescription, 300) || text(ending && full.endsWith(ending) ? full.slice(0, -ending.length) : full, 300),
      ...(aliases.length ? { aliases } : {}),
    });
  }
  const first = CLAUDE.flatMap(([name, description, terminal]): SlashCommand[] => {
    const own = found.get(name);
    found.delete(name);
    if (!own && !description) return [];
    return [{ ...(own ?? builtin(`/${name}`, '')), description: description ?? own!.description, ...(terminal ? { terminal } : {}) }];
  });
  const rest = [...found.values()];
  return [...ACTIONS, ...first, ...['project', 'user', 'plugin', 'builtin'].flatMap((s) => rest.filter((c) => c.source === s))];
}

/** From Codex's "skills/list". Skills are called by "$name" there. */
export function codexCommands(data: unknown): SlashCommand[] {
  const skills = new Map<string, SlashCommand>();
  for (const folder of Array.isArray(data) ? data as Array<Record<string, unknown>> : []) {
    for (const s of Array.isArray(folder?.skills) ? folder.skills as Array<Record<string, unknown>> : []) {
      const name = text(s?.name, 120);
      if (!NAME.test(name) || s.enabled === false || skills.has(name)) continue;
      const face = (s.interface ?? {}) as Record<string, unknown>;
      skills.set(name, {
        name: `$${name}`, hint: '', source: s.pluginId ? 'plugin' : s.scope === 'repo' ? 'project' : s.scope === 'system' ? 'builtin' : 'user',
        description: text(face.shortDescription, 300) || text(s.description, 300),
      });
    }
  }
  const rest = [...skills.values()];
  return [...knownCommands('codex'), ...['project', 'user', 'plugin', 'builtin'].flatMap((s) => rest.filter((c) => c.source === s))];
}

/** "/name" and what follows. A path such as /Users/me is not a command. */
export const isCommand = (message: string): boolean => /^\s*\/[\p{L}\p{N}][\p{L}\p{N}:._-]*(?=\s|$)/u.test(message);

/** Claude takes a pasted text of several lines for an ordinary message, even when it starts with a command. */
export const commandLine = (message: string): string => message.trim().replace(/\s*\n\s*/g, ' ');

const rankOf = (c: SlashCommand, q: string): number => {
  const names = [c.name, ...(c.aliases ?? [])].map((n) => n.slice(1).toLowerCase());
  if (names[0] === q) return 6;
  if (names.includes(q)) return 5;
  if (names[0].startsWith(q)) return 4;
  if (names.some((n) => n.startsWith(q) || n.split(/[:._-]/).some((part) => part.startsWith(q)))) return 3;
  if (names.some((n) => n.includes(q))) return 2;
  return c.description.toLowerCase().includes(q) ? 1 : 0;
};

/** What was typed so far, when it can still become a command; otherwise null. */
export const commandQuery = (draft: string, agent: AgentCli): string | null =>
  (agent === 'codex' ? /^[/$][^\s/$]*$/ : /^\/[^\s/]*$/).test(draft) ? draft : null;

/** Those that fit, the best first; equal ones stay in order. */
export function findCommands(list: readonly SlashCommand[], typed: string): SlashCommand[] {
  const q = typed.slice(1).toLowerCase();
  // "$" only means skills; "/" shows both, as it is the sign people know.
  const these = typed.startsWith('$') ? list.filter((c) => c.name.startsWith('$')) : [...list];
  if (!q) return these;
  return these.map((c) => ({ c, fit: rankOf(c, q) })).filter((x) => x.fit).sort((a, b) => b.fit - a.fit).map((x) => x.c);
}

/** What Saidone does itself when exactly this was typed. */
export const commandAction = (draft: string): CommandAction | null =>
  ACTIONS.find((c) => [c.name, ...c.aliases!].includes(draft.trim()))?.action ?? null;
