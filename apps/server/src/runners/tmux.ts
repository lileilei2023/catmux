// Keeps a CLI running on the executor inside tmux, so that a dropped SSH
// connection or a Relay restart only cuts the view, not the work.
//
// Relay uses its own tmux server (-L relay) with its own configuration and never
// talks to the user's. Files on the executor: ~/.relay/{tmux.conf,cli/<session>.*}

import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type { AgentCli, MessageOutbox, RemoteHost, RunnerCallbacks } from '@relay/shared';
import { claudeView, IN_AGENT_FUNCTION, stepToMain, type BackStep } from './claude-view.js';
import { PromptQueue } from './prompt-queue.js';
import type { PtyExitInfo, PtyProcess } from './native/pty-process.js';
import {
  execRemoteCommand, loginCommand, shellQuote, shellQuoteRemotePath, type ExecRemoteCommandOptions,
} from './remote/ssh-control.js';

// ---- Running scripts on the executor ----

export interface ShellResult { exitCode: number; stdout: string; stderr: string }
export type ShellExec = (script: string, opts?: { stdin?: string; timeoutMs?: number }) => Promise<ShellResult>;

/** The user's login shell only supplies PATH; it may not be POSIX. */
export function posixCommand(script: string): string {
  return loginCommand(`exec /bin/sh -c ${shellQuote(script)}`);
}

export function shellExec(host: RemoteHost | null, ssh: ExecRemoteCommandOptions = {}, env?: NodeJS.ProcessEnv): ShellExec {
  const maxBuffer = 256 * 1024 * 1024;
  if (host) {
    return (script, opts) => execRemoteCommand(host, posixCommand(script), {
      ...ssh, maxBuffer, stdin: opts?.stdin, timeoutMs: opts?.timeoutMs ?? ssh.timeoutMs,
    });
  }
  return (script, opts) => new Promise((resolve) => {
    const child = execFile('/bin/sh', ['-c', posixCommand(script)], {
      timeout: opts?.timeoutMs ?? 15_000, maxBuffer, env: { ...process.env, ...env },
    }, (err, stdout, stderr) => resolve({
      exitCode: err ? (typeof err.code === 'number' ? err.code : 124) : 0,
      stdout: String(stdout), stderr: String(stderr) || (err?.message ?? ''),
    }));
    child.stdin?.on('error', () => {});
    child.stdin?.end(opts?.stdin ?? '');
  });
}

// ---- Scripts ----

export interface TmuxOptions {
  /** tmux -L name. */
  socket: string;
  /** Relay's folder on the executor; may start with "~/". */
  stateDir: string;
}

export function relayStateDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.RELAY_STATE_DIR || '~/.relay';
}

/** RELAY_TMUX=0 goes back to CLIs that live and die with the connection. */
export function tmuxOptionsFromEnv(env: NodeJS.ProcessEnv = process.env): TmuxOptions | undefined {
  return env.RELAY_TMUX === '0' ? undefined : { socket: env.RELAY_TMUX_SOCKET || 'relay', stateDir: relayStateDir(env) };
}

export function tmuxSessionName(sessionId: string): string {
  return `relay-${sessionId.replace(/[^\w-]/g, '_')}`;
}

// Every key belongs to the CLI. Without the alternate screen, scrolled lines
// stay in the terminal's own scrollback.
const TMUX_CONF = `set -g status off
set -g prefix None
set -g prefix2 None
unbind -a -T prefix
unbind -a -T root
set -g mouse off
set -g history-limit 50000
set -g escape-time 0
set -g focus-events on
set -g default-shell /bin/sh
set -g default-terminal screen-256color
set -ga terminal-overrides ",*:Tc,*:smcup@:rmcup@"
`;

const HISTORY_LINES = 500;
const mark = (value: string) => `printf '\\033]7717;%s\\007' ${value}`;

