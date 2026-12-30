// Likely commands of a project, read from its own files. Suggestions only: the
// user confirms them once.

import type { CommandSuggestions } from '@relay/shared';
import type { HostExec } from '../runners/detached.js';
import { shellQuoteRemotePath } from '../runners/remote/ssh-control.js';

const READ = ['package.json', 'pyproject.toml', 'go.mod', 'Cargo.toml', 'Makefile'];
const LOOK = ['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb', 'tsconfig.json', 'uv.lock', 'poetry.lock', 'requirements.txt'];

export async function suggestCommands(exec: HostExec, cwd: string): Promise<CommandSuggestions> {
  // One round trip; the markers keep login-shell banners out.
  const res = await exec(`cd ${shellQuoteRemotePath(cwd)} || exit 1
${READ.map((f) => `if [ -f ${f} ]; then printf '\\n@@relay %s ' ${f}; head -c 200000 ${f} | base64 | tr -d '\\n'; echo; fi`).join('\n')}
${LOOK.map((f) => `[ -f ${f} ] && printf '\\n@@relay %s -\\n' ${f}`).join('\n')}
true`);
  if (res.exitCode !== 0) throw new Error(`读不到项目目录：${res.stderr.trim().slice(-300)}`);
  const files = new Map([...res.stdout.matchAll(/^@@relay (\S+) (\S+)$/gm)].map((m) => [m[1], m[2] === '-' ? '' : Buffer.from(m[2], 'base64').toString('utf8')]));
  return inferCommands(files);
}

export function inferCommands(files: Map<string, string>): CommandSuggestions {
  const out: CommandSuggestions = {};
  const add = (more: CommandSuggestions) => { for (const [k, v] of Object.entries(more)) out[k as keyof CommandSuggestions] ??= v; };
  const has = (name: string) => files.has(name);

  if (has('package.json')) {
    let pkg: { scripts?: Record<string, string>; dependencies?: Record<string, string>; devDependencies?: Record<string, string> } = {};
    try { pkg = JSON.parse(files.get('package.json')!); } catch { /* suggestions from the other files still help */ }
    const [run, setup] = has('pnpm-lock.yaml') ? ['pnpm run', 'pnpm install --frozen-lockfile'] : has('yarn.lock') ? ['yarn', 'yarn install --frozen-lockfile']
      : has('bun.lock') || has('bun.lockb') ? ['bun run', 'bun install --frozen-lockfile'] : ['npm run', has('package-lock.json') ? 'npm ci' : 'npm install'];
    const script = (...names: string[]) => {
      const name = names.find((x) => pkg.scripts?.[x] && !/no test specified/.test(pkg.scripts[x]));
      return name && `${run} ${name}`;
    };
    const typescript = has('tsconfig.json') && (pkg.devDependencies?.typescript || pkg.dependencies?.typescript);
    add(defined({
      setupCmd: setup, lintCmd: script('lint'), typecheckCmd: script('typecheck', 'type-check', 'check-types', 'tsc') ?? (typescript ? 'npx tsc --noEmit' : undefined),
      testCmd: script('test'), releaseCmd: script('release', 'deploy', 'publish'),
    }));
  }
  if (has('pyproject.toml')) {
    const text = files.get('pyproject.toml')!;
    const [run, setup] = has('uv.lock') ? ['uv run ', 'uv sync'] : has('poetry.lock') ? ['poetry run ', 'poetry install'] : ['', undefined];
    add(defined({
      setupCmd: setup, lintCmd: /\bruff\b/.test(text) ? `${run}ruff check .` : undefined,
      typecheckCmd: /\bpyright\b/.test(text) ? `${run}pyright` : /\bmypy\b/.test(text) ? `${run}mypy .` : undefined, testCmd: /\bpytest\b/.test(text) ? `${run}pytest` : undefined,
    }));
  }
  if (has('go.mod')) add({ lintCmd: 'go vet ./...', typecheckCmd: 'go build ./...', testCmd: 'go test ./...' });
  if (has('Cargo.toml')) add({ typecheckCmd: 'cargo check', testCmd: 'cargo test' });
  if (has('Makefile')) {
    const targets = new Set([...files.get('Makefile')!.matchAll(/^([\w-]+)\s*:(?!=)/gm)].map((m) => m[1]));
    const make = (...names: string[]) => { const hit = names.find((x) => targets.has(x)); return hit && `make ${hit}`; };
    add(defined({ lintCmd: make('lint'), typecheckCmd: make('typecheck', 'type-check'), testCmd: make('test', 'check'), releaseCmd: make('release', 'deploy', 'publish') }));
  }
  return out;
}

const defined = (x: Record<keyof CommandSuggestions, string | undefined> | Partial<Record<keyof CommandSuggestions, string | undefined>>): CommandSuggestions =>
  Object.fromEntries(Object.entries(x).filter(([, v]) => v));
