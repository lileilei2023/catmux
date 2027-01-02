import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import type { Project, RemoteHost, GateReport } from '@relay/shared';
import type { VerificationGateInput } from '../gate/index.js';
import type { RouteContext } from '../routes/context.js';
import { execRemoteCommand, loginCommand, shellQuote, shellQuoteRemotePath, without255, type ExecRemoteCommandOptions } from '../runners/remote/ssh-control.js';
import { execGit, type CommandRunner } from './exec.js';

export function sshRunner(host: RemoteHost, opts?: ExecRemoteCommandOptions): CommandRunner {
  const run: CommandRunner = async (cmd, args, options) => {
    if (!options?.cwd) throw new Error('SSH 命令缺少工作目录');
    const script = [
      'cd ' + shellQuoteRemotePath(options.cwd) + ' || { echo "远端仓库路径不可用" >&2; exit 1; }',
      'export GIT_OPTIONAL_LOCKS=0 GIT_TERMINAL_PROMPT=0 GH_PROMPT_DISABLED=1 GH_NO_UPDATE_NOTIFIER=1 NO_COLOR=1 GIT_PAGER=cat',
      'exec ' + [cmd, ...args].map(shellQuote).join(' '),
    ].join('; ');
    return execRemoteCommand(host, loginCommand(without255(script)), {
      ...opts, timeoutMs: options.timeoutMs ?? opts?.timeoutMs, maxBuffer: options.maxBuffer ?? opts?.maxBuffer,
    });
  };
  return Object.assign(run, { remote: true });
}

export function projectRunner(project: Project, ctx: RouteContext) {
  if (!project.remote_host_id) return ctx.gitRunner;
  const host = ctx.db.getRemoteHost(project.remote_host_id);
  if (!host) throw new Error('项目绑定的 SSH 执行器不存在');
  return sshRunner(host, ctx.remoteSshOpts);
}

// Only replace the inherited "main" default when it does not exist.
export async function baseFor(cwd: string, name: string, runner?: CommandRunner) {
  if (name !== 'main') return name;
  const git = (args: string[]) => execGit(cwd, args, { runner });
  for (const ref of ['refs/heads/main', 'refs/remotes/origin/main']) {
    if ((await git(['rev-parse', '--verify', '--quiet', ref])).exitCode === 0) return name;
  }
  const head = await git(['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']);
  if (head.exitCode === 0 && head.stdout.startsWith('origin/')) return head.stdout.trim().slice(7);
  return (await git(['rev-parse', '--verify', '--quiet', 'refs/heads/master'])).exitCode === 0 ? 'master' : name;
}

// Send the same gate implementation to Node on the executor. No local checkout,
// remote package installation or shell interpolation of the project config.
let gateBundle: string | undefined;
export async function remoteGate(runner: CommandRunner, input: VerificationGateInput): Promise<GateReport> {
  if (!gateBundle) {
    const file = import.meta.url.endsWith('.ts') ? 'index.ts' : 'index.js';
    const result = await build({
      entryPoints: [fileURLToPath(new URL('../gate/' + file, import.meta.url))],
      bundle: true, platform: 'node', format: 'cjs', write: false, minify: true,
    });
    gateBundle = gzipSync(result.outputFiles[0].contents).toString('base64');
  }
  const script = `const m={exports:{}};
    new Function('module','exports','require',require('node:zlib').gunzipSync(Buffer.from(process.argv[1],'base64')).toString())(m,m.exports,require);
    m.exports.runVerificationGate(JSON.parse(process.argv[2])).then(r=>console.log(JSON.stringify(r))).catch(e=>{console.error(e.message);process.exitCode=1});`;
  const res = await runner('node', ['-e', script, gateBundle, JSON.stringify(input)], {
    cwd: input.worktreePath, timeoutMs: 3 * (input.timeoutMs ?? 120000) + 30000,
  });
  if (res.exitCode !== 0) throw new Error('远端验收失败，请检查 Node 和项目依赖。' + res.stderr.slice(-500));
  return JSON.parse(res.stdout.trim().split('\n').at(-1)!);
}