function prelude(o: TmuxOptions, sessionId: string): string {
  return `umask 077
unset TMUX TMUX_PANE
TERM=xterm-256color; export TERM
D=${shellQuoteRemotePath(o.stateDir)}
S=${shellQuote(tmuxSessionName(sessionId))}
T() { tmux -u -L ${shellQuote(o.socket)} -f "$D/tmux.conf" "$@"; }
attach() {
  # Taking the terminal over, tmux drops what was not read yet, and on a busy machine that is the mark
  # below. So tmux says it as well, right after that; the option also reaches a server from before.
  T set-option -s 'terminal-overrides[90]' '*:smcup=\\E]7717;tmux\\007' 2>/dev/null
  ${mark('tmux')}
  exec tmux -u -L ${shellQuote(o.socket)} -f "$D/tmux.conf" attach-session -t "=$S"
}
# Lines that scrolled away, pushed above the screen tmux is about to draw.
past() {
  P=$(T capture-pane -p -e -S -${HISTORY_LINES} -E -1 -t "=$S:" 2>/dev/null); [ -n "$P" ] || return 0
  printf '%s\\033[0m\\n' "$P"; N=$1; while [ "$N" -gt 0 ]; do echo; N=$((N - 1)); done
}
`;
}

export interface LaunchOptions {
  sessionId: string;
  cwd: string;
  /** Shell command that ends up as the CLI. */
  command: string;
  cols: number;
  rows: number;
  /** Script that runs before a new CLI starts; its failure does not matter. */
  prepare?: string;
  /** Replace a CLI that is still running from before. */
  fresh?: boolean;
}

/** Joins the running CLI, or starts it. Without tmux it runs directly in this connection. */
export function launchScript(o: TmuxOptions, l: LaunchOptions): string {
  return `${prelude(o, l.sessionId)}cd ${shellQuoteRemotePath(l.cwd)} || exit 1
prepare() { (
${l.prepare || ':'}
) </dev/null >/dev/null 2>&1; }
if command -v tmux >/dev/null 2>&1 && mkdir -p "$D/cli"; then
  cat > "$D/tmux.conf.$$" <<'RELAY_CONF'
${TMUX_CONF}RELAY_CONF
  mv "$D/tmux.conf.$$" "$D/tmux.conf"
${l.fresh ? '  T kill-session -t "=$S" 2>/dev/null\n' : ''}  if T has-session -t "=$S" 2>/dev/null; then past ${l.rows}; attach; fi
  prepare
  rm -f "$D/cli/$S.exit"
  # TMUX is unset so that a "tmux" the agent runs reaches the user's server, not this one.
  cat > "$D/cli/$S.sh" <<'RELAY_RUN'
unset TMUX TMUX_PANE
echo $$ > "\${3%.exit}.pid"
PATH=$1; SHELL=$2; COLORTERM=truecolor; export PATH SHELL COLORTERM
"$SHELL" -lc ${shellQuote(l.command)}
echo $? > "$3"
RELAY_RUN
  if T new-session -d -s "$S" -x ${l.cols} -y ${l.rows} /bin/sh "$D/cli/$S.sh" "$PATH" "\${SHELL:-/bin/sh}" "$D/cli/$S.exit"; then attach; fi
fi
prepare
${mark('direct')}
# The CLI is this process from here on; Saidone finds its files through it.
mkdir -p "$D/cli" 2>/dev/null && echo $$ > "$D/cli/$S.pid" 2>/dev/null
${loginCommand(l.command)}`;
}

/** Joins the CLI only if it still runs; never starts one. */
export function attachScript(o: TmuxOptions, sessionId: string, historyRows = 0): string {
  return `${prelude(o, sessionId)}command -v tmux >/dev/null 2>&1 || exit 1
if ERR=$(LC_ALL=C T has-session -t "=$S" 2>&1); then ${historyRows ? `past ${historyRows}; ` : ''}attach; fi
# A permission, configuration or connection error is not evidence of deletion.
case "$ERR" in
  *"can't find session"*|*"no sessions"*|*"no server running"*|*"No such file or directory"*|*"Connection refused"*) ;;
  *) printf '%s\\n' "$ERR" >&2; exit 1 ;;
esac
${mark('"gone;$(cat "$D/cli/$S.exit" 2>/dev/null)"')}`;
}

/** Prints the pid that the CLI's processes descend from: the tmux pane, else the one recorded without tmux. */
export function cliRootScript(o: TmuxOptions, sessionId: string): string {
  return `${prelude(o, sessionId)}T display-message -p -t "=$S:" '#{pane_pid}' 2>/dev/null || cat "$D/cli/$S.pid"`;
}

