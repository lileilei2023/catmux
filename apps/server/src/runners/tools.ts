// What the executor really has: command-line tools, versions, sign-in. Read-only.

import {
  AGENT_MODEL_CATALOG, EFFORT_ORDER, deviceModel, fitEffort,
  type AgentCli, type AgentModelOption, type AgentModels, type DeviceModels, type EffortLevel, type RemoteHost, type ToolStatus,
} from '@relay/shared';
import { shellQuote, shellQuoteRemotePath, type ExecRemoteCommandOptions } from './remote/ssh-control.js';
import { shellExec, type ShellExec } from './tmux.js';

const CACHE_MS = 5 * 60_000;
/** A failure may be over soon. */
const FAILED_CACHE_MS = 30_000;
/** Too young to be worth a second look when a model is missing. */
const JUST_READ_MS = 10_000;
const EXPIRES_SOON_MS = 7 * 24 * 3600_000;
const NAMES: ToolStatus['name'][] = ['claude', 'codex', 'git', 'gh', 'tmux', 'node'];

export interface ToolsReport { tools: ToolStatus[]; checked_at: number }

function script(bins: Record<string, string>): string {
  const auth: Record<string, string> = { claude: 'auth status', codex: 'login status', gh: 'auth status' };
  // Side by side: some of these take a second or two each.
  return `W=$(mktemp -d) || exit 1
one() {
  command -v "$2" >/dev/null 2>&1 || return 0
  { if [ "$1" = tmux ]; then "$2" -V; else "$2" --version; fi; } </dev/null 2>/dev/null | grep '[0-9]' | head -n 1 > "$W/$1.version"
  [ -n "$3" ] && { "$2" $3 </dev/null > "$W/$1.auth" 2>&1; echo $? > "$W/$1.code"; }
  : > "$W/$1.found"
}
${NAMES.map((name) => `one ${name} ${shellQuoteRemotePath(bins[name] ?? name)} '${auth[name] ?? ''}' &`).join('\n')}
wait
for N in ${NAMES.join(' ')}; do
  [ -f "$W/$N.found" ] || { echo "@@$N missing"; continue; }
  echo "@@$N found $(cat "$W/$N.code" 2>/dev/null)"; cat "$W/$N.version"; echo "@@auth"; cat "$W/$N.auth" 2>/dev/null; echo
done
rm -rf "$W"; echo @@end`;
}

function claudeNote(auth: string): Pick<ToolStatus, 'signed_in' | 'note'> {
  let data: Record<string, unknown>;
  try {
    data = JSON.parse(auth.slice(auth.indexOf('{'), auth.lastIndexOf('}') + 1)) as Record<string, unknown>;
  } catch {
    return { signed_in: null, note: null };
  }
  if (data.loggedIn !== true) return { signed_in: false, note: '没有登录，请在执行机上运行 claude auth login' };
  const until = typeof data.loginExpiresAt === 'string' ? Date.parse(data.loginExpiresAt) : NaN;
  if (!(until - Date.now() < EXPIRES_SOON_MS)) return { signed_in: true, note: null };
  const left = until - Date.now();
  if (left <= 0) return { signed_in: false, note: '登录已过期，请在执行机上运行 claude auth login' };
  const hours = Math.floor(left / 3600_000);
  return { signed_in: true, note: `登录将在 ${hours >= 48 ? `${Math.floor(hours / 24)} 天` : `${Math.max(1, hours)} 小时`}后过期，请尽快重新登录` };
}

