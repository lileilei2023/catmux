// Long commands on the executor (a release, another agent's CLI) that go on when
// the SSH connection drops or Relay restarts. Each job has a folder there:
//   ~/.relay/jobs/<id>/{run.sh,out.log,exit}
// Making the folder is the lock: the same id is never started twice.

import { execFile } from 'node:child_process';
import type { RemoteHost } from '@relay/shared';
import { execRemoteCommand, loginCommand, without255, shellQuote, type ExecRemoteCommandOptions } from './remote/ssh-control.js';

export interface HostResult { exitCode: number; stdout: string; stderr: string }
/** Runs a POSIX shell script on the executor, with the user's login PATH. */
export type HostExec = (script: string, opts?: { timeoutMs?: number }) => Promise<HostResult>;

export function hostExec(host: RemoteHost | null, ssh?: ExecRemoteCommandOptions): HostExec {
  if (host) {
    return async (script, opts) => {
      const res = await execRemoteCommand(host, loginCommand(without255(script)), { ...ssh, timeoutMs: opts?.timeoutMs ?? ssh?.timeoutMs });
      return { exitCode: res.exitCode, stdout: res.stdout, stderr: res.stderr };
    };
  }
  return (script, opts) => new Promise((resolve) => {
    execFile(process.env.SHELL || '/bin/sh', ['-lc', script], { timeout: opts?.timeoutMs ?? 30_000, maxBuffer: 16 * 1024 * 1024 },
      (err, stdout, stderr) => resolve({
        exitCode: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout: String(stdout), stderr: String(stderr) || (err?.message ?? ''),
      }));
  });
}

export interface DetachedJob {
  /** Letters, digits, "-" and "_". Reusing an id returns the first job. */
  id: string;
  cwd: string;
  /** Shell script. */
  command: string;
  /** Text the command reads on stdin, for long prompts. */
  stdin?: string;
}

export interface DetachedState {
  /** unknown: no such job, or it vanished without leaving an exit code. */
  state: 'running' | 'exited' | 'unknown';
  exitCode: number | null;
  output: string;
  /** With unknown: its folder was made, and the command never came to run. */
  unstarted?: boolean;
  /** Byte offset to pass next time. */
  next: number;
}

const DIR = '"$HOME/.relay/jobs/$ID"';
function checked(id: string): string {
  if (!/^[\w-]{1,80}$/.test(id)) throw new Error(`Invalid job id: ${id}`);
  return `ID=${shellQuote(id)}; D=${DIR};`;
}

export function detachedLogPath(id: string): string {
  return `~/.relay/jobs/${id}/out.log`;
}

/** false when this id was started before; read its state instead. */
export async function startDetached(exec: HostExec, job: DetachedJob): Promise<boolean> {
  const inner = `cd ${shellQuote(job.cwd)} && (\n${job.command}\n)`;
  const b64 = (text: string) => shellQuote(Buffer.from(text, 'utf8').toString('base64'));
  const res = await exec(`${checked(job.id)} mkdir -p "$HOME/.relay/jobs" && chmod 700 "$HOME/.relay"
mkdir "$D" 2>/dev/null || { [ -d "$D" ] && echo exists && exit 0; exit 1; }
printf %s ${b64(inner)} | base64 -d > "$D/run.sh"
printf %s ${b64(job.stdin ?? '')} | base64 -d > "$D/in"
cat > "$D/wrap.sh" <<'RELAY_WRAP'
D=$1
"\${SHELL:-/bin/sh}" -l "$D/run.sh" < "$D/in" > "$D/out.log" 2>&1
echo $? > "$D/exit.tmp"; mv "$D/exit.tmp" "$D/exit"
RELAY_WRAP
: > "$D/out.log"
if command -v tmux >/dev/null 2>&1; then
  tmux new-session -d -s "relay-job-$ID" "echo \\$\\$ > '$D/pid'; exec sh '$D/wrap.sh' '$D'" || { rm -rf "$D"; exit 1; }
else
  nohup sh -c "echo \\$\\$ > '$D/pid'; exec sh '$D/wrap.sh' '$D'" >/dev/null 2>&1 &
fi
echo started`);
  if (res.exitCode !== 0) throw new Error(res.stderr.trim() || '无法在执行机上启动命令');
  return res.stdout.includes('started');
}

export async function readDetached(exec: HostExec, id: string, after = 0): Promise<DetachedState> {
  const res = await exec(`${checked(id)} [ -d "$D" ] || { echo unknown; exit 0; }
if [ -f "$D/exit" ]; then echo "exited $(cat "$D/exit")"
elif [ -f "$D/pid" ] && kill -0 "$(cat "$D/pid")" 2>/dev/null; then echo running
elif [ ! -f "$D/pid" ]; then
  # The shell writes it as it starts: a folder this old without one will never run.
  if [ -n "$(find "$D" -maxdepth 0 -mmin +1 2>/dev/null)" ]; then echo unstarted; else echo running; fi
else sleep 0.3; if [ -f "$D/exit" ]; then echo "exited $(cat "$D/exit")"; else echo unknown; fi; fi
tail -c +${Math.max(0, Math.floor(after)) + 1} "$D/out.log" | head -c 1000000 | base64`);
  if (res.exitCode !== 0) throw new Error(res.stderr.trim() || '读不到执行机上的命令状态');
  const [head, ...rest] = res.stdout.split('\n');
  const [state, code] = head.trim().split(' ');
  const bytes = Buffer.from(rest.join(''), 'base64');
  return {
    state: state === 'running' || state === 'exited' ? state : 'unknown',
    ...(state === 'unstarted' ? { unstarted: true } : {}),
    exitCode: state === 'exited' ? Number(code) : null,
    output: bytes.toString('utf8'), next: after + bytes.length,
  };
}

const TAIL = 3_000;

/** The state and the last part of the output, however long it is. */
export async function readDetachedTail(exec: HostExec, id: string): Promise<DetachedState & { tail: string }> {
  let state = await readDetached(exec, id);
  let tail = state.output.slice(-TAIL);
  while (state.output && state.state !== 'running') {
    state = await readDetached(exec, id, state.next);
    tail = (tail + state.output).slice(-TAIL);
  }
  return { ...state, tail };
}

/** Ends the command and everything it started. */
export async function stopDetached(exec: HostExec, id: string): Promise<void> {
  await exec(`${checked(id)} P=$(cat "$D/pid" 2>/dev/null)
kids() { for c in $(pgrep -P "$1"); do kids "$c"; echo "$c"; done; }
[ -n "$P" ] && kill $(kids "$P") "$P" 2>/dev/null
command -v tmux >/dev/null 2>&1 && tmux kill-session -t "=relay-job-$ID" 2>/dev/null
[ -f "$D/exit" ] || echo 143 > "$D/exit"; true`);
}

/** Forget a finished job, so that its id may run again. */
export async function clearDetached(exec: HostExec, id: string): Promise<void> {
  await exec(`${checked(id)} rm -rf "$D"`);
}
