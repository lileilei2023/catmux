import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { commitWork, pollCodex, startCodex, type CodexState } from '../runners/codex-exec.js';
import { hostExec } from '../runners/detached.js';
import { readRunLog, wholeBytes } from '../runners/run-log.js';
import { plainExec } from '../runners/transcript-files.js';

const home = realpathSync(mkdtempSync(join(tmpdir(), 'relay-codex-')));
const shell = process.env.SHELL;
const exec = hostExec(null);
const id = (name: string) => `c${process.pid}-${name}`;

// Stands in for codex: same events, usage that adds up over the thread, and a
// thread record that also holds the requests of earlier jobs.
const FAKE = `#!/bin/sh
echo "$PWD|$*" >> "$HOME/calls"
P=$(cat); printf '%s' "$P" > "$HOME/prompt"
R="$HOME/.codex/sessions/2026/12/01/rollout-2026-th-1.jsonl"; mkdir -p "$(dirname "$R")"
echo '{"type":"thread.started","thread_id":"th-1"}'
echo '{"type":"item.completed","item":{"id":"i0","type":"error","message":"a config warning"}}'
case "$P" in *fail*) echo '{"type":"error","message":"Reconnecting... 1/5"}'; echo '{"type":"turn.failed","error":{"message":"用量到上限了"}}'; exit 1;; esac
echo '{"type":"turn_context","payload":{"model":"gpt-x"}}' >> "$R"
for i in 1 2; do echo '{"type":"token_usage_record","payload":{"usage":{"input_tokens":1000,"cached_input_tokens":700,"cache_write_input_tokens":200,"output_tokens":30}}}' >> "$R"; done
echo '{"type":"item.completed","item":{"id":"i1","type":"command_execution","command":"ls","aggregated_output":"no","exit_code":2,"status":"failed"}}'
echo '{"type":"item.completed","item":{"id":"i2","type":"agent_message","text":"做完了"}}'
echo '{"type":"turn.completed","usage":{"input_tokens":99999,"cached_input_tokens":0,"cache_write_input_tokens":0,"output_tokens":999}}'
`;

beforeAll(() => {
  vi.stubEnv('HOME', home);
  vi.stubEnv('CODEX_HOME', '');
  process.env.SHELL = '/bin/sh';
  mkdirSync(join(home, 'bin'));
  writeFileSync(join(home, 'bin/codex'), FAKE);
  chmodSync(join(home, 'bin/codex'), 0o755);
  // A real tmux server would run the job with the real HOME, and the real codex.
  writeFileSync(join(home, 'bin/tmux'), '#!/bin/sh\n[ "$1" = new-session ] && nohup sh -c "$5" >/dev/null 2>&1 &\n');
  chmodSync(join(home, 'bin/tmux'), 0o755);
  writeFileSync(join(home, '.profile'), 'export PATH="$HOME/bin:$PATH"\n');
  // Never spend real tokens: stop here when the stand-ins are not what would run.
  const found = execFileSync('/bin/sh', ['-lc', 'command -v codex tmux'], { encoding: 'utf8' });
  if (found !== `${home}/bin/codex\n${home}/bin/tmux\n`) throw new Error(`Not isolated: ${found}`);
});
afterAll(() => { vi.unstubAllEnvs(); process.env.SHELL = shell; rmSync(home, { recursive: true, force: true }); });

async function finished(job: string): Promise<CodexState> {
  return vi.waitFor(async () => {
    const s = await pollCodex(exec, job);
    expect(s.state).not.toBe('running');
    return s;
  }, { timeout: 10_000, interval: 100 });
}

