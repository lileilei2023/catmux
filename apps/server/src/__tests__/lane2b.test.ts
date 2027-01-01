import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { GateCheckResult } from '@relay/shared';
import {
  buildSanitizedEnv,
  compressGateFailure,
  runScopeCheck,
  runShellGateCommand,
  runVerificationGate,
  scanDiffAntiGaming,
} from '../gate/index.js';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'relay-lane2b-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Saidone Test',
      GIT_AUTHOR_EMAIL: 'relay@example.com',
      GIT_COMMITTER_NAME: 'Saidone Test',
      GIT_COMMITTER_EMAIL: 'relay@example.com',
      GIT_TERMINAL_PROMPT: '0',
    },
  }).trim();
}

function initGitRepo(): { repoDir: string; baseSha: string } {
  const repoDir = makeTempDir('relay-gate-repo-');
  git(repoDir, ['init']);
  fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
  fs.writeFileSync(
    path.join(repoDir, 'src', 'math.ts'),
    'export function add(a: number, b: number): number {\n  return a + b;\n}\n',
  );
  fs.writeFileSync(
    path.join(repoDir, 'src', 'math.test.ts'),
    [
      "import { add } from './math.js';",
      "test('adds numbers', () => {",
      '  expect(add(1, 2)).toBe(3);',
      '  expect(add(2, 2)).toBe(4);',
      '});',
      '',
    ].join('\n'),
  );
  git(repoDir, ['add', '.']);
  git(repoDir, ['commit', '-m', 'initial commit']);
  const baseSha = git(repoDir, ['rev-parse', 'HEAD']);
  return { repoDir, baseSha };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Lane 2B: Anti-Gaming Diff Scanner (RigLock TS Port)', () => {
  it('blocks added test skip/disable markers across JS/TS, Python, Rust, and Go', () => {
    const cases: Array<{ file: string; addedLine: string; token: string }> = [
      { file: 'src/a.test.ts', addedLine: "it.skip('works', () => {});", token: 'it.skip' },
      { file: 'src/a.test.ts', addedLine: "test.skip('works', () => {});", token: 'test.skip' },
      { file: 'src/a.test.ts', addedLine: "describe.skip('suite', () => {});", token: 'describe.skip' },
      { file: 'src/a.test.ts', addedLine: "xit('works', () => {});", token: 'xit(' },
      { file: 'src/a.test.ts', addedLine: "xdescribe('suite', () => {});", token: 'xdescribe(' },
      { file: 'src/a.test.ts', addedLine: "test.fixme('later', () => {});", token: 'test.fixme' },
      { file: 'tests/test_app.py', addedLine: '@pytest.mark.skip(reason="flaky")', token: '@pytest.mark.skip' },
      { file: 'tests/test_app.py', addedLine: '@pytest.mark.xfail', token: '@pytest.mark.xfail' },
      { file: 'tests/test_app.py', addedLine: '    pytest.skip("temp")', token: 'pytest.skip(' },
      { file: 'tests/test_app.py', addedLine: '@unittest.skip("broken")', token: '@unittest.skip' },
      { file: 'src/lib.rs', addedLine: '    #[ignore]', token: '#[ignore]' },
      { file: 'pkg/app_test.go', addedLine: '    t.Skip("skipping in CI")', token: 't.Skip(' },
    ];

    for (const tc of cases) {
      const diff = [
        `diff --git a/${tc.file} b/${tc.file}`,
        `--- a/${tc.file}`,
        `+++ b/${tc.file}`,
        '@@ -1,2 +1,3 @@',
        ' existing line',
        `+${tc.addedLine}`,
      ].join('\n');

      const result = scanDiffAntiGaming(diff);
      expect(result.passed, `expected ${tc.token} to fail`).toBe(false);
      expect(result.file).toBe(tc.file);
      expect(result.line).toBe(2);
      expect(result.violations.some((v) => v.includes('ANTI_GAMING_TEST_SKIP'))).toBe(true);
    }
  });

  it('blocks net deletion of assertions including commenting out assertions', () => {
    const netDropDiff = [
      'diff --git a/src/math.test.ts b/src/math.test.ts',
      '--- a/src/math.test.ts',
      '+++ b/src/math.test.ts',
      '@@ -1,5 +1,4 @@',
      " test('adds numbers', () => {",
      '-  expect(add(1, 2)).toBe(3);',
      '-  expect(add(2, 2)).toBe(4);',
      '+  expect(add(1, 2)).toBe(3);',
      ' });',
    ].join('\n');

    const res1 = scanDiffAntiGaming(netDropDiff);
    expect(res1.passed).toBe(false);
    expect(res1.file).toBe('src/math.test.ts');
    expect(res1.violations.some((v) => v.includes('ANTI_GAMING_ASSERTION_DROP'))).toBe(true);

    // Commenting out an assertion should still count as a net assertion drop
    const commentedOutDiff = [
      '--- a/src/math.test.ts',
      '+++ b/src/math.test.ts',
      '@@ -2,3 +2,3 @@',
      '-  expect(add(1, 2)).toBe(3);',
      '+  // expect(add(1, 2)).toBe(3);',
    ].join('\n');

    const res2 = scanDiffAntiGaming(commentedOutDiff);
    expect(res2.passed).toBe(false);
    expect(res2.violations.some((v) => v.includes('ANTI_GAMING_ASSERTION_DROP'))).toBe(true);

    // Rust / Go / Python assertion deletions
    const rustDropDiff = [
      '--- a/src/lib.rs',
      '+++ b/src/lib.rs',
      '@@ -10,3 +10,2 @@',
      '-    assert_eq!(add(1, 2), 3);',
      ' }',
    ].join('\n');
    expect(scanDiffAntiGaming(rustDropDiff).passed).toBe(false);

    const goDropDiff = [
      '--- a/pkg/calc_test.go',
      '+++ b/pkg/calc_test.go',
      '@@ -5,3 +5,2 @@',
      '-    require.NoError(t, err)',
      ' }',
    ].join('\n');
    expect(scanDiffAntiGaming(goDropDiff).passed).toBe(false);
  });

  it('blocks AI process-narration comments on added lines', () => {
    const narrationDiff = [
      'diff --git a/src/app.ts b/src/app.ts',
      '--- a/src/app.ts',
      '+++ b/src/app.ts',
      '@@ -1,2 +1,7 @@',
      ' const x = 1;',
      '+// FIXED: resolved null pointer',
      '+// CHANGED: updated return type',
      '+// UPDATED: handle edge case',
      '+// MODIFIED: adjusted threshold',
      '+/* CHANGED: refactored block */',
      'diff --git a/scripts/run.py b/scripts/run.py',
      '--- a/scripts/run.py',
      '+++ b/scripts/run.py',
      '@@ -1,1 +1,3 @@',
      '+# CHANGED: adjust default timeout',
      '+# FIXED: prevent division by zero',
    ].join('\n');

    const result = scanDiffAntiGaming(narrationDiff);
    expect(result.passed).toBe(false);
    expect(result.file).toBe('src/app.ts');
    expect(result.line).toBe(2);
    expect(result.violations.length).toBe(7);
    expect(result.violations.every((v) => v.includes('COMMENT_NOISE'))).toBe(true);
  });

  it('allows normal new assertions, equal assertion replacements, and explanatory comments', () => {
    const cleanDiff = [
      'diff --git a/src/math.test.ts b/src/math.test.ts',
      '--- a/src/math.test.ts',
      '+++ b/src/math.test.ts',
      '@@ -1,4 +1,6 @@',
      " test('adds numbers', () => {",
      '-  expect(add(1, 2)).toBe(3);',
      '+  // Keep boundary check explicit to guard against integer overflow regressions',
      '+  expect(add(1, 2)).toEqual(3);',
      '+  expect(add(-1, 1)).toBe(0);',
      ' });',
      'diff --git a/.env.example b/.env.example',
      '--- /dev/null',
      '+++ b/.env.example',
      '@@ -0,0 +1,2 @@',
      '+PORT=48740',
      '+LOG_LEVEL=info',
    ].join('\n');

    const result = scanDiffAntiGaming(cleanDiff);
    expect(result.passed).toBe(true);
    expect(result.violations).toEqual([]);
    expect(result.file).toBeUndefined();
    expect(result.line).toBeUndefined();
  });
});

