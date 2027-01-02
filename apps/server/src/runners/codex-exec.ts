// Runs Codex without a terminal, as a detached job on the executor, so that it
// goes on when the connection drops. Its JSON events are the job's output.
//
// The sandbox protects git's own folder even for a linked worktree, and opening
// it up would let Codex write hooks that later run outside the sandbox. So Codex
// only edits files and Relay commits them: see commitWork.

import type { LaneEffort } from '@relay/shared';
import { detachedLogPath, readDetached, startDetached, type HostExec } from './detached.js';
import { shellQuote } from './remote/ssh-control.js';

export interface CodexJob {
  id: string;
  cwd: string;
  prompt: string;
  sandbox: 'read-only' | 'workspace-write';
  /** Thread id of an earlier job; Codex goes on with everything it knew. */
  resumeThread?: string;
  /** Both left to the user's own Codex settings when absent. */
  model?: string;
  effort?: LaneEffort;
  relayOut?: string;
}

export interface CodexState {
  state: 'running' | 'exited' | 'unknown';
  exitCode: number | null;
  threadId: string | null;
  /** The last thing Codex said. */
  message: string | null;
  error: string | null;
  /** Of this job alone; the four counts do not overlap. */
  usage: { input: number; cacheRead: number; cacheWrite: number; output: number; requests: number };
  model: string | null;
  logRef: string;
}

type Json = Record<string, unknown>;
const isRecord = (v: unknown): v is Json => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

export function codexCommand(o: CodexJob): string {
  if (o.resumeThread && !/^[\w-]+$/.test(o.resumeThread)) throw new Error('Invalid Codex thread id');
  // `resume` takes no --sandbox, only the setting behind it, and uses the folder it is started in.
  // `-m` and the setting behind the effort are taken by `resume` as well.
  const effort = `${o.model ? ` -m ${shellQuote(o.model)}` : ''}${o.effort ? ` -c model_reasoning_effort=${o.effort}` : ''}`;
  const output = o.relayOut && o.sandbox === 'workspace-write' ? ` --add-dir ${shellQuote(o.relayOut)}` : '';
  const run = o.resumeThread
    ? `codex exec${output} resume --json${effort} --skip-git-repo-check -c ${shellQuote(`sandbox_mode="${o.sandbox}"`)} ${o.resumeThread} -`
    : `codex exec --json${effort} -s ${o.sandbox}${output} --skip-git-repo-check -C ${shellQuote(o.cwd)} -`;
  // The size of the thread's record before and after marks which requests in it are this job's.
  const thread = o.resumeThread ?? `$(sed -n 's/^{"type":"thread.started","thread_id":"\\([A-Za-z0-9-]*\\)".*/\\1/p' "$HOME/.relay/jobs/${o.id}/out.log" | head -n 1)`;
  // A Relay started from a Claude chat must not pass its jobs off as that chat's (see subagents.ts).
  return `unset CLAUDE_CODE_SESSION_ID
${o.relayOut ? `export RELAY_OUT=${shellQuote(o.relayOut)}\n` : ''}mark() { printf '{"type":"relay.%s","bytes":%s}\\n' "$1" "$(($(find "\${CODEX_HOME:-$HOME/.codex}/sessions" -name "rollout-*-$2.jsonl" -exec cat {} + 2>/dev/null | wc -c)))"; }
${o.resumeThread ? `mark start ${thread}\n` : ''}${run}
code=$?; mark end "${thread}"; exit $code`;
}

/**
 * Why Codex cannot work on this machine, or null when it can. Its sign-in does not matter to someone whose own
 * settings name another provider. Nothing is sent to a model.
 */
export async function codexProblem(exec: HostExec): Promise<string | null> {
  const res = await exec(`exec /bin/sh -c ${shellQuote(`command -v codex >/dev/null 2>&1 || { echo @missing; exit 0; }
codex login status </dev/null 2>&1 | grep -qi 'not logged in' || { echo @ready; exit 0; }
[ -n "$CODEX_API_KEY" ] && { echo @ready; exit 0; }
sed '/^[[:space:]]*\\[/,$d' "\${CODEX_HOME:-$HOME/.codex}/config.toml" 2>/dev/null | grep -E '^[[:space:]]*model_provider[[:space:]]*=' | grep -qv '"openai"' && { echo @ready; exit 0; }
echo @signed_out`)}`);
  if (/^@ready$/m.test(res.stdout)) return null;
  if (/^@missing$/m.test(res.stdout)) return '这台设备上没有 Codex，请先装好再重试';
  if (/^@signed_out$/m.test(res.stdout)) return '这台设备上的 Codex 没有登录，请在上面运行 codex login 再重试';
  return `查不到这台设备上的 Codex 能不能用：${(res.stderr || res.stdout).trim().slice(-200) || `退出码 ${res.exitCode}`}`;
}

/** Starting the same id again changes nothing. */
export async function startCodex(exec: HostExec, o: CodexJob): Promise<void> {
  await startDetached(exec, { id: o.id, cwd: o.cwd, command: codexCommand(o), stdin: o.prompt });
}