export function endScript(o: TmuxOptions, sessionId: string): string {
  return `${prelude(o, sessionId)}command -v tmux >/dev/null 2>&1 || exit 0
T kill-session -t "=$S" 2>/dev/null
rm -f "$D/cli/$S.sh" "$D/cli/$S.exit" "$D/cli/$S.msg" "$D/cli/$S.pid"
! T has-session -t "=$S" 2>/dev/null`;
}

/**
 * Ends a shell with everything that was started in it, also what ignores the closing
 * terminal ("nohup", "&"). The list is made first: afterwards nothing leads to them.
 */
export function endShellScript(o: TmuxOptions, id: string): string {
  return `${prelude(o, id)}command -v tmux >/dev/null 2>&1 || exit 0
at() { T display-message -p -t "=$S:" "$1" 2>/dev/null; }
TTY=$(at '#{pane_tty}'); P=
if [ -n "$TTY" ]; then
  P=$({ ps -t "\${TTY#/dev/}" -o pid=; ps -A -o pid=,ppid= | awk -v root="$(at '#{pane_pid}')" '
    { parent[$1] = $2 } END { for (p in parent) { q = p; for (n = 0; q in parent && q != root && n < 64; n++) q = parent[q]; if (q == root) print p } }'; } 2>/dev/null | sort -un)
fi
T kill-session -t "=$S" 2>/dev/null
rm -f "$D/cli/$S.sh" "$D/cli/$S.exit" "$D/cli/$S.msg" "$D/cli/$S.pid"
[ -z "$P" ] || { kill -HUP $P; kill -TERM $P; sleep 0.4; kill -KILL $P; } 2>/dev/null
! T has-session -t "=$S" 2>/dev/null`;
}

// Claude's input line: a rule, then the prompt sign and a no-break space. Menus
// use an ordinary space, and hide the input line.
const READY = `ready() { T capture-pane -p -t "=$S:" 2>/dev/null | LC_ALL=C grep -A1 "$(printf '\\342\\224\\200\\342\\224\\200\\342\\224\\200')" | LC_ALL=C grep -q "^$(printf '\\342\\235\\257\\302\\240')"; }
`;
const BUSY = 75;
const GONE = 76;
/** The screen shows one of the chat's subagents: typing or Esc would reach it. */
const IN_AGENT = 77;

/**
 * Types one message (stdin) into the CLI. Its id is stored in the tmux session in
 * the same step, so repeating the script after a lost reply does nothing.
 */
export function deliverScript(o: TmuxOptions, sessionId: string, m: { id: string; multiline: boolean; claude: boolean; clearInput: boolean }): string {
  return `${prelude(o, sessionId)}${READY}${m.claude ? IN_AGENT_FUNCTION : ''}T has-session -t "=$S" 2>/dev/null || exit ${GONE}
[ "$(T show-options -qv -t "=$S:" @relay_sent 2>/dev/null)" = ${shellQuote(m.id)} ] && exit 0
${m.claude ? `ready || exit ${BUSY}\ninagent && exit ${IN_AGENT}\n` : ''}cat > "$D/cli/$S.msg" || exit 1
${m.clearInput ? 'T capture-pane -p -t "=$S:" | grep -q "esc to interrupt" || { T send-keys -t "=$S:" C-c; sleep 0.3; }\n' : ''}T load-buffer -b "$S" "$D/cli/$S.msg" \\; paste-buffer ${m.multiline ? '-p ' : ''}-r -d -b "$S" -t "=$S:" \\; set-option -t "=$S:" @relay_sent ${shellQuote(m.id)} || exit 1
rm -f "$D/cli/$S.msg"
sleep 0.15
T send-keys -t "=$S:" Enter`;
}

/**
 * Claude creates the transcript with the first message. Until then the id is only
 * reserved, and --resume would fail with "No conversation found".
 */
export function claudeResumeCommand(id: string, resume: string, start: string, projectsRoot?: string): string {
  const root = projectsRoot ? shellQuoteRemotePath(projectsRoot) : '"${CLAUDE_CONFIG_DIR:-$HOME/.claude}/projects"';
  return `if [ -n "$(find ${root} -maxdepth 2 -name ${shellQuote(`${id}.jsonl`)} 2>/dev/null)" ]; then ${resume}; else ${start}; fi`;
}