export function parseTools(stdout: string): ToolStatus[] | null {
  if (!stdout.includes('@@end')) return null;
  return NAMES.map((name): ToolStatus => {
    const block = new RegExp(`^@@${name} (missing|found) ?(\\d*)\\r?\\n([\\s\\S]*?)(?=^@@(?!auth))`, 'm').exec(stdout);
    if (!block || block[1] === 'missing') {
      const note = name === 'tmux' ? '没有 tmux 时，断线或 Saidone 重启会中止对话' : null;
      return { name, found: false, version: null, signed_in: null, note };
    }
    const [head = '', auth = ''] = block[3].split(/^@@auth\r?\n/m);
    const version = /\d+(?:\.\w+)+/.exec(head)?.[0] ?? (head.trim() || null);
    const base = { name, found: true, version };
    if (name === 'claude') return { ...base, ...claudeNote(auth) };
    if (name === 'codex' || name === 'gh') {
      if (block[2] === '0') return { ...base, signed_in: true, note: null };
      const missing = /not logged in|not logged into/i.test(auth) || (name === 'gh' && /invalid|failed to log in/i.test(auth) && !/timeout|connect/i.test(auth));
      // Codex can run on a provider of the user's own, which has no sign-in to report.
      if (name === 'codex' && missing) return { ...base, signed_in: null, note: '没有用 ChatGPT 账号登录；配置了自己的接口就不影响使用' };
      return { ...base, signed_in: missing ? false : null, note: missing ? '没有登录，请在执行机上运行 gh auth login' : null };
    }
    return { ...base, signed_in: null, note: null };
  });
}

// ---- Models ----
//
// Codex lists its models itself, with long instructions for each; its settings also
// hold addresses and keys. Only the fields needed here leave the device.

const PICK_NODE = `let s="";process.stdin.setEncoding("utf8").on("data",d=>s+=d).on("end",()=>{try{for(const m of JSON.parse(s).models)console.log("@@model "+JSON.stringify([m.slug,m.display_name,m.visibility,m.priority,(m.supported_reasoning_levels||[]).map(l=>l.effort)]))}catch{}})`;
const PICK_PYTHON = `import json,sys
try:
  for m in json.load(sys.stdin)["models"]: print("@@model "+json.dumps([m.get("slug"),m.get("display_name"),m.get("visibility"),m.get("priority"),[l.get("effort") for l in m.get("supported_reasoning_levels") or []]]))
except Exception: pass`;
/** The two settings above the first table, without looking into texts of several lines. */
const PICK_CONFIG = String.raw`BEGIN { q = sprintf("%c", 39); texts[1] = "\"\"\""; texts[2] = q q q }
inside { if (index($0, inside)) inside = ""; next }
/^[ \t]*\[\[?[^],]*\]\]?[ \t]*(#.*)?$/ { exit }
/^[ \t]*(model|model_reasoning_effort)[ \t]*=/ {
  key = $0; sub(/^[ \t]*/, "", key); sub(/[ \t]*=.*/, "", key)
  v = $0; sub(/^[^=]*=[ \t]*/, "", v); c = substr(v, 1, 1); v = substr(v, 2)
  if ((c == "\"" || c == q) && index(v, c) > 1) print "@@" (key == "model" ? "current" : "effort") " " substr(v, 1, index(v, c) - 1)
  next
}
{ for (i = 1; i <= 2; i++) { at = index($0, texts[i]); if (at && !index(substr($0, at + 3), texts[i])) { inside = texts[i]; break } } }`;

function modelScript(bin: string): string {
  return `cd "$HOME" 2>/dev/null
C="\${CODEX_HOME:-$HOME/.codex}/config.toml"; [ -f "$C" ] && awk ${shellQuote(PICK_CONFIG)} "$C" 2>/dev/null
B=${shellQuoteRemotePath(bin)}
pick() { if command -v node >/dev/null 2>&1; then node -e ${shellQuote(PICK_NODE)}; elif command -v python3 >/dev/null 2>&1; then python3 -c ${shellQuote(PICK_PYTHON)}; else cat >/dev/null; echo @@noreader; fi; }
if command -v "$B" >/dev/null 2>&1; then "$B" debug models </dev/null 2>/dev/null | pick; else echo @@missing; fi
echo @@end`;
}

