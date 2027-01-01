// What has to be on the other machine: the built Saidone and the packages it needs.
// Taken from this installation, so both always run the same.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sha256 } from './state.js';

/** The checkout this file runs from: apps/server/{dist,src}/place. */
export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');

const PARTS = ['apps/server/dist', 'apps/web/dist', 'packages/shared/dist'];
const SCHEMA = 'apps/server/src/db/schema.sql';
/** Claude's own program, 340 MB, for runs with an API key. Saidone uses the one installed there. */
const LEFT_OUT = /^@anthropic-ai\/claude-agent-sdk-/;
const skip = (file: string) => /(^|\/)__tests__(\/|$)|\.map$|\.d\.ts$|\.tsbuildinfo$/.test(file);

function filesIn(dir: string, base = ''): string[] {
  return fs.readdirSync(path.join(dir, base), { withFileTypes: true }).flatMap((e) => {
    const rel = base ? `${base}/${e.name}` : e.name;
    return skip(rel) ? [] : e.isDirectory() ? filesIn(dir, rel) : e.isFile() ? [rel] : [];
  }).sort();
}

interface Package { dir: string; rel: string; id: string }

/** The packages the server needs, with those they need in turn. */
function packages(root: string): Package[] {
  const found = new Map<string, Package>();
  const locate = (name: string, from: string): string | null => {
    for (let at = from; ; at = path.dirname(at)) {
      if (fs.existsSync(path.join(at, 'node_modules', name, 'package.json'))) return path.join(at, 'node_modules', name);
      if (at === root || at === path.dirname(at)) return null;
    }
  };
  const walk = (dir: string) => {
    const own = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')) as Record<string, Record<string, string> | undefined>;
    for (const name of Object.keys({ ...own.dependencies, ...own.optionalDependencies })) {
      if (LEFT_OUT.test(name) || name === '@relay/shared') continue;
      const at = locate(name, dir);
      if (!at || found.has(at)) continue;
      const version = (JSON.parse(fs.readFileSync(path.join(at, 'package.json'), 'utf8')) as { version?: string }).version;
      found.set(at, { dir: fs.realpathSync(at), rel: path.relative(root, at), id: `${path.relative(root, at)}@${version}` });
      walk(at);
    }
  };
  walk(path.join(root, 'apps/server'));
  return [...found.values()].sort((a, b) => a.rel.localeCompare(b.rel));
}

export interface Bundle { version: string; deps: string }

/** Names for the two halves; the same content has the same name everywhere. */
export function describeBundle(root = ROOT): Bundle {
  const parts = PARTS.flatMap((part) => filesIn(path.join(root, part)).map((f) => `${part}/${f} ${sha256(fs.readFileSync(path.join(root, part, f)))}`));
  parts.push(`schema ${sha256(fs.readFileSync(path.join(root, SCHEMA)))}`);
  const deps = sha256([process.platform, process.arch, ...packages(root).map((p) => p.id)].join('\n')).slice(0, 12);
  return { version: sha256([...parts, deps].join('\n')).slice(0, 12), deps };
}

/** Lays the files out the way they will be there. Returns the folder to send. */
export function stageApp(root: string, into: string): void {
  for (const part of PARTS) {
    // Where the server looks for it first, as a package would be.
    const at = part === 'packages/shared/dist' ? 'apps/server/node_modules/@relay/shared/dist' : part;
    for (const f of filesIn(path.join(root, part))) {
      fs.mkdirSync(path.dirname(path.join(into, at, f)), { recursive: true });
      fs.copyFileSync(path.join(root, part, f), path.join(into, at, f));
    }
  }
  fs.copyFileSync(path.join(root, 'packages/shared/package.json'), path.join(into, 'apps/server/node_modules/@relay/shared/package.json'));
  fs.copyFileSync(path.join(root, 'apps/server/package.json'), path.join(into, 'apps/server/package.json'));
  // The build leaves it in the sources.
  fs.copyFileSync(path.join(root, SCHEMA), path.join(into, 'apps/server/dist/db/schema.sql'));
}

export function stageDeps(root: string, into: string): void {
  for (const p of packages(root)) {
    if (!p.rel.startsWith('node_modules/')) throw new Error(`没法打包 ${p.rel}`);
    fs.cpSync(p.dir, path.join(into, p.rel), { recursive: true, dereference: true, filter: (s) => !s.slice(p.dir.length).includes('/node_modules') });
  }
}