/** What to tell the user once the tmux session is gone. */
export function reportEnd(cb: RunnerCallbacks, agentCli: AgentCli, exitCode: number | null): void {
  if (exitCode === 0) return cb.onStatus('done', `${agentCli} exited`);
  if (exitCode !== null) return cb.onStatus('error', `${agentCli} exited with code ${exitCode}`);
  cb.onEvent({
    kind: 'system', createdAt: Date.now(),
    payload: { level: 'warn', code: 'cli_session_gone', message: '执行机上的对话进程已经不在，可能重启过，或在外面被结束。再发消息会从原来的记录接着开始。' },
  });
  cb.onStatus('interrupted', 'tmux session is gone');
}

/**
 * Stops Codex's current turn when Relay types into its terminal directly: Esc,
 * as Codex itself offers. Ctrl-C or a signal would end an idle Codex, and a
 * second Esc opens its history. False when no turn runs, so nothing is sent.
 */
export function stopCodexTurn(pty: PtyProcess, running: boolean | null): boolean {
  if (running === false) return false;
  pty.write('\x1b');
  return true;
}

/** Says why a Codex process ended and how to go on; the chat waits for the next message. */
export function reportCodexEnd(cb: RunnerCallbacks, end: { exitCode: number | null; signal?: string | null }, resumable: boolean): void {
  const goOn = resumable ? '再发消息或点终端上的「重新连接」，会接着原来的对话继续。' : '再发消息会开始一个新的 Codex 对话。';
  const { exitCode, signal = null } = end;
  const by = signal ?? (exitCode === 130 ? 'SIGINT' : exitCode === 143 ? 'SIGTERM' : exitCode === 137 ? 'SIGKILL' : exitCode === 129 ? 'SIGHUP' : null);
  let status: 'done' | 'interrupted' | 'error' = 'interrupted';
  let why: string;
  if (exitCode === 0 && !signal) {
    status = 'done';
    why = 'Codex 已经退出（例如在终端里输入了 /quit）。';
  } else if (by === 'SIGINT') {
    why = 'Codex 进程收到中断信号（Ctrl-C）后退出了。';
  } else if (by) {
    why = `Codex 进程被结束了（${by}），可能是在别处被关掉，或执行机回收了它。`;
  } else if (exitCode === null) {
    why = 'Codex 进程已经不在了，可能执行机重启过，或在外面被结束。';
  } else {
    status = 'error';
    why = `Codex 意外退出（退出码 ${exitCode}），展开终端可以看到它最后的输出。`;
  }
  const message = `${why}${goOn}`;
  if (status === 'error') return cb.onStatus('error', message);
  cb.onEvent({ kind: 'system', createdAt: Date.now(), payload: { level: 'warn', code: 'codex_exited', message } });
  cb.onStatus(status, message);
}

function keysScript(o: TmuxOptions, sessionId: string, keys: string, onlyInMenu = false, notInAgent = false): string {
  return `${prelude(o, sessionId)}${READY}${notInAgent ? IN_AGENT_FUNCTION : ''}T has-session -t "=$S" 2>/dev/null || exit ${GONE}
${onlyInMenu ? `ready && exit ${BUSY}\n` : ''}${notInAgent ? `inagent && exit ${IN_AGENT}\n` : ''}T send-keys -t "=$S:" ${keys}`;
}

/** The rows on screen now, as the CLI drew them. */
export function screenScript(o: TmuxOptions, sessionId: string): string {
  return `${prelude(o, sessionId)}T has-session -t "=$S" 2>/dev/null || exit ${GONE}
T capture-pane -p -t "=$S:"`;
}

/** What to tell the user when the screen shows a subagent and Relay cannot leave it. */
export function agentViewNotice(agent: string | null, why: 'draft' | 'no_list' | 'unknown', what: 'send' | 'stop'): string {
  const name = agent ? `「${agent}」` : '';
  const where = `终端停在子代理${name}的界面，`;
  const cause = why === 'draft' ? '它的输入框里有还没发出的字，Saidone 没有动它。' : 'Saidone 没能自动切回主对话。';
  const how = `${why === 'draft' ? '先清空输入框，再' : ''}按 ↓ 选中 main 后按回车。不要按 Esc，Esc 会停掉这个子代理。`;
  return what === 'send'
    ? `${where}${cause}消息先留着，没有发给子代理。请打开终端：${how}回到主对话后消息会自动发出。`
    : `${where}${cause}这次没有按停止，因为那样会停掉子代理。请打开终端：${how}回到主对话后再点停止。`;
}