const MODEL_ID = /^[\w.:/@+[\]-]{1,120}$/;
const modelId = (v: unknown) => (typeof v === 'string' && MODEL_ID.test(v) && !v.includes('://') ? v : null);
const effortOf = (v: unknown) => EFFORT_ORDER.find((x) => x === v) ?? null;

const builtIn = (agent: AgentCli, note: string): AgentModels => ({
  agent, detected: false, models: AGENT_MODEL_CATALOG.filter((m) => m.agent === agent), current: null, current_effort: null, note,
});

export function parseCodexModels(stdout: string): AgentModels {
  const lines = stdout.split(/\r?\n/);
  const after = (mark: string) => lines.filter((x) => x.startsWith(`${mark} `)).map((x) => x.slice(mark.length + 1));
  const current = modelId(after('@@current')[0]);
  const current_effort = effortOf(after('@@effort')[0]);
  const found: Array<{ option: AgentModelOption; priority: number }> = [];
  for (const line of after('@@model')) {
    let row: unknown;
    try { row = JSON.parse(line); } catch { continue; }
    const [slug, name, visibility, priority, efforts] = Array.isArray(row) ? row as unknown[] : [];
    const id = modelId(slug);
    if (!id || found.some((x) => x.option.id === id)) continue;
    const known = AGENT_MODEL_CATALOG.find((m) => m.agent === 'codex' && m.id === id);
    const label = typeof name === 'string' && name.trim() && !name.includes('://') ? name.trim().slice(0, 80) : id;
    found.push({
      priority: typeof priority === 'number' ? priority : Infinity,
      option: {
        id, agent: 'codex', label: known?.label ?? label, ...(known?.description ? { description: known.description } : {}),
        ...(visibility === undefined || visibility === null || visibility === 'list' ? {} : { more: true }),
        efforts: Array.isArray(efforts) ? EFFORT_ORDER.filter((x) => efforts.includes(x)) : [],
      },
    });
  }
  if (!found.length) {
    const why = !lines.includes('@@end') ? '连不上这台设备' : lines.includes('@@missing') ? '这台设备上找不到 Codex'
      : lines.includes('@@noreader') ? '这台设备上没有 node 或 python3，读不出列表' : '这台设备的 Codex 没有列出模型，可能是版本太旧';
    return { ...builtIn('codex', `没有检测到模型：${why}，这是内置列表`), current, current_effort };
  }
  // Those without a place among the others stay in the device's own order.
  const models = found.sort((a, b) => (a.priority === b.priority ? 0 : a.priority - b.priority)).map((x) => x.option);
  return { agent: 'codex', detected: true, models, current, current_effort, note: null };
}

export class ToolChecker {
  private readonly models = new Map<string, DeviceModels>();
  private readonly readingModels = new Map<string, Promise<DeviceModels>>();
  private readonly reports = new Map<string, ToolsReport>();
  private readonly running = new Map<string, Promise<ToolsReport>>();
  private readonly paths = new Map<string, number>();

  constructor(private readonly ssh?: ExecRemoteCommandOptions, private readonly env?: NodeJS.ProcessEnv) {}

  private exec(host: RemoteHost | null): ShellExec {
    return shellExec(host, this.ssh, this.env);
  }

  private key(host: RemoteHost | null): string {
    // Not updated_at: that also changes when the device was merely looked at.
    return host ? JSON.stringify([host.id, host.host, host.port, host.username, host.identity_file, host.proxy_jump, host.claude_bin, host.codex_bin]) : '';
  }

  /** The last report, while it is still good. */
  peek(host: RemoteHost | null): ToolsReport | null {
    const known = this.reports.get(this.key(host));
    return known && Date.now() - known.checked_at < CACHE_MS ? known : null;
  }

