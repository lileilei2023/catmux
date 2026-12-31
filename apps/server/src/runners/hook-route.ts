// How Claude's hooks reach Relay. The hook runs on the executor and must never
// slow Claude down; Relay may be restarting or the connection may be gone.
//
//   ~/.relay/hooks/<key>/{hook.sh,header,url,host,last-<claude session>}
//   ~/.relay/bin/relay-items, which finds its way to Relay through the same files
//
// `header` holds the token (0600), so it never shows on a command line. `url`
// changes with every new tunnel. `last-*` is an event that could not be
// delivered; only the newest per session matters, and it is sent on reconnect.

import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { RemoteHost } from '@relay/shared';
import { DEFAULT_RELAY_DB_PATH } from '../db/database.js';
import { ITEMS_SH } from './intake-command.js';
import { RELAY_CLAUDE_HOOK_EVENTS } from './native/hooks-bridge.js';
import { openReversePort, shellQuote, shellQuoteRemotePath, type ExecRemoteCommandOptions } from './remote/ssh-control.js';
import { shellExec, type ShellExec } from './tmux.js';

/** One token per database, so CLIs started before a restart can still report. */
export function loadHookToken(dbPath: string | undefined, env: NodeJS.ProcessEnv = process.env): string {
  if (env.RELAY_HOOK_TOKEN) return env.RELAY_HOOK_TOKEN;
  const db = dbPath ?? env.RELAY_DB_PATH ?? DEFAULT_RELAY_DB_PATH;
  const fresh = randomBytes(24).toString('hex');
  if (db === ':memory:') return fresh;
  const file = path.join(path.dirname(path.resolve(db)), 'hook-token');
  const read = () => {
    try { return fs.readFileSync(file, 'utf8').trim(); } catch { return ''; }
  };
  const known = read();
  if (/^[\w-]{16,}$/.test(known)) {
    fs.chmodSync(file, 0o600);
    return known;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${fresh}\n`, { mode: 0o600 });
  fs.chmodSync(file, 0o600);
  return fresh;
}

const HOOK_SH = `D=$(dirname "$0"); B=$(cat)
(
  S=$(printf %s "$B" | sed -n 's/.*"session_id":"\\([A-Za-z0-9-]*\\)".*/\\1/p' | head -n 1)
  U=$(cat "$D/url" 2>/dev/null)
  if [ -n "$U" ] && printf %s "$B" | curl --noproxy '*' --connect-timeout 1 -m 3 -fsS -H 'Content-Type: application/json' -H "@$D/header" --data-binary @- "$U"
  then rm -f "$D/last-$S"; else printf %s "$B" > "$D/last-$S"; fi
) </dev/null >/dev/null 2>&1 &
exit 0
`;

export interface HookRouteOptions {
  token: string;
  /** Relay's own port on 127.0.0.1. */
  port: number;
  stateDir: string;
  ssh?: ExecRemoteCommandOptions;
  env?: NodeJS.ProcessEnv;
}

export class HookRoute {
  private readonly dir: string;
  private readonly running = new Map<string, Promise<boolean>>();

  constructor(private readonly o: HookRouteOptions) {
    // Two Relays may share an executor; the token tells them apart and survives restarts.
    this.dir = `${o.stateDir}/hooks/${createHash('sha256').update(`relay-hooks:${o.token}`).digest('hex').slice(0, 12)}`;
  }

  /** The `hooks` part of Claude's settings. Holds no secret, and does nothing until the files are there. */
  settings(): Record<string, unknown> {
    const file = shellQuoteRemotePath(`${this.dir}/hook.sh`);
    const command = `[ -f ${file} ] && sh ${file} || true`;
    return Object.fromEntries(RELAY_CLAUDE_HOOK_EVENTS.map((name) => [name, [{ hooks: [{ type: 'command', command, timeout: 5 }] }]]));
  }

  /** Puts the files in place and makes sure the way back works. Call after each (re)connect. */
  prepare(host: RemoteHost | null): Promise<boolean> {
    const key = host?.id ?? '';
    let work = this.running.get(key);
    if (!work) {
      work = this.run(host).catch(() => false).finally(() => this.running.delete(key));
      this.running.set(key, work);
    }
    return work;
  }

  private async run(host: RemoteHost | null): Promise<boolean> {
    const exec = shellExec(host, this.o.ssh, this.o.env);
    const local = `http://127.0.0.1:${this.o.port}/api/hooks/claude`;
    if (!host) return this.check(exec, '', local);
    if (await this.check(exec, host.id)) return true;
    const port = await openReversePort(host, this.o.port, this.o.ssh);
    return port !== null && this.check(exec, host.id, `http://127.0.0.1:${port}/api/hooks/claude`);
  }

  /** Writes the files, optionally with a new address, then tries it and sends what was left over. */
  private async check(exec: ShellExec, hostId: string, url?: string): Promise<boolean> {
    const res = await exec(`umask 077
D=${shellQuoteRemotePath(this.dir)}
mkdir -p "$D" || exit 1
cat > "$D/header.$$" && mv "$D/header.$$" "$D/header"
cat > "$D/hook.sh.$$" <<'RELAY_HOOK'
${HOOK_SH}RELAY_HOOK
mv "$D/hook.sh.$$" "$D/hook.sh"
printf %s ${shellQuote(hostId)} > "$D/host"
X=${shellQuoteRemotePath(`${this.o.stateDir}/bin`)}
mkdir -p "$X" && cat > "$X/relay-items.$$" <<'RELAY_ITEMS' && chmod 700 "$X/relay-items.$$" && mv "$X/relay-items.$$" "$X/relay-items"
${ITEMS_SH}RELAY_ITEMS
${url ? `echo ${shellQuote(url)} > "$D/url.$$"; mv "$D/url.$$" "$D/url"` : ''}
U=$(cat "$D/url" 2>/dev/null)
[ -n "$U" ] || exit 3
post() { curl --noproxy '*' --connect-timeout 2 -m 4 -fsS -H 'Content-Type: application/json' -H "@$D/header" --data-binary @- "$U"; }
echo '{"hook_event_name":"RelayPing"}' | post | grep -q '"ok":true' || exit 3
for F in "$D"/last-*; do [ -f "$F" ] && post < "$F" >/dev/null && rm -f "$F"; done
echo @@ready`, { stdin: `X-Relay-Hook-Token: ${this.o.token}\n` });
    return res.stdout.includes('@@ready');
  }
}