// ---- The stream from the attached client ----

/** Takes Relay's marks out of the stream, and tmux's questions to the terminal:
 * each open browser tab would answer them, and late answers get typed into the CLI. */
export class LinkStream {
  private rest = '';

  feed(chunk: string): { text: string; marks: string[] } {
    let data = this.rest + chunk;
    this.rest = /\x1b(?:\[[>?]?\d*|\][^\x07\x1b]{0,60}\x1b?)?$/.exec(data)?.[0] ?? '';
    if (this.rest) data = data.slice(0, -this.rest.length);
    const marks: string[] = [];
    const text = data
      .replace(/\x1b\]7717;([^\x07]*)\x07/g, (_all, value: string) => { marks.push(value); return ''; })
      .replace(/\x1b\[>?c|\x1b\[>0?q|\x1b\]1[01];\?(?:\x1b\\|\x07)|\x1b\[\?996n/g, '');
    return { text, marks };
  }
}

export function memoryOutbox(): MessageOutbox {
  const items: Array<{ id: string; text: string }> = [];
  return {
    list: () => [...items],
    add: (text) => { const id = randomUUID(); items.push({ id, text }); return id; },
    remove: (id) => { const at = items.findIndex((x) => x.id === id); if (at >= 0) items.splice(at, 1); },
    clear: () => { items.length = 0; },
  };
}

// ---- One CLI and the connection to it ----

export type LinkEnd =
  /** The CLI's own terminal closed: started without tmux, or never got that far. */
  | ({ kind: 'terminal' } & PtyExitInfo)
  /** Its tmux session is gone. No exit code: something else ended it, e.g. a reboot. */
  | { kind: 'session'; exitCode: number | null };

export interface CliLinkOptions {
  sessionId: string;
  agentCli: AgentCli;
  tmux?: TmuxOptions;
  exec: ShellExec;
  /** Opens a terminal on the executor. Without a script it runs the CLI the plain way. */
  open: (script: string | null, size: { cols: number; rows: number }) => PtyProcess;
  callbacks: RunnerCallbacks;
  cols?: number;
  rows?: number;
  readyAfterMs?: number;
  /** Stops the current turn when there is no tmux. */
  interruptDirect: (pty: PtyProcess) => void;
  onConnected?: () => void;
  onEnd: (end: LinkEnd) => void;
}

const RETRY_MS = [1000, 2000, 5000, 10_000, 30_000];
/** Time for Claude to redraw after a key on the way back from a subagent. */
const BACK_STEP_MS = 250;
const LOST_NOTICE_MS = 8000;
const STALL_NOTICE_MS = 20_000;

export class CliLink {
  private pty: PtyProcess | null = null;
  private mode: 'starting' | 'tmux' | 'direct' = 'starting';
  private online = false;
  private done = false;
  private size: { cols: number; rows: number };
  private readonly outbox: MessageOutbox;
  /** Left from an earlier run; the user sending the same text again means this one. */
  private leftover: Array<{ id: string; text: string }>;
  private direct: PromptQueue | null = null;

  private attempt = 0;
  private retryTimer: NodeJS.Timeout | null = null;
  private lostTimer: NodeJS.Timeout | null = null;
  private lostShown = false;
  private settle: ((state: 'alive' | 'gone' | 'waiting') => void) | null = null;

  private pumping: Promise<void> | null = null;
  private wake: (() => void) | null = null;
  private stalledSince = 0;
  private interruptLater = false;
  private clearInput = false;
  /** A message waits because the screen shows a subagent; the user was told. */
  private heldInAgent = false;

  constructor(private readonly o: CliLinkOptions) {
    this.size = { cols: o.cols ?? 120, rows: o.rows ?? 36 };
    this.outbox = o.callbacks.outbox ?? memoryOutbox();
    this.leftover = this.outbox.list();
  }

