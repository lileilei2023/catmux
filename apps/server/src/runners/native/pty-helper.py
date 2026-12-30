#!/usr/bin/env python3
"""Relay Engine A pure-Python 3 PTY helper (zero C/C++ build dependencies).

Spawns a target command inside a real POSIX PTY in its own session/process group.
- fd 0 (stdin):  raw terminal input bytes -> PTY master (never polluted)
- fd 1 (stdout): raw PTY master bytes -> parent Node process
- fd 3 (ctrl):   newline-delimited JSON control commands:
                 {"type":"resize","cols":120,"rows":36}
                 {"type":"signal","signal":"SIGINT"}
"""

from __future__ import annotations

import errno
import fcntl
import json
import os
import pty
import select
import signal
import struct
import sys
import termios
import time


SIGNAL_MAP = {
    "SIGINT": signal.SIGINT,
    "SIGTERM": signal.SIGTERM,
    "SIGKILL": signal.SIGKILL,
    "SIGHUP": signal.SIGHUP,
    "SIGWINCH": signal.SIGWINCH,
}


def set_winsize(fd: int, cols: int, rows: int) -> None:
    safe_cols = max(1, min(65535, int(cols)))
    safe_rows = max(1, min(65535, int(rows)))
    winsize = struct.pack("HHHH", safe_rows, safe_cols, 0, 0)
    try:
        fcntl.ioctl(fd, termios.TIOCSWINSZ, winsize)
    except OSError:
        pass


def write_all(fd: int, data: bytes) -> bool:
    view = memoryview(data)
    total = 0
    length = len(data)
    while total < length:
        try:
            written = os.write(fd, view[total:])
            if written <= 0:
                return False
            total += written
        except BlockingIOError:
            _, writable, _ = select.select([], [fd], [], 0.2)
            if not writable:
                continue
        except InterruptedError:
            continue
        except OSError as exc:
            if exc.errno in (errno.EAGAIN, errno.EWOULDBLOCK):
                select.select([], [fd], [], 0.2)
                continue
            return False
    return True


def send_signal_to_child(master_fd: int, child_pid: int, sig: int) -> None:
    # Prefer the foreground process group of the controlling terminal for SIGINT/SIGWINCH.
    if sig in (signal.SIGINT, signal.SIGWINCH):
        try:
            fg_pgrp = os.tcgetpgrp(master_fd)
            if fg_pgrp > 0:
                os.killpg(fg_pgrp, sig)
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


def reap_child(child_pid: int) -> int | None:
    try:
        pid, status = os.waitpid(child_pid, os.WNOHANG)
        if pid == 0:
            return None
        return status
    except ChildProcessError:
        return 0


def collect_session_pids(sid: int) -> list[int]:
    """Find all live processes belonging to the PTY session (including job-control sub-pgroups)."""
    pids: list[int] = []
    import subprocess
    try:
        if os.path.isdir("/proc"):
            entries = os.listdir("/proc")
        else:
            # macOS has no procfs. Check session ownership below before signaling.
            entries = subprocess.check_output(["/bin/ps", "-ax", "-o", "pid="], text=True).split()
    except (OSError, subprocess.SubprocessError):
        return pids
    for entry in entries:
        if not entry.isdigit():
            continue
        pid = int(entry)
        if pid == sid:
            continue
        try:
            if os.getsid(pid) == sid:
                pids.append(pid)
        except OSError:
            continue
    return pids


def signal_session(sid: int, sig: int) -> None:
    try:
        os.killpg(sid, sig)
    except OSError:
        try:
            os.kill(sid, sig)
        except OSError:
            pass
    for pid in collect_session_pids(sid):
        try:
            os.kill(pid, sig)
        except OSError:
            pass


def terminate_child_group(child_pid: int, grace_sec: float = 0.5) -> int:
    status = reap_child(child_pid)
    signal_session(child_pid, signal.SIGTERM)
    deadline = time.monotonic() + grace_sec
    while time.monotonic() < deadline:
        if status is None:
            status = reap_child(child_pid)
        if status is not None and not collect_session_pids(child_pid):
            return status
        time.sleep(0.02)
    signal_session(child_pid, signal.SIGKILL)
    if status is None:
        try:
            _, status = os.waitpid(child_pid, 0)
        except ChildProcessError:
            status = 0
    return status


def parse_args(argv: list[str]) -> tuple[int, int, int, list[str]]:
    cols = 120
    rows = 36
    ctrl_fd = 3
    i = 0
    cmd: list[str] = []
    while i < len(argv):
        arg = argv[i]
        if arg == "--":
            cmd = argv[i + 1 :]
            break
        if arg == "--cols" and i + 1 < len(argv):
            cols = int(argv[i + 1])
            i += 2
        elif arg == "--rows" and i + 1 < len(argv):
            rows = int(argv[i + 1])
            i += 2
        elif arg == "--ctrl-fd" and i + 1 < len(argv):
            ctrl_fd = int(argv[i + 1])
            i += 2
        else:
            cmd = argv[i:]
            break
    if not cmd:
        sys.stderr.write("pty-helper: missing command after --\n")
        sys.exit(2)
    return cols, rows, ctrl_fd, cmd


def fd_is_open(fd: int) -> bool:
    if fd < 0:
        return False
    try:
        os.fstat(fd)
        return True
    except OSError:
        return False


