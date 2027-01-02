// Claude's Agent tool takes only a family name ("opus") for the model. An exact
// version needs a subagent type of its own, and so does a helper that may only
// read: a small file in the user's Claude folder. Claude Code watches that
// folder, so a running chat sees it too, from the next message that reaches it
// (docs/orchestration-probe.md).

import { laneAgentName, READ_ONLY_TOOLS, readOnlyAgentName } from '@relay/shared';
import type { HostExec } from '../runners/detached.js';
import { shellQuote } from '../runners/remote/ssh-control.js';

/** Measured: a message 0.8s after the file did not see the type, 1.8s after did. */
const NOTICE_MS = 8_000;

export interface AgentType {
  /** Exact version; left out, the chat's own model. */
  model?: string;
  /** Read, Grep and Glob, nothing else. */
  readOnly?: boolean;
}

export const agentTypeName = ({ model, readOnly }: AgentType): string => (readOnly ? readOnlyAgentName(model) : laneAgentName(model!));

const definition = (type: AgentType) => `---
name: ${agentTypeName(type)}
description: ${type.readOnly ? `Saidone 只读${type.model ? `（${type.model}）` : ''}的子代理` : `Saidone 用 ${type.model} 写代码的子代理`}。只在 Saidone 的消息点名要它时使用。
${type.model ? `model: ${JSON.stringify(type.model)}\n` : ''}${type.readOnly ? `tools: ${READ_ONLY_TOOLS.join(', ')}\n` : ''}---
You are an agent for Claude Code. Use the tools available to complete the task you were given, fully and exactly as described. Follow the rules stated in the task. When you are done, report concisely what was done and how it was verified.
`;

/**
 * What Claude Code answers when it does not know a type: the subagent was not started, so asking again cannot
 * start it twice. A chat whose agents folder did not exist when it began says this the first time.
 */
export const TYPE_NOT_FOUND = /Agent type '(saidone-[\w.-]+)' not found/;

/** When a chat that was open then can use it: by executor and file. */
const readyAt = new Map<string, number>();

/**
 * Makes sure these types exist on the executor, and returns only once a running chat can have noticed the new ones.
 * Throws with the reason when they cannot be written.
 */
export async function prepareAgentTypes(exec: HostExec, types: AgentType[], options: {
  noticeMs?: number; host?: string;
  /** A chat did not find one: write it anew, so that there is a change to notice. */
  rewrite?: boolean;
  /** Ahead of need: do not hold the caller up. Whoever needs it soon after still waits. */
  ahead?: boolean;
} = {}): Promise<void> {
  const { noticeMs = NOTICE_MS, host = '', rewrite = false, ahead = false } = options;
  const files = [...new Map(types.map((type) => [agentTypeName(type), type])).values()].map((type) => {
    const file = `"$D"/${agentTypeName(type)}.md`;
    return `printf %s ${shellQuote(definition(type))} > "$D/.saidone-$$" || exit 1
if ${rewrite ? 'false && ' : ''}cmp -s "$D/.saidone-$$" ${file}; then rm -f "$D/.saidone-$$"; echo "@@old $D/${agentTypeName(type)}"; else mv "$D/.saidone-$$" ${file} || exit 1; echo "@@new $D/${agentTypeName(type)}"; fi`;
  });
  if (!files.length && !ahead) return;
  const res = await exec(`D="\${CLAUDE_CONFIG_DIR:-$HOME/.claude}/agents"; mkdir -p "$D" || exit 1\n${files.join('\n')}`);
  if (res.exitCode !== 0) throw new Error(`子代理类型写不进执行机的 ~/.claude/agents：${res.stderr.trim().slice(0, 300) || `退出码 ${res.exitCode}`}`);
  let until = 0;
  for (const [, state, name] of res.stdout.matchAll(/^@@(new|old) (.+)$/gm)) {
    const key = `${host}:${name}`;
    if (state === 'new') readyAt.set(key, Date.now() + noticeMs);
    until = Math.max(until, readyAt.get(key) ?? 0);
  }
  if (!ahead && until > Date.now()) await new Promise((resolve) => setTimeout(resolve, until - Date.now()));
}

/** The types that write code, on exactly these models. */
export const prepareLaneAgents = (exec: HostExec, models: string[], noticeMs?: number, host?: string, rewrite?: boolean): Promise<void> =>
  prepareAgentTypes(exec, models.map((model) => ({ model })), { noticeMs, host, rewrite });