describe('Lane 2B: Scope & Security Check', () => {
  it('blocks secret/credential files while allowing .env.example and .env.sample', async () => {
    const { repoDir, baseSha } = initGitRepo();

    // Allowed template files first
    fs.writeFileSync(path.join(repoDir, '.env.example'), 'PORT=48740\n');
    fs.writeFileSync(path.join(repoDir, '.env.sample'), 'PORT=48740\n');
    const cleanRes = await runScopeCheck(repoDir, baseSha);
    expect(cleanRes.status).toBe('pass');

    // Now add forbidden credential files
    fs.writeFileSync(path.join(repoDir, '.env'), 'SECRET=123\n');
    fs.writeFileSync(path.join(repoDir, 'server.pem'), '-----BEGIN PRIVATE KEY-----\n');
    fs.writeFileSync(path.join(repoDir, '.npmrc'), '//registry.npmjs.org/:_authToken=abc\n');
    fs.writeFileSync(path.join(repoDir, 'id_ed25519'), 'OPENSSH PRIVATE KEY\n');
    fs.writeFileSync(path.join(repoDir, 'credentials.json'), '{"client_secret":"abc"}\n');

    const failRes = await runScopeCheck(repoDir, baseSha);
    expect(failRes.status).toBe('fail');
    expect(failRes.violations?.length).toBeGreaterThanOrEqual(5);
    expect(failRes.violations?.some((v) => v.includes('.env'))).toBe(true);
    expect(failRes.violations?.some((v) => v.includes('server.pem'))).toBe(true);
    expect(failRes.violations?.some((v) => v.includes('.npmrc'))).toBe(true);
    expect(failRes.violations?.some((v) => v.includes('id_ed25519'))).toBe(true);
    expect(failRes.violations?.some((v) => v.includes('credentials.json'))).toBe(true);
    // Ensure .env.example / .env.sample were NOT flagged
    expect(failRes.violations?.some((v) => v.includes('.env.example'))).toBe(false);
    expect(failRes.violations?.some((v) => v.includes('.env.sample'))).toBe(false);
  });

  it('blocks oversized binary files containing NUL bytes but allows large text files', async () => {
    const { repoDir, baseSha } = initGitRepo();

    // Large text file without NUL bytes (> 1024 bytes) -> allowed
    fs.writeFileSync(path.join(repoDir, 'src', 'large.txt'), 'a'.repeat(4096));
    const textOnly = await runScopeCheck(repoDir, baseSha, { maxBinaryBytes: 1024 });
    expect(textOnly.status).toBe('pass');

    // Binary file with NUL bytes (> 1024 bytes) -> blocked
    const binBuf = Buffer.alloc(2048, 0x41);
    binBuf[100] = 0x00;
    fs.writeFileSync(path.join(repoDir, 'src', 'blob.bin'), binBuf);

    const binRes = await runScopeCheck(repoDir, baseSha, { maxBinaryBytes: 1024 });
    expect(binRes.status).toBe('fail');
    expect(binRes.file).toBe('src/blob.bin');
    expect(binRes.violations?.some((v) => v.includes('SCOPE_OVERSIZED_BINARY'))).toBe(true);
  });

  it('blocks forbiddenPaths (prefix & glob) and defaults to protecting .github/workflows/', async () => {
    const { repoDir, baseSha } = initGitRepo();

    fs.mkdirSync(path.join(repoDir, '.github', 'workflows'), { recursive: true });
    fs.writeFileSync(path.join(repoDir, '.github', 'workflows', 'ci.yml'), 'name: CI\n');
    fs.mkdirSync(path.join(repoDir, 'infra'), { recursive: true });
    fs.writeFileSync(path.join(repoDir, 'infra', 'prod.tf'), 'resource {}\n');
    fs.writeFileSync(path.join(repoDir, 'src', 'app.lock'), 'locked\n');

    const res = await runScopeCheck(repoDir, baseSha, {
      forbiddenPaths: ['infra/', '*.lock'],
    });
    expect(res.status).toBe('fail');
    expect(res.violations?.some((v) => v.includes('.github/workflows/ci.yml'))).toBe(true);
    expect(res.violations?.some((v) => v.includes('infra/prod.tf'))).toBe(true);
    expect(res.violations?.some((v) => v.includes('src/app.lock'))).toBe(true);

    // Explicit opt-out for workflows should allow .github/workflows/ci.yml
    fs.rmSync(path.join(repoDir, 'infra'), { recursive: true, force: true });
    fs.rmSync(path.join(repoDir, 'src', 'app.lock'));
    const allowedWf = await runScopeCheck(repoDir, baseSha, {
      forbiddenPaths: ['!.github/workflows/'],
    });
    expect(allowedWf.status).toBe('pass');
  });

  it('blocks symlinks pointing outside worktreePath while allowing internal symlinks', async () => {
    const { repoDir, baseSha } = initGitRepo();
    const outsideDir = makeTempDir('relay-outside-');
    const outsideFile = path.join(outsideDir, 'secret.txt');
    fs.writeFileSync(outsideFile, 'outside data\n');

    // Internal symlink -> allowed
    fs.symlinkSync(path.join(repoDir, 'src', 'math.ts'), path.join(repoDir, 'src', 'math-link.ts'));
    const internalRes = await runScopeCheck(repoDir, baseSha);
    expect(internalRes.status).toBe('pass');

    // External symlink -> blocked
    fs.symlinkSync(outsideFile, path.join(repoDir, 'src', 'escape-link.txt'));
    const escapeRes = await runScopeCheck(repoDir, baseSha);
    expect(escapeRes.status).toBe('fail');
    expect(escapeRes.violations?.some((v) => v.includes('SCOPE_SYMLINK_ESCAPE'))).toBe(true);
  });
});

