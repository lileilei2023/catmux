import { execFile, execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { RelayDatabase } from '../db/database.js';
import { changedDeliverables, snapshot } from '../routes/turn-artifacts.js';
import { shellExec, type ShellExec } from '../runners/tmux.js';

const clean: string[] = [];
const fixture = () => { const dir = mkdtempSync(join(tmpdir(), 'relay-snapshot-')); clean.push(dir); return dir; };
afterEach(() => { for (const dir of clean.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const viaSsh: ShellExec = (script) => new Promise(resolve => execFile('/bin/sh', ['-c', script], (err, stdout, stderr) =>
  resolve({ exitCode: err ? 1 : 0, stdout, stderr })));

it.each([false, true])('detects deliverables without tool names (git=%s)', async (git) => {
  const root = fixture();
  const cwd = join(root, 'nested');
  mkdirSync(cwd);
  const command = (...args: string[]) => execFileSync('git', ['-C', root, ...args]);
  if (git) {
    command('init', '-q');
    command('-c', 'user.name=Saidone', '-c', 'user.email=relay@example.test', 'commit', '--allow-empty', '-qm', 'base');
  }
  for (const file of ['old.csv', 'same.png', 'old.ts']) writeFileSync(join(cwd, file), 'initial');
  const exec = git ? viaSsh : shellExec(null);
  const before = (await snapshot(exec, cwd))!;
  expect([...before.files.keys()].sort()).toEqual(['old.csv', 'same.png']);
  writeFileSync(join(cwd, 'old.csv'), 'different contents');
  writeFileSync(join(cwd, 'old.ts'), 'let x = 1');
  writeFileSync(join(cwd, '验收 清单.HTML'), '<h1>ok</h1>');
  if (git) {
    writeFileSync(join(cwd, 'already committed.pdf'), 'pdf');
    command('add', 'nested/already committed.pdf');
    command('-c', 'user.name=Saidone', '-c', 'user.email=relay@example.test', 'commit', '-qm', 'made in turn');
  }
  const after = (await snapshot(exec, cwd, before))!;
  expect(changedDeliverables(before, after).sort()).toEqual([
    ...(git ? ['already committed.pdf'] : []), 'old.csv', '验收 清单.HTML',
  ]);
});

it('leaves the index alone, so that a commit made at the same moment does not fail', async () => {
  const cwd = fixture();
  const git = (...args: string[]) => execFileSync('git', ['-C', cwd, '-c', 'user.name=T', '-c', 'user.email=t@example.test', ...args]);
  writeFileSync(join(cwd, 'a.csv'), 'a');
  git('init', '-q'); git('add', '.'); git('commit', '-qm', 'base');
  // Same content, other time: git would note that in the index, and hold index.lock meanwhile.
  utimesSync(join(cwd, 'a.csv'), 1_000_000, 1_000_000);
  const before = readFileSync(join(cwd, '.git/index'));
  expect((await snapshot(shellExec(null), cwd))!.files.size).toBe(0);
  expect(readFileSync(join(cwd, '.git/index')).equals(before)).toBe(true);
});

it('updates the same artifact id rather than duplicating the file across turns', () => {
  const db = new RelayDatabase(join(fixture(), 'test.sqlite'));
  try {
    const project = db.createProject({ name: 'p', cwd: '/workspace' });
    const session = db.createSession({ project_id: project.id, cwd: project.cwd, title: 't', runner_mode: 'native' });
    const first = db.recordFileArtifact(session, 'out/report.html', 'file_create');
    const second = db.recordFileArtifact(session, 'out/report.html', 'file_edit');
    expect(second.id).toBe(first.id);
    expect(second.meta.updated_at).toBeGreaterThanOrEqual(first.created_at);
    expect(db.listArtifacts(session.id)).toEqual([second]);
  } finally { db.close(); }
});
