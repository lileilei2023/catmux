// Shells in tabs beside a chat: on the chat's machine, in its folder. They run
// in Relay's own tmux there, like the chat's CLI, but in sessions of their own,
// so a dropped connection, a reload or a restart of Relay does not end them.

import os from 'node:os';
import type { ChatTab, RemoteHost, TabState, TabTerminal } from '@relay/shared';
import type { TabRow } from '../db/tabs.js';
import type { RouteContext } from '../routes/context.js';
import { TerminalScreen } from '../routes/terminal-screen.js';
import { PtyProcess } from './native/pty-process.js';
import {
  buildSshBaseArgs, formatSshDestination, loginCommand, shellQuoteRemotePath,
} from './remote/ssh-control.js';
import { CliLink, endShellScript, posixCommand, shellExec, type TmuxOptions } from './tmux.js';

/** How long opening a tab waits for the executor before it answers "connecting". */
const OPEN_WAIT_MS = 12_000;
const END_AGAIN_MS = 30_000;
const NOTES: Record<string, string> = {
  cli_connection_lost: '和执行机的连接断了，正在重连',
  cli_not_persistent: '执行机上没有 tmux：断线或 Saidone 重启会结束这个终端',
};

interface Shell {
  link: CliLink;
  screen: TerminalScreen;
  state: TabState;
  note: string | null;
}

export class ShellTabs {
  private readonly shells = new Map<string, Shell>();
  private readonly again = new Map<string, NodeJS.Timeout>();

  constructor(private readonly ctx: RouteContext, private readonly tmux: TmuxOptions | undefined) {}

  state(id: string): Pick<ChatTab, 'state' | 'note'> {
    const shell = this.shells.get(id);
    return { state: shell?.state ?? 'idle', note: shell?.note ?? null };
  }

  /** Joins the shell when it still runs, else starts one. One that ended stays that way unless `anew`. */
  async open(row: TabRow, size: { cols: number; rows: number }, anew = false): Promise<void> {
    let shell = this.shells.get(row.id);
    if (shell && !(anew && shell.state === 'ended')) return this.opened(shell);
    if (shell) this.release(row.id);
    const host = this.host(row);
    const screen = new TerminalScreen();
    screen.resize(size.cols, size.rows);
    const command = `cd ${shellQuoteRemotePath(row.cwd)} && exec "$SHELL" -il`;
    const link = new CliLink({
      sessionId: row.id, agentCli: 'custom', tmux: this.tmux, exec: shellExec(host, this.ctx.remoteSshOpts), ...size,
      open: (script, now) => {
        const run = script === null ? loginCommand(command) : posixCommand(script);
        const ssh = this.ctx.remoteSshOpts;
        return new PtyProcess({
          command: host ? ssh?.sshBinary ?? 'ssh' : '/bin/sh',
          args: host ? [...buildSshBaseArgs(host, {
            controlDir: ssh?.controlDir, connectTimeoutSec: ssh?.connectTimeoutSec, controlPersist: ssh?.controlPersist, interactivePty: true, batchMode: true,
          }), formatSshDestination(host), run] : ['-c', run],
          cwd: os.homedir(), ...now, env: { TERM: 'xterm-256color' },
        });
      },
      callbacks: {
        onTerminalData: (data) => {
          if (this.shells.get(row.id) !== shell) return;
          const sequence = screen.write(data);
          this.ctx.sse.broadcast({ type: 'terminal', data: { sessionId: row.id, data, sequence, stream: 'pty' } });
        },
        onEvent: ({ payload }) => {
          const code = String(payload.code ?? '');
          if (code === 'cli_connection_lost') this.set(row.id, shell!, 'connecting', NOTES[code]);
          else if (code === 'cli_not_persistent') this.set(row.id, shell!, 'open', NOTES[code]);
        },
        onUsage: () => {}, onStatus: () => {}, onNeedsYou: () => new Promise(() => {}),
      },
      interruptDirect: (pty) => pty.write('\x03'),
      onConnected: () => this.set(row.id, shell!, 'open', shell!.note === NOTES.cli_not_persistent ? shell!.note : null),
      onEnd: (end) => {
        const failed = end.kind === 'terminal' ? end.exitCode !== 0 || end.signal !== null : false;
        const said = failed && shell!.state === 'connecting' ? screen.lastLine() : Promise.resolve('');
        void said.then((text) => this.set(row.id, shell!, 'ended', !failed ? null : text || (host ? '连不上执行机' : '终端没有启动')));
      },
    });
    shell = { link, screen, state: 'connecting', note: null };
    this.shells.set(row.id, shell);
    link.start({ cwd: row.cwd, command });
    return this.opened(shell);
  }

  async snapshot(row: TabRow): Promise<Omit<TabTerminal, 'tab'>> {
    const shell = this.shells.get(row.id);
    return shell ? shell.screen.snapshot() : { cols: 120, rows: 36, sequence: 0, data: '' };
  }

  write(id: string, data: string): void {
    const shell = this.shells.get(id);
    try {
      if (shell?.state !== 'open') throw new Error('终端没有连接');
      shell.link.write(data);
    } catch (err) { throw Object.assign(err as Error, { statusCode: 409 }); }
  }

  resize(id: string, cols: number, rows: number): void {
    const shell = this.shells.get(id);
    if (!shell || shell.state === 'ended') return;
    shell.link.resize(cols, rows);
    shell.screen.resize(cols, rows);
  }

  /** Ends the shell with everything started in it. An executor out of reach is asked again until it answers. */
  async end(row: TabRow): Promise<void> {
    const link = this.release(row.id);
    await link?.detach();
    const host = this.host(row);
    if (row.remote_host_id && !host) return this.ctx.tabs.ended(row.id);
    if (!this.tmux) return this.ctx.tabs.ended(row.id);
    const { exitCode } = await shellExec(host, this.ctx.remoteSshOpts)(endShellScript(this.tmux, row.id));
    if (this.ctx.isClosed) return;
    if (exitCode === 0) return this.ctx.tabs.ended(row.id);
    const timer = setTimeout(() => { this.again.delete(row.id); void this.end(row); }, END_AGAIN_MS);
    timer.unref?.();
    this.again.set(row.id, timer);
  }

  /** Relay is closing: the shells go on. */
  async detachAll(): Promise<void> {
    for (const timer of this.again.values()) clearTimeout(timer);
    await Promise.all([...this.shells.keys()].map((id) => this.release(id)?.detach()));
  }

  private host(row: TabRow): RemoteHost | null {
    return row.remote_host_id ? this.ctx.db.getRemoteHost(row.remote_host_id) : null;
  }

  private release(id: string): CliLink | undefined {
    const shell = this.shells.get(id);
    this.shells.delete(id);
    shell?.screen.dispose();
    return shell?.link;
  }

  private set(id: string, shell: Shell, state: TabState, note: string | null = null): void {
    if (this.shells.get(id) !== shell) return;
    shell.state = state;
    shell.note = note;
    this.ctx.tabs.changed(id);
  }

  private async opened(shell: Shell): Promise<void> {
    for (const end = Date.now() + OPEN_WAIT_MS; shell.state === 'connecting' && Date.now() < end;) {
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
  }
}