  get closed(): boolean { return this.done; }
  /** Survives this connection. */
  get persistent(): boolean { return this.mode === 'tmux'; }
  /** Relay types into the CLI's own terminal: no tmux in between. */
  get isDirect(): boolean { return this.direct !== null; }
  /** The local terminal process, while one runs. */
  get ptyPid(): number | null { return this.pty && !this.pty.exited ? this.pty.pid ?? null : null; }

  /** Joins the CLI if it still runs, unless `fresh`; otherwise starts it. */
  start(l: Pick<LaunchOptions, 'cwd' | 'command' | 'fresh' | 'prepare'>, first?: string): void {
    if (first) this.queue(first);
    if (this.o.tmux) this.connect(launchScript(this.o.tmux, { ...l, ...this.size, sessionId: this.o.sessionId }));
    else {
      this.connect(null);
      this.goDirect();
    }
  }

  /** Back to a CLI started by an earlier Relay. Resolves once the first try is over. */
  reattach(): Promise<'alive' | 'gone' | 'waiting'> {
    this.mode = 'tmux';
    return new Promise((resolve) => {
      this.settle = resolve;
      this.connect(attachScript(this.o.tmux!, this.o.sessionId, this.size.rows));
    });
  }

  send(text: string): void {
    this.queue(text);
    if (this.direct) this.flushDirect();
    else if (this.online) this.pump();
    else this.retryNow();
  }

  /** Stops the current turn and drops everything not sent yet. */
  async interrupt(): Promise<void> {
    this.outbox.clear();
    if (this.direct) {
      this.direct.clear();
      if (this.pty) this.o.interruptDirect(this.pty);
      return;
    }
    // A message on its way has to land first, or it would start after the stop.
    this.wake?.();
    await this.pumping;
    if (this.done) return;
    // Claude puts an interrupted message back on the input line, in front of the next one.
    this.clearInput = this.o.agentCli === 'claude';
    if (!this.online || !this.o.tmux) {
      this.interruptLater = true;
      this.retryNow();
      return;
    }
    // The connection may be dead without anyone having noticed yet.
    if (!(await this.pressStop())) this.interruptLater = true;
  }

  private async pressStop(): Promise<boolean> {
    const claude = this.o.agentCli === 'claude';
    // Esc on a subagent's screen stops that subagent, not the chat's turn.
    const press = () => this.o.exec(keysScript(this.o.tmux!, this.o.sessionId, claude ? 'Escape' : 'C-c', false, claude));
    // In the list of subagents Esc only leaves the list. A menu has no input line
    // (Esc answers it), and the press itself refuses a subagent's screen.
    if (claude) {
      const back = await this.backToMain(true);
      if (back !== true && back.why !== 'unknown') {
        this.notice('warn', 'cli_in_subagent_view', agentViewNotice(back.agent, back.why, 'stop'));
        return true;
      }
    }
    let res = await press();
    if (res.exitCode === IN_AGENT) {
      const back = await this.backToMain(true);
      if (back !== true) {
        this.notice('warn', 'cli_in_subagent_view', agentViewNotice(back.agent, back.why, 'stop'));
        return true;
      }
      res = await press();
    }
    return res.exitCode === 0;
  }

  /**
   * From a subagent's screen back to the chat's, one key at a time, each chosen
   * from the screen as it is then. Never Esc, and nothing while text is typed there.
   * With `input`, also out of the list, so that the next key reaches the chat.
   */
  private async backToMain(input = false): Promise<true | { agent: string | null; why: 'draft' | 'no_list' | 'unknown' }> {
    let agent: string | null = null;
    for (let i = 0; i < 40 && !this.done; i += 1) {
      const res = await this.o.exec(screenScript(this.o.tmux!, this.o.sessionId));
      if (res.exitCode !== 0) return { agent, why: 'unknown' };
      const view = claudeView(res.stdout.split('\n'));
      agent = view?.agent ?? agent;
      const step: BackStep = stepToMain(view, input);
      if ('done' in step) return true;
      if ('stuck' in step) return { agent, why: step.stuck };
      if ((await this.o.exec(keysScript(this.o.tmux!, this.o.sessionId, step.key))).exitCode !== 0) return { agent, why: 'unknown' };
      await new Promise((resolve) => setTimeout(resolve, BACK_STEP_MS));
    }
    return { agent, why: 'unknown' };
  }