  async check(host: RemoteHost | null, refresh = false): Promise<ToolsReport> {
    const key = this.key(host);
    const known = refresh ? null : this.peek(host);
    if (known) return known;
    let work = this.running.get(key);
    if (!work) {
      work = this.read(host).then((report) => {
        this.reports.set(key, report);
        return report;
      }).finally(() => this.running.delete(key));
      this.running.set(key, work);
    }
    return work;
  }

  private async read(host: RemoteHost | null): Promise<ToolsReport> {
    const bins = host ? { claude: host.claude_bin || 'claude', codex: host.codex_bin || 'codex' } : {};
    const res = await this.exec(host)(script(bins as Record<string, string>), { timeoutMs: 25_000 });
    const tools = parseTools(res.stdout);
    if (!tools) throw new Error(`检查执行机失败：${res.stderr.trim().slice(0, 300) || `退出码 ${res.exitCode}`}`);
    return { tools, checked_at: Date.now() };
  }

  /** The models of each agent there. Never throws: what cannot be asked comes from the built-in list. */
  async listModels(host: RemoteHost | null, refresh = false): Promise<DeviceModels> {
    const key = this.key(host);
    const known = this.models.get(key);
    const good = known?.agents.some((x) => x.detected) ? CACHE_MS : FAILED_CACHE_MS;
    if (!refresh && known && Date.now() - known.checked_at < good) return known;
    let work = this.readingModels.get(key);
    if (!work) {
      work = this.exec(host)(modelScript(host?.codex_bin?.trim() || 'codex'), { timeoutMs: 20_000 })
        .then((res) => res.stdout, () => '')
        .then((stdout) => {
          const report: DeviceModels = {
            agents: [
              builtIn('claude', 'Claude Code 不能列出这台设备可用的模型，这是内置列表'),
              parseCodexModels(stdout),
              builtIn('agy', '没有按设备检测 Antigravity 的模型，这是内置列表'),
            ],
            checked_at: Date.now(),
          };
          this.models.set(key, report);
          return report;
        }).finally(() => this.readingModels.delete(key));
      this.readingModels.set(key, work);
    }
    return work;
  }

  /**
   * What to ask of Codex on this device. `missing`: it does not have that model.
   * null when the device could not be asked, so nothing is known.
   */
  async fitCodex(host: RemoteHost | null, model: string | null, effort: EffortLevel): Promise<{ model: string | null; effort: EffortLevel; effortKnown: boolean; missing: boolean } | null> {
    const codex = async (refresh: boolean) => {
      const { agents, checked_at } = await this.listModels(host, refresh);
      return { list: agents.find((x) => x.agent === 'codex' && x.detected), checked_at };
    };
    // An older list will do, unless the model is not in it.
    const old = this.models.get(this.key(host));
    let list = old?.agents.find((x) => x.agent === 'codex' && x.detected);
    let checkedAt = old?.checked_at ?? 0;
    if (!list) ({ list, checked_at: checkedAt } = await codex(false));
    if (list && model && !deviceModel(list, model) && Date.now() - checkedAt > JUST_READ_MS) ({ list } = await codex(true));
    if (!list) return null;
    const id = model ? deviceModel(list, model) : null;
    const used = id ?? list.current;
    const efforts = list.models.find((m) => m.id === used)?.efforts;
    return { model: id, effort: fitEffort(effort, efforts), effortKnown: Boolean(efforts?.length), missing: Boolean(model) && !id };
  }

  /** True only when the executor answered that the command is not there. */
  async isMissing(host: RemoteHost | null, bin: string): Promise<boolean> {
    const key = `${this.key(host)}:${bin}`;
    if (Date.now() - (this.paths.get(key) ?? 0) < CACHE_MS) return false;
    const res = await this.exec(host)(`if command -v ${shellQuoteRemotePath(bin)} >/dev/null 2>&1; then echo @@yes; else echo @@no; fi`);
    if (res.stdout.includes('@@yes')) this.paths.set(key, Date.now());
    return res.stdout.includes('@@no');
  }
}
