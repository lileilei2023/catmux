// What the executor really has: command-line tools, versions, sign-in. Read-only.

import type { RemoteHost, ToolStatus } from '@relay/shared';
import { shellQuoteRemotePath, type ExecRemoteCommandOptions } from './remote/ssh-control.js';
import { shellExec, type ShellExec } from './tmux.js';

const CACHE_MS = 5 * 60_000;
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
      const note = name === 'tmux' ? '没有 tmux 时，断线或 Relay 重启会中止对话' : null;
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

export class ToolChecker {
  private readonly reports = new Map<string, ToolsReport>();
  private readonly running = new Map<string, Promise<ToolsReport>>();
  private readonly paths = new Map<string, number>();

  constructor(private readonly ssh?: ExecRemoteCommandOptions, private readonly env?: NodeJS.ProcessEnv) {}

  private exec(host: RemoteHost | null): ShellExec {
    return shellExec(host, this.ssh, this.env);
  }

  private key(host: RemoteHost | null): string {
    return host ? `${host.id}:${host.updated_at}` : '';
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

  /** True only when the executor answered that the command is not there. */
  async isMissing(host: RemoteHost | null, bin: string): Promise<boolean> {
    const key = `${this.key(host)}:${bin}`;
    if (Date.now() - (this.paths.get(key) ?? 0) < CACHE_MS) return false;
    const res = await this.exec(host)(`if command -v ${shellQuoteRemotePath(bin)} >/dev/null 2>&1; then echo @@yes; else echo @@no; fi`);
    if (res.stdout.includes('@@yes')) this.paths.set(key, Date.now());
    return res.stdout.includes('@@no');
  }
}
