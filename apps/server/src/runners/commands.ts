// The slash commands and skills an agent has in one folder. Asked of its own CLI,
// which answers from disk: no model is called and nothing is spent.

import { claudeCommands, codexCommands, knownCommands, type AgentCli, type CommandList, type RemoteHost } from '@relay/shared';
import { shellQuote, shellQuoteRemotePath, type ExecRemoteCommandOptions } from './remote/ssh-control.js';
import { shellExec } from './tmux.js';

const CACHE_MS = 5 * 60_000;
/** A failure may be over soon. */
const FAILED_CACHE_MS = 30_000;
const KEEP = 100;

const line = (o: object) => shellQuote(JSON.stringify(o));

function claudeScript(bin: string, cwd: string): string {
  // Neither hooks nor MCP servers are needed for the list, and both can be slow or do something.
  return `cd ${shellQuoteRemotePath(cwd)} || exit 1
printf '%s\\n' ${line({ type: 'control_request', request_id: 'commands', request: { subtype: 'initialize' } })} | ${shellQuoteRemotePath(bin)} -p --input-format stream-json --output-format stream-json --verbose --no-session-persistence --strict-mcp-config --settings ${line({ disableAllHooks: true })} 2>/dev/null | grep '"control_response"'`;
}

function codexScript(bin: string, cwd: string): string {
  // The server ends with its input, so that stays open until the answer is there.
  return `cd ${shellQuoteRemotePath(cwd)} || exit 1
O=$(mktemp) || exit 1
{ printf '%s\\n' ${line({ id: 1, method: 'initialize', params: { clientInfo: { name: 'saidone', version: '1' } } })} ${line({ method: 'initialized' })} "{\\"id\\":2,\\"method\\":\\"skills/list\\",\\"params\\":{}}"
i=0; while [ $i -lt 75 ] && ! grep -q '^{"id":2,' "$O"; do sleep 0.2; i=$((i+1)); done; } | ${shellQuoteRemotePath(bin)} app-server > "$O" 2>/dev/null
grep '^{"id":2,' "$O"; rm -f "$O"`;
}

export function parseCommands(agent: AgentCli, stdout: string): CommandList | null {
  for (const row of stdout.split(/\r?\n/)) {
    if (!row.startsWith('{')) continue;
    let d: Record<string, any>;
    try { d = JSON.parse(row) as Record<string, any>; } catch { continue; }
    if (agent === 'claude' && Array.isArray(d.response?.response?.commands)) return { commands: claudeCommands(d.response.response.commands), detected: true, note: null };
    if (agent === 'codex' && Array.isArray(d.result?.data)) return { commands: codexCommands(d.result.data), detected: true, note: null };
  }
  return null;
}

export class CommandLister {
  private readonly known = new Map<string, { at: number; list: CommandList }>();
  private readonly reading = new Map<string, Promise<CommandList>>();

  constructor(private readonly ssh?: ExecRemoteCommandOptions, private readonly env?: NodeJS.ProcessEnv) {}

  /** Never throws: what cannot be asked comes from the built-in list. */
  async list(host: RemoteHost | null, agent: AgentCli, cwd: string, refresh = false): Promise<CommandList> {
    if (agent !== 'claude' && agent !== 'codex') return { commands: knownCommands(agent), detected: false, note: null };
    const bin = (agent === 'claude' ? host?.claude_bin : host?.codex_bin)?.trim() || agent;
    const key = JSON.stringify([host?.id, host?.host, host?.port, host?.username, bin, agent, cwd]);
    const known = this.known.get(key);
    if (!refresh && known && Date.now() - known.at < (known.list.detected ? CACHE_MS : FAILED_CACHE_MS)) return known.list;
    let work = this.reading.get(key);
    if (!work) {
      const script = agent === 'claude' ? claudeScript(bin, cwd) : codexScript(bin, cwd);
      work = shellExec(host, this.ssh, this.env)(script, { timeoutMs: 25_000 }).then((res) => parseCommands(agent, res.stdout), () => null).then((found) => {
        // An older answer is better than none.
        const list = found ?? (known?.list.detected ? known.list : { commands: knownCommands(agent), detected: false, note: '没读到这台设备上的技能，这里只有内置命令' });
        this.known.delete(key);
        this.known.set(key, { at: found ? Date.now() : Date.now() - CACHE_MS + FAILED_CACHE_MS, list });
        if (this.known.size > KEEP) this.known.delete(this.known.keys().next().value!);
        return list;
      }).finally(() => this.reading.delete(key));
      this.reading.set(key, work);
    }
    return work;
  }
}