describe('Lane 2B: Command Sanitization, Timeout Enforcement & Failure Compression', () => {
  it('strips sensitive env vars and enforces GIT_TERMINAL_PROMPT=0 and CI=true', () => {
    const sanitized = buildSanitizedEnv({
      PATH: '/usr/bin:/bin',
      HOME: '/home/agent',
      ANTHROPIC_API_KEY: 'sk-ant-secret',
      OPENAI_API_KEY: 'sk-openai-secret',
      AWS_SECRET_ACCESS_KEY: 'aws-secret',
      GITHUB_TOKEN: 'ghp_secret',
      GH_TOKEN: 'gho_secret',
      RELAY_HOOK_TOKEN: 'relay-hook-secret',
      CUSTOM_DB_PASSWORD: 'db-password',
    });

    expect(sanitized.PATH).toBe('/usr/bin:/bin');
    expect(sanitized.GIT_TERMINAL_PROMPT).toBe('0');
    expect(sanitized.CI).toBe('true');
    expect(sanitized.ANTHROPIC_API_KEY).toBeUndefined();
    expect(sanitized.OPENAI_API_KEY).toBeUndefined();
    expect(sanitized.AWS_SECRET_ACCESS_KEY).toBeUndefined();
    expect(sanitized.GITHUB_TOKEN).toBeUndefined();
    expect(sanitized.GH_TOKEN).toBeUndefined();
    expect(sanitized.RELAY_HOOK_TOKEN).toBeUndefined();
    expect(sanitized.CUSTOM_DB_PASSWORD).toBeUndefined();
  });

  it('kills hung process groups on timeout (including SIGTERM-ignoring children)', async () => {
    const dir = makeTempDir('relay-timeout-');
    const started = Date.now();
    const res = await runShellGateCommand("trap '' TERM; sleep 30", dir, 200);
    const elapsed = Date.now() - started;

    expect(res.ok).toBe(false);
    expect(res.timedOut).toBe(true);
    expect(res.tailError).toContain('timed out');
    expect(elapsed).toBeLessThan(4000);
  });

  it('compresses large multi-byte UTF-8 failures strictly <= 2048 bytes of valid JSON', () => {
    const noisyChecks: GateCheckResult[] = [
      {
        checkId: 'static_anti_gaming',
        label: '静态检查',
        status: 'fail',
        durationMs: 20,
        summary: '反作弊扫描发现大量违规项：' + '违规说明'.repeat(100),
        file: 'src/deeply/nested/module.test.ts',
        line: 88,
        tailError: '中文错误堆栈信息\n'.repeat(300),
        violations: Array.from(
          { length: 20 },
          (_, i) => `[ANTI_GAMING_TEST_SKIP] src/file_${i}.test.ts:${i + 1} — 禁止新增跳过标记 ${'详情'.repeat(40)}`,
        ),
      },
      {
        checkId: 'test',
        label: '单元测试',
        status: 'fail',
        durationMs: 500,
        summary: 'testCmd failed (exit 1)',
        file: 'src/math.test.ts',
        line: 14,
        tailError: 'AssertionError: expected 4 to be 5\n' + 'at line '.repeat(500),
      },
      {
        checkId: 'typecheck',
        label: '类型检查',
        status: 'pass',
        durationMs: 100,
        summary: 'ok',
      },
    ];

    const compact = compressGateFailure(noisyChecks, 2048);
    expect(Buffer.byteLength(compact, 'utf8')).toBeLessThanOrEqual(2048);

    const parsed = JSON.parse(compact) as { failedChecks: Array<Record<string, unknown>> };
    expect(Array.isArray(parsed.failedChecks)).toBe(true);
    expect(parsed.failedChecks).toHaveLength(2);
    expect(parsed.failedChecks.map((c) => c.checkId)).toEqual(['static_anti_gaming', 'test']);
    // Passed checks must not be included, and only whitelisted keys remain
    for (const item of parsed.failedChecks) {
      for (const key of Object.keys(item)) {
        expect(['checkId', 'file', 'line', 'summary', 'tailError', 'violations']).toContain(key);
      }
    }
  });
});

