// Claude's Agent tool takes only a family name ("opus") for the model. An exact
// version needs a subagent type of its own, which is a small file in the user's
// Claude folder. Claude Code watches that folder, so a running chat sees it too.

import { laneAgentName } from '@relay/shared';
import type { HostExec } from '../runners/detached.js';
import { shellQuote } from '../runners/remote/ssh-control.js';

/** How long Claude Code may take to notice a new file. */
const NOTICE_MS = 4_000;

const definition = (model: string) => `---
name: ${laneAgentName(model)}
description: Saidone 用 ${model} 写代码的子代理。只在 Saidone 的消息点名要它时使用。
model: ${JSON.stringify(model)}
---
You are an agent for Claude Code. Use the tools available to complete the task you were given, fully and exactly as described. Follow the rules stated in the task. When you are done, report concisely what was done and how it was verified.
`;

/** Makes sure the types for these models exist on the executor; waits only when one is new. */
export async function prepareLaneAgents(exec: HostExec, models: string[], noticeMs = NOTICE_MS): Promise<void> {
  const files = [...new Set(models)].map((model) => {
    const file = `"$D"/${laneAgentName(model)}.md`;
    return `printf %s ${shellQuote(definition(model))} > "$D/.saidone-$$"
if cmp -s "$D/.saidone-$$" ${file}; then rm -f "$D/.saidone-$$"; else mv "$D/.saidone-$$" ${file} && echo @@new; fi`;
  });
  const res = await exec(`D="\${CLAUDE_CONFIG_DIR:-$HOME/.claude}/agents"; mkdir -p "$D" || exit 1\n${files.join('\n')}`);
  if (res.stdout.includes('@@new')) await new Promise((resolve) => setTimeout(resolve, noticeMs));
}