def main() -> int:
    cols, rows, ctrl_fd, cmd = parse_args(sys.argv[1:])
    has_ctrl = fd_is_open(ctrl_fd)

    master_fd, slave_fd = pty.openpty()
    set_winsize(slave_fd, cols, rows)

    child_pid = os.fork()
    if child_pid == 0:
        # Child process: detach into new session & attach PTY slave as controlling TTY.
        try:
            os.close(master_fd)
            if has_ctrl:
                try:
                    os.close(ctrl_fd)
                except OSError:
                    pass
            os.setsid()
            fcntl.ioctl(slave_fd, termios.TIOCSCTTY, 0)
            os.dup2(slave_fd, 0)
            os.dup2(slave_fd, 1)
            os.dup2(slave_fd, 2)
            if slave_fd > 2:
                os.close(slave_fd)
            env = os.environ.copy()
            env.setdefault("TERM", "xterm-256color")
            os.execvpe(cmd[0], cmd, env)
        except Exception as exc:
            sys.stderr.write(f"pty-helper: exec failed: {exc}\n")
            os._exit(127)

    # Parent helper process
    os.close(slave_fd)
    set_winsize(master_fd, cols, rows)

    stdin_fd = 0
    stdout_fd = 1
    stdin_open = True
    ctrl_open = has_ctrl
    ctrl_buf = b""
    shutdown_requested = False

    os.set_blocking(master_fd, False)
    try:
        os.set_blocking(stdin_fd, False)
    except OSError:
        stdin_open = False
    if ctrl_open:
        try:
            os.set_blocking(ctrl_fd, False)
        except OSError:
            ctrl_open = False

    def on_terminate_signal(_signum: int, _frame: object) -> None:
        nonlocal shutdown_requested
        shutdown_requested = True

    signal.signal(signal.SIGTERM, on_terminate_signal)
    signal.signal(signal.SIGHUP, on_terminate_signal)
    signal.signal(signal.SIGINT, on_terminate_signal)

    def handle_ctrl_line(line_bytes: bytes) -> None:
        text = line_bytes.decode("utf-8", errors="replace").strip()
        if not text:
            return
        try:
            msg = json.loads(text)
        except json.JSONDecodeError:
            return
        if not isinstance(msg, dict):
            return
        msg_type = msg.get("type")
        if msg_type == "resize":
            c = msg.get("cols")
            r = msg.get("rows")
            if isinstance(c, (int, float)) and isinstance(r, (int, float)):
                set_winsize(master_fd, int(c), int(r))
                send_signal_to_child(master_fd, child_pid, signal.SIGWINCH)
        elif msg_type == "signal":
            sig_name = str(msg.get("signal", "")).upper()
            sig_num = SIGNAL_MAP.get(sig_name)
            if sig_num is not None:
                send_signal_to_child(master_fd, child_pid, sig_num)

    exit_status: int | None = None
    master_open = True

    try:
        while master_open and not shutdown_requested:
            watch_fds = [master_fd]
            if stdin_open:
                watch_fds.append(stdin_fd)
            if ctrl_open:
                watch_fds.append(ctrl_fd)

            try:
                readable, _, _ = select.select(watch_fds, [], [], 0.1)
            except InterruptedError:
                continue
            except ValueError:
                break

            if master_fd in readable:
                try:
                    chunk = os.read(master_fd, 8192)
                    if not chunk:
                        master_open = False
                    else:
                        if not write_all(stdout_fd, chunk):
                            shutdown_requested = True
                            break
                except BlockingIOError:
                    pass
                except OSError as exc:
                    if exc.errno in (errno.EIO, errno.EBADF):
                        master_open = False
                    elif exc.errno not in (errno.EAGAIN, errno.EINTR):
                        master_open = False

            if stdin_open and stdin_fd in readable:
                try:
                    data = os.read(stdin_fd, 8192)
                    if not data:
                        stdin_open = False
                    else:
                        if not write_all(master_fd, data):
                            master_open = False
                except BlockingIOError:
                    pass
                except OSError:
                    stdin_open = False

            if ctrl_open and ctrl_fd in readable:
                try:
                    cdata = os.read(ctrl_fd, 4096)
                    if not cdata:
                        # Control pipe closed by parent -> parent exited or initiated cleanup
                        ctrl_open = False
                        shutdown_requested = True
                        break
                    ctrl_buf += cdata
                    while b"\n" in ctrl_buf:
                        line, ctrl_buf = ctrl_buf.split(b"\n", 1)
                        handle_ctrl_line(line)
                except BlockingIOError:
                    pass
                except OSError:
                    ctrl_open = False
                    shutdown_requested = True
                    break

            if exit_status is None:
                exit_status = reap_child(child_pid)
                if exit_status is not None:
                    # Drain any remaining buffered output from master_fd before exiting.
                    for _ in range(16):
                        try:
                            r_drain, _, _ = select.select([master_fd], [], [], 0.02)
                            if not r_drain:
                                break
                            tail = os.read(master_fd, 8192)
                            if not tail:
                                break
                            write_all(stdout_fd, tail)
                        except OSError:
                            break
                    break
    finally:
        if exit_status is None or shutdown_requested:
            # On macOS a process cannot finish exiting while its terminal holds unread output.
            try:
                os.close(master_fd)
            except OSError:
                pass
            master_fd = -1
            status_after = terminate_child_group(child_pid)
            if exit_status is None:
                exit_status = status_after
        try:
            os.close(master_fd)
        except OSError:
            pass

    if os.WIFEXITED(exit_status):
        return os.WEXITSTATUS(exit_status)
    if os.WIFSIGNALED(exit_status):
        return 128 + os.WTERMSIG(exit_status)
    return 0


if __name__ == "__main__":
    sys.exit(main())