  /** Answers a permission menu. False when no menu is up any more. */
  async answer(allow: boolean): Promise<boolean> {
    if (this.direct || !this.o.tmux) {
      this.write(allow ? '1' : '\x1b');
      return true;
    }
    const res = await this.o.exec(keysScript(this.o.tmux, this.o.sessionId, allow ? '1' : 'Escape', true));
    if (res.exitCode !== 0 && res.exitCode !== BUSY) throw new Error('和执行机的连接断了，请稍后再试');
    return res.exitCode === 0;
  }

  write(data: string): void {
    if (!this.pty || this.pty.exited || (this.mode === 'tmux' && !this.online)) throw new Error('终端正在重新连接');
    this.pty.write(data);
  }

  resize(cols: number, rows: number): void {
    this.size = { cols, rows };
    this.pty?.resize(cols, rows);
  }

  /** Lets go of the CLI, which goes on inside tmux. */
  async detach(): Promise<void> {
    this.close();
    await this.pty?.kill();
  }

  /** Ends the CLI. False when the executor could not be told. */
  async end(): Promise<boolean> {
    this.outbox.clear();
    const tmux = this.mode === 'direct' ? undefined : this.o.tmux;
    await this.detach();
    return tmux ? (await this.o.exec(endScript(tmux, this.o.sessionId))).exitCode === 0 : true;
  }

  // ---- Connection ----

  private connect(script: string | null): void {
    const pty = this.o.open(script, this.size);
    const stream = new LinkStream();
    this.pty = pty;
    pty.onData((chunk) => {
      if (this.pty !== pty) return;
      let text = chunk;
      if (this.mode !== 'direct') {
        const parsed = stream.feed(chunk);
        text = parsed.text;
        for (const value of parsed.marks) this.onMark(value);
      }
      if (text) this.o.callbacks.onTerminalData?.(text);
      this.direct?.feed(text);
      this.wake?.();
    });
    pty.onExit((info) => {
      if (this.pty !== pty || this.done) return;
      this.online = false;
      if (this.mode !== 'tmux') return this.finish({ kind: 'terminal', ...info });
      this.lostTimer ??= setTimeout(() => {
        this.lostShown = true;
        this.notice('warn', 'cli_connection_lost', '和执行机的连接断了，正在自动重连。对话仍在执行机上继续，新消息会在连上后送达。');
      }, LOST_NOTICE_MS);
      this.lostTimer.unref?.();
      this.settled('waiting');
      // A client that ended normally usually means the CLI did; ask right away.
      const wait = info.exitCode === 0 && this.attempt === 0 ? 0 : RETRY_MS[Math.min(this.attempt, RETRY_MS.length - 1)];
      this.attempt += 1;
      this.retryTimer = setTimeout(() => this.retry(), wait);
      this.retryTimer.unref?.();
    });
  }

  private retry(): void {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    if (!this.done) this.connect(attachScript(this.o.tmux!, this.o.sessionId));
  }

  private retryNow(): void {
    if (this.retryTimer) this.retry();
  }

  private onMark(value: string): void {
    if (this.done) return; // Said after Saidone let go; the database may be closed by now.
    if (value === 'direct') {
      this.goDirect();
      this.notice('warn', 'cli_not_persistent', '执行机上没有可用的 tmux：断线或 Saidone 重启会中止这个对话。装好 tmux 后，重新打开的对话不再受影响。');
    } else if (value === 'tmux') {
      if (this.online) return; // It comes twice.
      this.mode = 'tmux';
      this.online = true;
      this.attempt = 0;
      this.clearLost();
      if (this.lostShown) {
        this.lostShown = false;
        this.notice('info', 'cli_connection_restored', '已重新连上执行机。');
      }
      this.pty?.resize(this.size.cols, this.size.rows);
      this.settled('alive');
      this.o.onConnected?.();
      if (this.interruptLater) {
        this.interruptLater = false;
        const waiting = this.outbox.list().length > 0;
        void this.pressStop().then(() => { if (waiting) this.pump(); });
      } else if (this.o.agentCli === 'claude') this.pump();
      else setTimeout(() => this.pump(), this.o.readyAfterMs ?? 400).unref?.();
    } else if (value.startsWith('gone;')) {
      const code = value.slice(5).trim();
      this.finish({ kind: 'session', exitCode: /^\d+$/.test(code) ? Number(code) : null });
    }
  }