const count = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

export async function pollCodex(exec: HostExec, id: string): Promise<CodexState> {
  // The state first: once it says exited, everything below is final.
  const job = await readDetached(exec, id, 1e15);
  const over = job.state === 'exited';
  const state: CodexState = {
    state: job.state, exitCode: job.exitCode, threadId: null, message: null, error: null,
    usage: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, requests: 0 }, model: null, logRef: detachedLogPath(id),
  };
  // Usage in the events is the whole thread's, earlier jobs included. The
  // thread's own record has every request and the model.
  const res = await exec(`exec /bin/sh -c ${shellQuote(`export LC_ALL=C
L="$HOME/.relay/jobs/${id}/out.log"; [ -f "$L" ] || exit 0
grep -aE '^[{]"type":"(relay.start|thread.started|turn.completed|turn.failed|error)"' "$L"
grep -a '^{"type":"item.completed".*"type":"agent_message"' "$L" | tail -n 1
T=$(sed -n 's/^{"type":"thread.started","thread_id":"\\([A-Za-z0-9-]*\\)".*/\\1/p' "$L" | head -n 1)
B=$(sed -n 's/^{"type":"relay.start","bytes":\\([0-9]*\\)}.*/\\1/p' "$L" | head -n 1)
E=$(sed -n 's/^{"type":"relay.end","bytes":\\([0-9]*\\)}.*/\\1/p' "$L" | head -n 1)
part() { if [ -n "$E" ]; then head -c "$E" "$1"; else cat "$1"; fi | tail -c "+$((\${B:-0}+1))"; }
if [ -n "$T" ]; then
  f=$(find "\${CODEX_HOME:-$HOME/.codex}/sessions" -name "rollout-*-$T.jsonl" 2>/dev/null | head -n 1)
  if [ -f "$f" ]; then
    part "$f" | grep -a '"type":"turn_context"' | tail -n 1
    ${over ? `part "$f" | grep -a '"type":"token_usage_record"'` : ':'}
  fi
fi
${over ? `echo '@tail'; tail -c 4000 "$L" | grep -av '^{' | tail -n 5` : ''}
true`)}`);
  if (res.exitCode !== 0) throw new Error(res.stderr.trim() || '读不到 Codex 的输出');

  const [events, tail = ''] = res.stdout.split(/^@tail\n/m);
  let resumed = false;
  let turn: Json | null = null;
  let turns = 0;
  let failed = false;
  for (const line of events.split('\n')) {
    let e: Json;
    try { e = JSON.parse(line) as Json; } catch { continue; }
    const payload = isRecord(e.payload) ? e.payload : {};
    if (e.type === 'relay.start') resumed = true;
    else if (e.type === 'thread.started') state.threadId = String(e.thread_id);
    else if (e.type === 'turn.completed') { turn = isRecord(e.usage) ? e.usage : null; turns += 1; failed = false; }
    else if (e.type === 'turn.failed') { state.error = isRecord(e.error) ? String(e.error.message) : 'Codex 没有完成'; failed = true; }
    else if (e.type === 'error') { if (!failed) state.error = String(e.message); }
    else if (e.type === 'item.completed' && isRecord(e.item)) state.message = String(e.item.text);
    else if (e.type === 'turn_context' && typeof payload.model === 'string') state.model = payload.model;
    else if (e.type === 'token_usage_record' && isRecord(payload.usage)) { add(state.usage, payload.usage); state.usage.requests += 1; }
  }
  if (state.usage.requests === 0 && turn && !resumed) { add(state.usage, turn); state.usage.requests = turns; }
  if (job.unstarted) { state.error = 'Codex 没有启动成：任务目录建好了，命令没有跑起来'; return state; }
  // An "error" event that Codex got over (a dropped connection) is not a failure.
  if (!failed && !(over && job.exitCode !== 0)) state.error = null;
  if (over && job.exitCode !== 0) state.error ??= tail.trim() || `Codex 退出码 ${job.exitCode}`;
  return state;
}

/** Codex counts cached and newly cached tokens as part of its input. */
function add(sum: CodexState['usage'], u: Json): void {
  const read = count(u.cached_input_tokens);
  const write = count(u.cache_write_input_tokens);
  sum.input += Math.max(0, count(u.input_tokens) - read - write);
  sum.cacheRead += read; sum.cacheWrite += write; sum.output += count(u.output_tokens);
}

/** Commits everything in a worktree. Returns the new commit, or null when nothing changed. */
export async function commitWork(exec: HostExec, cwd: string, message: string): Promise<string | null> {
  const res = await exec(`cd ${shellQuote(cwd)} || exit 1
git add -A || exit 1
if git diff --cached --quiet; then exit 0; fi
git commit -q -m ${shellQuote(message)} >&2 && git rev-parse HEAD`, { timeoutMs: 120_000 });
  if (res.exitCode !== 0) throw new Error(res.stderr.trim() || '提交失败');
  return res.stdout.trim() || null;
}