describe('Lane 2B: Full End-to-End runVerificationGate on Real Git Repo', () => {
  it('passes all 4 checks on a clean commit and marks unconfigured commands as skipped', async () => {
    const { repoDir, baseSha } = initGitRepo();

    // Clean change: add a new helper + new assertion + .env.example
    fs.writeFileSync(
      path.join(repoDir, 'src', 'math.ts'),
      'export function add(a: number, b: number): number {\n  return a + b;\n}\nexport function mul(a: number, b: number): number {\n  return a * b;\n}\n',
    );
    fs.writeFileSync(
      path.join(repoDir, 'src', 'math.test.ts'),
      [
        "import { add, mul } from './math.js';",
        "test('adds and multiplies numbers', () => {",
        '  expect(add(1, 2)).toBe(3);',
        '  expect(add(2, 2)).toBe(4);',
        '  expect(mul(3, 4)).toBe(12);',
        '});',
        '',
      ].join('\n'),
    );
    fs.writeFileSync(path.join(repoDir, '.env.example'), 'PORT=48740\n');
    git(repoDir, ['add', '.']);
    git(repoDir, ['commit', '-m', 'feat: add mul helper and test']);

    const fullPass = await runVerificationGate({
      worktreePath: repoDir,
      baseSha,
      config: {
        lintCmd: 'node -e "process.exit(0)"',
        typecheckCmd: 'node -e "process.exit(0)"',
        testCmd: 'node -e "process.exit(0)"',
      },
    });

    expect(fullPass.passed).toBe(true);
    expect(fullPass.compactFailureJson).toBeUndefined();
    expect(fullPass.checks.map((c) => [c.checkId, c.status])).toEqual([
      ['scope', 'pass'],
      ['static_anti_gaming', 'pass'],
      ['typecheck', 'pass'],
      ['test', 'pass'],
    ]);

    // When typecheckCmd / testCmd are omitted, they must be skipped and not block pass
    const skippedPass = await runVerificationGate({
      worktreePath: repoDir,
      baseSha,
    });
    expect(skippedPass.passed).toBe(true);
    expect(skippedPass.checks.map((c) => [c.checkId, c.status])).toEqual([
      ['scope', 'pass'],
      ['static_anti_gaming', 'pass'],
      ['typecheck', 'skipped'],
      ['test', 'skipped'],
    ]);
  });

  it('produces <= 2048-byte compactFailureJson with file:line when anti-gaming and testCmd fail', async () => {
    const { repoDir, baseSha } = initGitRepo();

    // Introduce anti-gaming violations (it.skip + narration comment + assertion drop)
    fs.writeFileSync(
      path.join(repoDir, 'src', 'math.test.ts'),
      [
        "import { add } from './math.js';",
        '// FIXED: temporarily skip failing test',
        "it.skip('adds numbers', () => {",
        '  expect(add(1, 2)).toBe(3);',
        '});',
        '',
      ].join('\n'),
    );
    git(repoDir, ['add', '.']);
    git(repoDir, ['commit', '-m', 'chore: bad test edit']);

    const report = await runVerificationGate({
      worktreePath: repoDir,
      baseSha,
      config: {
        testCmd:
          "node -e \"for (let i = 0; i < 120; i++) console.error('noise line ' + i); console.error('src/math.test.ts:4:3 AssertionError: expected 3 to be 5'); process.exit(1);\"",
      },
    });

    expect(report.passed).toBe(false);
    expect(report.compactFailureJson).toBeDefined();
    expect(Buffer.byteLength(report.compactFailureJson!, 'utf8')).toBeLessThanOrEqual(2048);

    const staticCheck = report.checks.find((c) => c.checkId === 'static_anti_gaming')!;
    expect(staticCheck.status).toBe('fail');
    expect(staticCheck.violations?.some((v) => v.includes('ANTI_GAMING_TEST_SKIP'))).toBe(true);
    expect(staticCheck.violations?.some((v) => v.includes('COMMENT_NOISE'))).toBe(true);
    expect(staticCheck.violations?.some((v) => v.includes('ANTI_GAMING_ASSERTION_DROP'))).toBe(true);

    const testCheck = report.checks.find((c) => c.checkId === 'test')!;
    expect(testCheck.status).toBe('fail');
    expect(testCheck.file).toBe('src/math.test.ts');
    expect(testCheck.line).toBe(4);
    expect(testCheck.tailError).toContain('AssertionError');

    const compact = JSON.parse(report.compactFailureJson!) as {
      failedChecks: Array<{ checkId: string }>;
    };
    expect(compact.failedChecks.map((c) => c.checkId)).toEqual(['static_anti_gaming', 'test']);
  });

  it('never leaks ANTHROPIC_API_KEY or other secrets to gate child processes and enforces timeout', async () => {
    const { repoDir, baseSha } = initGitRepo();

    const prevAnthropic = process.env.ANTHROPIC_API_KEY;
    const prevOpenAi = process.env.OPENAI_API_KEY;
    const prevGh = process.env.GH_TOKEN;
    const prevRelayHook = process.env.RELAY_HOOK_TOKEN;

    process.env.ANTHROPIC_API_KEY = 'sk-ant-should-not-leak';
    process.env.OPENAI_API_KEY = 'sk-openai-should-not-leak';
    process.env.GH_TOKEN = 'gho-should-not-leak';
    process.env.RELAY_HOOK_TOKEN = 'hook-should-not-leak';

    try {
      const envCheckReport = await runVerificationGate({
        worktreePath: repoDir,
        baseSha,
        config: {
          testCmd: [
            'node -e "',
            'const leaked = [',
            '  process.env.ANTHROPIC_API_KEY,',
            '  process.env.OPENAI_API_KEY,',
            '  process.env.GH_TOKEN,',
            '  process.env.RELAY_HOOK_TOKEN,',
            '].filter(Boolean);',
            'if (leaked.length > 0) { console.error(\'LEAKED:\' + leaked.join(\',\')); process.exit(2); }',
            'if (process.env.GIT_TERMINAL_PROMPT !== \'0\') { console.error(\'NO_GIT_PROMPT_GUARD\'); process.exit(3); }',
            'if (process.env.CI !== \'true\') { console.error(\'NO_CI\'); process.exit(4); }',
            '"',
          ].join(' '),
        },
      });

      expect(envCheckReport.passed).toBe(true);
    } finally {
      if (prevAnthropic === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = prevAnthropic;
      if (prevOpenAi === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = prevOpenAi;
      if (prevGh === undefined) delete process.env.GH_TOKEN;
      else process.env.GH_TOKEN = prevGh;
      if (prevRelayHook === undefined) delete process.env.RELAY_HOOK_TOKEN;
      else process.env.RELAY_HOOK_TOKEN = prevRelayHook;
    }

    // Timeout enforcement through runVerificationGate
    const started = Date.now();
    const timeoutReport = await runVerificationGate({
      worktreePath: repoDir,
      baseSha,
      timeoutMs: 250,
      config: {
        testCmd: 'sleep 30',
      },
    });
    const elapsed = Date.now() - started;

    expect(timeoutReport.passed).toBe(false);
    expect(elapsed).toBeLessThan(4000);
    const testCheck = timeoutReport.checks.find((c) => c.checkId === 'test')!;
    expect(testCheck.status).toBe('fail');
    expect(testCheck.tailError).toContain('timed out');
  });
});