  private goDirect(): void {
    this.mode = 'direct';
    this.direct = new PromptQueue(this.pty!, this.o.agentCli, this.o.callbacks, { readyAfterMs: this.o.readyAfterMs });
    this.flushDirect();
    this.o.onConnected?.();
  }

  private flushDirect(): void {
    for (const item of this.outbox.list()) {
      this.outbox.remove(item.id);
      this.direct!.send(item.text);
    }
  }

  private finish(end: LinkEnd): void {
    if (this.done) return;
    this.close();
    this.settled('gone');
    this.o.onEnd(end);
  }

  private close(): void {
    this.done = true;
    this.online = false;
    this.direct?.close();
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.clearLost();
    this.wake?.();
  }

  private clearLost(): void {
    if (this.lostTimer) clearTimeout(this.lostTimer);
    this.lostTimer = null;
  }

  private settled(state: 'alive' | 'gone' | 'waiting'): void {
    this.settle?.(state);
    this.settle = null;
  }

  private notice(level: 'info' | 'warn', code: string, message: string): void {
    this.o.callbacks.onEvent({ kind: 'system', payload: { level, code, message }, createdAt: Date.now() });
  }

  // ---- Messages ----

  private queue(text: string): void {
    const again = this.leftover.find((x) => x.text === text);
    if (again) this.leftover = this.leftover.filter((x) => x !== again);
    else this.outbox.add(text);
  }

  private pump(): void {
    if (!this.online) return;
    this.pumping ??= this.deliverAll().catch(() => {}).finally(() => {
      this.pumping = null;
      if (this.online && this.outbox.list().length) this.pump();
    });
  }

  private async deliverAll(): Promise<void> {
    this.stalledSince = Date.now();
    for (;;) {
      const item = this.outbox.list()[0];
      if (!item || !this.online || this.done) return;
      const claude = this.o.agentCli === 'claude';
      const body = item.text.replace(/[\r\n]+$/, '');
      const res = await this.o.exec(deliverScript(this.o.tmux!, this.o.sessionId, {
        // Typed in, Codex lost a "?" of a message right after it started; a paste it takes as it is.
        id: item.id, multiline: /[\r\n]/.test(body) || this.o.agentCli === 'codex', claude, clearInput: this.clearInput,
      }), { stdin: body });
      if (res.exitCode === 0) {
        this.outbox.remove(item.id);
        this.leftover = this.leftover.filter((x) => x.id !== item.id);
        this.clearInput = false;
        this.stalledSince = Date.now();
        if (this.heldInAgent) {
          this.heldInAgent = false;
          this.notice('info', 'cli_back_in_main', '终端已回到主对话，留着的消息已经发出。');
        }
        continue;
      }
      if (res.exitCode === GONE) return this.pause(1000);
      if (res.exitCode === IN_AGENT) {
        const back = await this.backToMain();
        if (back === true) continue;
        if (!this.heldInAgent) {
          this.heldInAgent = true;
          this.notice('warn', 'cli_in_subagent_view', agentViewNotice(back.agent, back.why, 'send'));
        }
        this.stalledSince = Date.now();
        await this.pause(3000);
        continue;
      }
      if (this.stalledSince && Date.now() - this.stalledSince > STALL_NOTICE_MS) {
        this.stalledSince = 0;
        this.notice('warn', 'cli_waiting_for_confirmation',
          'Claude 还没有进入输入状态，可能在终端里等你确认（例如是否信任此目录）。请打开终端处理，消息会在就绪后自动发出。');
      }
      // Waiting for the input line, or the reply was lost: the id makes a repeat safe.
      await this.pause(res.exitCode === BUSY ? 1500 : 2000);
    }
  }

  /** Until the screen changes, at most `ms`; never a tight loop. */
  private async pause(ms: number): Promise<void> {
    let changed = false;
    this.wake = () => { changed = true; };
    await new Promise((resolve) => setTimeout(resolve, 300));
    this.wake = null;
    if (this.done || changed) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, ms - 300);
      this.wake = () => { clearTimeout(timer); resolve(); };
    });
    this.wake = null;
  }
}
