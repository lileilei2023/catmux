import { type ChildProcess, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { Writable } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';

export type PtySignal = 'SIGINT' | 'SIGTERM' | 'SIGKILL' | 'SIGHUP' | 'SIGWINCH';

export interface PtySpawnOptions {
  command: string;
  args?: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  cols?: number;
  rows?: number;
  pythonBinary?: string;
  /** Force inline `-c` script execution instead of locating pty-helper.py on disk. */
  forceInlineHelper?: boolean;
}

export interface PtyExitInfo {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
}

export interface PtyHelperInvocation {
  mode: 'file' | 'inline';
  args: string[];
  scriptPath?: string;
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/**
 * Fallback embedded copy of pty-helper.py so compiled dist/ builds work even when
 * tsc does not copy non-.ts assets into dist/.
 */
const INLINE_PTY_HELPER_PY = `
import errno, fcntl, json, os, pty, select, signal, struct, sys, termios, time
SIGNAL_MAP = {"SIGINT": signal.SIGINT, "SIGTERM": signal.SIGTERM, "SIGKILL": signal.SIGKILL, "SIGHUP": signal.SIGHUP, "SIGWINCH": signal.SIGWINCH}
def set_winsize(fd, cols, rows):
    try:
        fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", max(1, min(65535, int(rows))), max(1, min(65535, int(cols))), 0, 0))
    except OSError:
        pass
def write_all(fd, data):
    view = memoryview(data)
    total = 0
    while total < len(data):
        try:
            n = os.write(fd, view[total:])
            if n <= 0:
                return False
            total += n
        except BlockingIOError:
            select.select([], [fd], [], 0.2)
        except InterruptedError:
            continue
        except OSError as exc:
            if exc.errno in (errno.EAGAIN, errno.EWOULDBLOCK):
                select.select([], [fd], [], 0.2)
                continue
            return False
    return True
def send_sig(master_fd, child_pid, sig):
    if sig in (signal.SIGINT, signal.SIGWINCH):
        try:
            fg = os.tcgetpgrp(master_fd)
            if fg > 0:
                os.killpg(fg, sig)
                return
        except OSError:
            pass
    try:
        os.killpg(child_pid, sig)
        return
    except OSError:
        pass
    try:
        os.kill(child_pid, sig)
    except OSError:
        pass
def reap(pid):
    try:
        p, st = os.waitpid(pid, os.WNOHANG)
        return None if p == 0 else st
    except ChildProcessError:
        return 0
def session_pids(sid):
    out = []
    import subprocess
    try:
        if os.path.isdir("/proc"):
            entries = os.listdir("/proc")
        else:
            # macOS has no procfs. Check session ownership below before signaling.
            entries = subprocess.check_output(["/bin/ps", "-ax", "-o", "pid="], text=True).split()
    except (OSError, subprocess.SubprocessError):
        return out
    for e in entries:
        if e.isdigit():
            p = int(e)
            if p != sid:
                try:
                    if os.getsid(p) == sid:
                        out.append(p)
                except OSError:
                    pass
    return out
def sig_session(sid, sig):
    for fn in (lambda: os.killpg(sid, sig), lambda: os.kill(sid, sig)):
        try:
            fn(); break
        except OSError:
            pass
    for p in session_pids(sid):
        try:
            os.kill(p, sig)
        except OSError:
            pass
def terminate(pid):
    st = reap(pid)
    sig_session(pid, signal.SIGTERM)
    end = time.monotonic() + 0.5
    while time.monotonic() < end:
        if st is None:
            st = reap(pid)
        if st is not None and not session_pids(pid):
            return st
        time.sleep(0.02)
    sig_session(pid, signal.SIGKILL)
    if st is None:
        try:
            _, st = os.waitpid(pid, 0)
        except ChildProcessError:
            st = 0
    return st
def main():
    argv = sys.argv[1:]
    cols, rows, ctrl_fd, cmd = 120, 36, 3, []
    i = 0
    while i < len(argv):
        a = argv[i]
        if a == "--":
            cmd = argv[i + 1:]
            break
        elif a == "--cols":
            cols = int(argv[i + 1]); i += 2
        elif a == "--rows":
            rows = int(argv[i + 1]); i += 2
        elif a == "--ctrl-fd":
            ctrl_fd = int(argv[i + 1]); i += 2
        else:
            cmd = argv[i:]
            break
    if not cmd:
        sys.exit(2)
    try:
        os.fstat(ctrl_fd)
        has_ctrl = True
    except OSError:
        has_ctrl = False
    master_fd, slave_fd = pty.openpty()
    set_winsize(slave_fd, cols, rows)
    child_pid = os.fork()
    if child_pid == 0:
        try:
            os.close(master_fd)
            if has_ctrl:
                try: os.close(ctrl_fd)
                except OSError: pass
            os.setsid()
            fcntl.ioctl(slave_fd, termios.TIOCSCTTY, 0)
            os.dup2(slave_fd, 0); os.dup2(slave_fd, 1); os.dup2(slave_fd, 2)
            if slave_fd > 2: os.close(slave_fd)
            env = os.environ.copy()
            env.setdefault("TERM", "xterm-256color")
            os.execvpe(cmd[0], cmd, env)
        except Exception as exc:
            sys.stderr.write(f"pty-helper: exec failed: {exc}\\n")
            os._exit(127)
    os.close(slave_fd)
    set_winsize(master_fd, cols, rows)
    stdin_fd, stdout_fd = 0, 1
    stdin_open, ctrl_open, master_open = True, has_ctrl, True
    ctrl_buf = b""
    shutdown = False
    os.set_blocking(master_fd, False)
    try: os.set_blocking(stdin_fd, False)
    except OSError: stdin_open = False
    if ctrl_open:
        try: os.set_blocking(ctrl_fd, False)
        except OSError: ctrl_open = False
    def on_sig(_s, _f):
        nonlocal shutdown
        shutdown = True
    for s in (signal.SIGTERM, signal.SIGHUP, signal.SIGINT):
        signal.signal(s, on_sig)
    exit_status = None
    try:
        while master_open and not shutdown:
            fds = [master_fd] + ([stdin_fd] if stdin_open else []) + ([ctrl_fd] if ctrl_open else [])
            try:
                r, _, _ = select.select(fds, [], [], 0.1)
            except InterruptedError:
                continue
            except ValueError:
                break
            if master_fd in r:
                try:
                    chunk = os.read(master_fd, 8192)
                    if not chunk: master_open = False
                    elif not write_all(stdout_fd, chunk): shutdown = True; break
                except BlockingIOError: pass
                except OSError as exc:
                    if exc.errno not in (errno.EAGAIN, errno.EINTR): master_open = False
            if stdin_open and stdin_fd in r:
                try:
                    data = os.read(stdin_fd, 8192)
                    if not data: stdin_open = False
                    elif not write_all(master_fd, data): master_open = False
                except BlockingIOError: pass
                except OSError: stdin_open = False
            if ctrl_open and ctrl_fd in r:
                try:
                    cd = os.read(ctrl_fd, 4096)
                    if not cd: ctrl_open = False; shutdown = True; break
                    ctrl_buf += cd
                    while b"\\n" in ctrl_buf:
                        line, ctrl_buf = ctrl_buf.split(b"\\n", 1)
                        try: msg = json.loads(line.decode("utf-8", errors="replace").strip())
                        except Exception: continue
                        if not isinstance(msg, dict): continue
                        if msg.get("type") == "resize":
                            set_winsize(master_fd, msg.get("cols", 120), msg.get("rows", 36))
                            send_sig(master_fd, child_pid, signal.SIGWINCH)
                        elif msg.get("type") == "signal":
                            sn = SIGNAL_MAP.get(str(msg.get("signal", "")).upper())
                            if sn is not None: send_sig(master_fd, child_pid, sn)
                except BlockingIOError: pass
                except OSError: ctrl_open = False; shutdown = True; break
            if exit_status is None:
                exit_status = reap(child_pid)
                if exit_status is not None:
                    for _ in range(16):
                        try:
                            rd, _, _ = select.select([master_fd], [], [], 0.02)
                            if not rd: break
                            tail = os.read(master_fd, 8192)
                            if not tail: break
                            write_all(stdout_fd, tail)
                        except OSError: break
                    break
    finally:
        if exit_status is None or shutdown:
            # On macOS a process cannot finish exiting while its terminal holds unread output.
            try: os.close(master_fd)
            except OSError: pass
            master_fd = -1
            st_after = terminate(child_pid)
            if exit_status is None:
                exit_status = st_after
        try: os.close(master_fd)
        except OSError: pass
    if os.WIFEXITED(exit_status): return os.WEXITSTATUS(exit_status)
    if os.WIFSIGNALED(exit_status): return 128 + os.WTERMSIG(exit_status)
    return 0
sys.exit(main())
`.trim();

/**
 * Locate pty-helper.py next to this module (tsx / source run) or in the sibling src/ tree
 * (tsc dist/ build). Falls back seamlessly to inline `python3 -u -c` execution.
 */
export function resolvePtyHelperInvocation(forceInline = false): PtyHelperInvocation {
  if (!forceInline) {
    const candidates = [
      path.join(__dirname, 'pty-helper.py'),
      // dist/runners/native -> src/runners/native
      path.resolve(__dirname, '../../../src/runners/native/pty-helper.py'),
      // dist/src/runners/native -> src/runners/native
      path.resolve(__dirname, '../../../../src/runners/native/pty-helper.py'),
    ];
    for (const candidate of candidates) {
      if (fs.existsSync(candidate)) {
        return {
          mode: 'file',
          scriptPath: candidate,
          args: ['-u', candidate],
        };
      }
    }
  }
  return {
    mode: 'inline',
    args: ['-u', '-c', INLINE_PTY_HELPER_PY],
  };
}

export class PtyProcess {
  private readonly child: ChildProcess;
  private readonly ctrlStream: Writable | null;
  private readonly decoder = new StringDecoder('utf8');
  private readonly dataListeners = new Set<(chunk: string) => void>();
  private readonly exitListeners = new Set<(info: PtyExitInfo) => void>();
  private exitInfo: PtyExitInfo | null = null;
  private exitPromise: Promise<PtyExitInfo>;
  private stderrTail = '';

  constructor(options: PtySpawnOptions) {
    const pythonBin = options.pythonBinary ?? 'python3';
    const cols = Math.max(1, Math.floor(options.cols ?? 120));
    const rows = Math.max(1, Math.floor(options.rows ?? 36));
    const invocation = resolvePtyHelperInvocation(options.forceInlineHelper);

    const helperArgs = [
      ...invocation.args,
      '--cols',
      String(cols),
      '--rows',
      String(rows),
      '--ctrl-fd',
      '3',
      '--',
      options.command,
      ...(options.args ?? []),
    ];

    const mergedEnv: NodeJS.ProcessEnv = {
      ...process.env,
      ...options.env,
      TERM: options.env?.TERM ?? process.env.TERM ?? 'xterm-256color',
    };

    this.child = spawn(pythonBin, helperArgs, {
      cwd: options.cwd,
      env: mergedEnv,
      // fd 0: raw stdin, fd 1: raw PTY stdout, fd 2: helper stderr, fd 3: JSON control pipe
      stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
    });

    const fd3 = this.child.stdio[3];
    this.ctrlStream = fd3 && 'write' in fd3 ? (fd3 as Writable) : null;

    // Swallow EPIPE on pipes when child terminates abruptly
    this.child.stdin?.on('error', () => {});
    this.ctrlStream?.on('error', () => {});

    this.child.stdout?.on('data', (chunk: Buffer) => {
      const text = this.decoder.write(chunk);
      if (!text) return;
      for (const listener of this.dataListeners) {
        listener(text);
      }
    });

    this.child.stderr?.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8');
      this.stderrTail = (this.stderrTail + text).slice(-2048);
    });

    this.exitPromise = new Promise<PtyExitInfo>((resolve) => {
      const finalize = (info: PtyExitInfo) => {
        if (this.exitInfo) return;
        const remainder = this.decoder.end();
        if (remainder) {
          for (const listener of this.dataListeners) {
            listener(remainder);
          }
        }
        this.exitInfo = info;
        for (const listener of this.exitListeners) {
          listener(info);
        }
        resolve(info);
      };

      this.child.on('error', () => {
        finalize({ exitCode: 127, signal: null });
      });

      this.child.on('close', (code, signal) => {
        finalize({ exitCode: code, signal });
      });
    });
  }

  get pid(): number | undefined {
    return this.child.pid;
  }

  get exited(): boolean {
    return this.exitInfo !== null;
  }

  get lastStderr(): string {
    return this.stderrTail;
  }

  write(data: string | Buffer): void {
    if (this.exited || !this.child.stdin || this.child.stdin.destroyed || !this.child.stdin.writable) {
      return;
    }
    this.child.stdin.write(data);
  }

  resize(cols: number, rows: number): void {
    if (this.exited) return;
    const safeCols = Math.max(1, Math.min(65535, Math.floor(cols)));
    const safeRows = Math.max(1, Math.min(65535, Math.floor(rows)));
    this.sendControl({ type: 'resize', cols: safeCols, rows: safeRows });
  }

  sendSignal(signal: PtySignal): void {
    if (this.exited) return;
    this.sendControl({ type: 'signal', signal });
  }

  sendInterrupt(): void {
    this.sendSignal('SIGINT');
  }

  onData(listener: (chunk: string) => void): () => void {
    this.dataListeners.add(listener);
    return () => {
      this.dataListeners.delete(listener);
    };
  }

  onExit(listener: (info: PtyExitInfo) => void): () => void {
    if (this.exitInfo) {
      listener(this.exitInfo);
      return () => {};
    }
    this.exitListeners.add(listener);
    return () => {
      this.exitListeners.delete(listener);
    };
  }

  async kill(graceMs = 1500): Promise<void> {
    if (this.exited) return;

    // Ask helper to gracefully terminate child process group via control pipe & SIGTERM
    this.sendSignal('SIGTERM');
    try {
      this.ctrlStream?.end();
    } catch {
      // ignore
    }
    try {
      this.child.stdin?.end();
    } catch {
      // ignore
    }
    try {
      this.child.kill('SIGTERM');
    } catch {
      // ignore
    }

    let timer: NodeJS.Timeout | undefined;
    const timeoutPromise = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        if (!this.exited) {
          try {
            this.child.kill('SIGKILL');
          } catch {
            // ignore
          }
        }
        resolve();
      }, graceMs);
      timer.unref?.();
    });

    await Promise.race([this.exitPromise.then(() => undefined), timeoutPromise]);
    if (timer) clearTimeout(timer);
    if (!this.exited) {
      await this.exitPromise;
    }
  }

  private sendControl(payload: Record<string, unknown>): void {
    if (!this.ctrlStream || this.ctrlStream.destroyed || !this.ctrlStream.writable) {
      return;
    }
    this.ctrlStream.write(`${JSON.stringify(payload)}\n`);
  }
}