it('runs, resumes, and charges each job only for its own requests', async () => {
  const prompt = `it's "$HOME" \`x\` 中文`;
  await startCodex(exec, { id: id('one'), cwd: home, prompt, sandbox: 'workspace-write' });
  const one = await finished(id('one'));
  const usage = { input: 200, cacheRead: 1400, cacheWrite: 400, output: 60, requests: 2 };
  expect(one).toEqual({ state: 'exited', exitCode: 0, threadId: 'th-1', message: '做完了', error: null, usage, model: 'gpt-x', logRef: `~/.relay/jobs/${id('one')}/out.log` });
  expect(readFileSync(join(home, 'prompt'), 'utf8')).toBe(prompt);

  await startCodex(exec, { id: id('two'), cwd: home, prompt: 'more', sandbox: 'read-only', resumeThread: one.threadId! });
  expect((await finished(id('two'))).usage).toEqual(usage);
  expect((await pollCodex(exec, id('one'))).usage).toEqual(usage); // The thread went on since.
  expect(readFileSync(join(home, 'calls'), 'utf8').trim().split('\n')).toEqual([
    `${home}|exec --json -s workspace-write --skip-git-repo-check -C ${home} -`,
    `${home}|exec resume --json --skip-git-repo-check -c sandbox_mode="read-only" th-1 -`,
  ]);

  const log = await readRunLog(plainExec(null), { log_ref: one.logRef, status: 'passed' }, 0);
  expect(log).toMatchObject({ done: true, entries: [
    { kind: 'result', text: 'a config warning' }, { kind: 'tool', name: 'Bash', text: 'ls' },
    { kind: 'result', text: 'no\n（退出码 2）' }, { kind: 'text', text: '做完了' },
  ] });
}, 30_000);

it('says why it failed, and does not take a warning for a failure', async () => {
  await startCodex(exec, { id: id('bad'), cwd: home, prompt: 'please fail', sandbox: 'read-only' });
  expect(await finished(id('bad'))).toMatchObject({ exitCode: 1, error: '用量到上限了', message: null });
  writeFileSync(join(home, 'bin/codex'), '#!/bin/sh\necho "codex: not logged in" >&2; exit 7\n');
  await startCodex(exec, { id: id('gone'), cwd: home, prompt: 'x', sandbox: 'read-only' });
  expect(await finished(id('gone'))).toMatchObject({ exitCode: 7, error: 'codex: not logged in', threadId: null });
  expect(await pollCodex(exec, id('never'))).toMatchObject({ state: 'unknown', error: null });
}, 30_000);

it('commits what Codex left in a linked worktree', async () => {
  const repo = join(home, 'repo');
  const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' });
  mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.name', 't'); git(repo, 'config', 'user.email', 't@t');
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'init');
  git(repo, 'worktree', 'add', '-q', join(home, 'wt'), '-b', 'lane');
  const wt = join(home, 'wt');
  expect(await commitWork(exec, wt, 'nothing')).toBeNull();
  writeFileSync(join(wt, '新文件.txt'), 'x');
  const sha = await commitWork(exec, wt, `it's done\n\nRelay-Item: 3`);
  expect(sha).toMatch(/^[0-9a-f]{40}$/);
  expect(git(wt, 'log', '-1', '--format=%H %b').trim()).toBe(`${sha} Relay-Item: 3`);
  expect(existsSync(join(repo, '新文件.txt'))).toBe(false);
});

it('reads plain output in pieces without breaking characters or lines', async () => {
  const file = join(home, 'out.log');
  const exec2 = plainExec(null);
  const text = `${'第一行，很长的中文。'.repeat(20_000)}\n\x1b[32m绿色\x1b[0m\n10%\r100%\n没有换行的结尾`;
  writeFileSync(file, text);
  const read = async (status: 'running' | 'passed') => {
    let out = ''; let after = 0; let pages = 0;
    for (;;) {
      const page = (await readRunLog(exec2, { log_ref: file, status }, after))!;
      out += page.entries.map((e) => e.text).join('\n');
      pages += 1;
      if (page.done || page.next === after || pages > 20) return { out, pages, done: page.done, next: page.next };
      after = page.next;
    }
  };
  const over = await read('passed');
  expect(over.pages).toBeGreaterThan(1);
  expect(over).toMatchObject({ done: true, next: Buffer.byteLength(text) });
  expect(over.out).not.toContain('\uFFFD');
  expect(over.out.startsWith('第一行，很长的中文。'.repeat(20_000))).toBe(true);
  expect(over.out.endsWith('绿色\n100%\n没有换行的结尾')).toBe(true);
  const live = await read('running'); // The last line may still grow.
  expect(live.done).toBe(false);
  expect(live.out).not.toContain('没有换行');
  expect(await readRunLog(exec2, { log_ref: join(home, 'none'), status: 'passed' }, 0)).toBeNull();

  const cut = Buffer.from('好'.repeat(100_000)).subarray(0, 256 * 1024);
  expect(cut.subarray(0, wholeBytes(cut, false)).toString('utf8')).not.toContain('\uFFFD');
});
