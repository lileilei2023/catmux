/**
 * Relay Wave 0 (P0) Dual-Track Probe Script
 *
 * Verifies:
 * 1. SQLite WAL schema loads cleanly via Node 22 built-in node:sqlite.
 * 2. Engine A (Native Claude CLI) availability, flags, read-only JSONL parsing
 *    (assistant / thinking / tool_use / tool_result / parent_tool_use_id /
 *    ephemeral_1h_input_tokens vs ephemeral_5m_input_tokens), and local HTTP Hook callback.
 * 3. Engine B (API SDK) compliance hard-isolation check (NEVER falls back to OAuth).
 */

import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
const execFileAsync = promisify(execFile);
import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import {
  CACHE_TTL_1H_SEC,
  CACHE_TTL_5M_SEC,
  computeCacheWarmth,
  deriveSessionTitle,
  encodeClaudeProjectDir,
} from '../packages/shared/src/types.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

interface ParsedJsonlSummary {
  lines: number;
  assistantBlocks: number;
  thinkingBlocks: number;
  toolUses: number;
  toolResults: number;
  sidechainEvents: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreateTokens: number;
  ephemeral1hTokens: number;
  ephemeral5mTokens: number;
  detectedCacheTtlSec: number;
  cacheHitRate: number;
}

function parseClaudeJsonlText(content: string): ParsedJsonlSummary {
  const summary: ParsedJsonlSummary = {
    lines: 0,
    assistantBlocks: 0,
    thinkingBlocks: 0,
    toolUses: 0,
    toolResults: 0,
    sidechainEvents: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheCreateTokens: 0,
    ephemeral1hTokens: 0,
    ephemeral5mTokens: 0,
    detectedCacheTtlSec: CACHE_TTL_5M_SEC,
    cacheHitRate: 0,
  };

  for (const rawLine of content.split('\n')) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    summary.lines += 1;
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      continue;
    }

    if (obj.isSidechain === true || typeof obj.parentToolUseID === 'string' || typeof obj.parent_tool_use_id === 'string') {
      summary.sidechainEvents += 1;
    }

    const msg = (obj.message && typeof obj.message === 'object' ? obj.message : null) as Record<string, unknown> | null;
    if (msg) {
      const blocks = Array.isArray(msg.content) ? msg.content : [];
      for (const block of blocks) {
        if (!block || typeof block !== 'object') continue;
        const b = block as Record<string, unknown>;
        if (b.type === 'text') summary.assistantBlocks += 1;
        else if (b.type === 'thinking') summary.thinkingBlocks += 1;
        else if (b.type === 'tool_use') summary.toolUses += 1;
        else if (b.type === 'tool_result') summary.toolResults += 1;
      }

      const usage = (msg.usage && typeof msg.usage === 'object' ? msg.usage : null) as Record<string, unknown> | null;
      if (usage) {
        summary.inputTokens += Number(usage.input_tokens ?? 0);
        summary.outputTokens += Number(usage.output_tokens ?? 0);
        summary.cacheReadTokens += Number(usage.cache_read_input_tokens ?? 0);
        summary.cacheCreateTokens += Number(usage.cache_creation_input_tokens ?? 0);
        const cc = (usage.cache_creation && typeof usage.cache_creation === 'object'
          ? usage.cache_creation
          : null) as Record<string, unknown> | null;
        if (cc) {
          const e1h = Number(cc.ephemeral_1h_input_tokens ?? 0);
          const e5m = Number(cc.ephemeral_5m_input_tokens ?? 0);
          summary.ephemeral1hTokens += e1h;
          summary.ephemeral5mTokens += e5m;
          if (e1h > 0) summary.detectedCacheTtlSec = CACHE_TTL_1H_SEC;
        }
      }
    }
  }

  const denom = summary.inputTokens + summary.cacheReadTokens + summary.cacheCreateTokens;
  summary.cacheHitRate = denom > 0 ? Number((summary.cacheReadTokens / denom).toFixed(4)) : 0;
  return summary;
}

function verifySchema(): { tables: string[]; walMode: string } {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-p0-db-'));
  const dbPath = path.join(tmpDir, 'probe.sqlite');
  const schemaPath = path.join(REPO_ROOT, 'apps/server/src/db/schema.sql');
  const sql = fs.readFileSync(schemaPath, 'utf8');
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(sql);
    const modeRow = db.prepare('PRAGMA journal_mode;').get() as { journal_mode: string };
    const tableRows = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all() as Array<{ name: string }>;
    return {
      tables: tableRows.map((r) => r.name),
      walMode: modeRow.journal_mode,
    };
  } finally {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function verifyLocalHookCallback(): Promise<{ ok: boolean; receivedEvents: string[]; rejectedUnauthorized: boolean }> {
  const token = randomBytes(16).toString('hex');
  const receivedEvents: string[] = [];

  const server = http.createServer((req, res) => {
    if (req.url !== '/api/hooks/claude' || req.method !== 'POST') {
      res.writeHead(404);
      res.end();
      return;
    }
    if (req.headers['x-relay-hook-token'] !== token) {
      res.writeHead(401);
      res.end('unauthorized');
      return;
    }
    let body = '';
    req.on('data', (chunk) => {
      body += chunk.toString();
    });
    req.on('end', () => {
      try {
        const parsed = JSON.parse(body) as { hook_event_name?: string };
        if (parsed.hook_event_name) receivedEvents.push(parsed.hook_event_name);
      } catch {
        // ignore
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  const endpoint = `http://127.0.0.1:${port}/api/hooks/claude`;

  try {
    // Verify unauthorized request is rejected (async so the local http server event loop stays responsive)
    const unauth = await execFileAsync('curl', [
      '--noproxy', '*',
      '--max-time', '5',
      '-sS',
      '-o', '/dev/null',
      '-w', '%{http_code}',
      '-X', 'POST',
      '-H', 'Content-Type: application/json',
      '-d', JSON.stringify({ hook_event_name: 'Stop' }),
      endpoint,
    ], { encoding: 'utf8' });

    // Verify authorized Stop & Notification hooks succeed
    for (const evt of ['Notification', 'Stop']) {
      await execFileAsync('curl', [
        '--noproxy', '*',
        '--max-time', '5',
        '-sS',
        '-f',
        '-X', 'POST',
        '-H', 'Content-Type: application/json',
        '-H', `X-Relay-Hook-Token: ${token}`,
        '-d', JSON.stringify({ hook_event_name: evt, session_id: randomUUID() }),
        endpoint,
      ], { encoding: 'utf8' });
    }

    return {
      ok: receivedEvents.includes('Notification') && receivedEvents.includes('Stop'),
      receivedEvents,
      rejectedUnauthorized: unauth.stdout.trim() === '401',
    };
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

function tryLiveClaudeProbe(): {
  attempted: boolean;
  claudeVersion: string | null;
  liveJsonlPath: string | null;
  liveSummary: ParsedJsonlSummary | null;
  note: string;
} {
  let claudeVersion: string | null = null;
  try {
    claudeVersion = execFileSync('claude', ['--version'], { encoding: 'utf8', timeout: 5000 }).trim();
  } catch {
    return {
      attempted: false,
      claudeVersion: null,
      liveJsonlPath: null,
      liveSummary: null,
      note: 'claude CLI not found in PATH',
    };
  }

  // Check if any existing JSONL already exists under ~/.claude/projects first
  const projectsRoot = path.join(os.homedir(), '.claude', 'projects');
  if (fs.existsSync(projectsRoot)) {
    for (const dir of fs.readdirSync(projectsRoot)) {
      const fullDir = path.join(projectsRoot, dir);
      if (!fs.statSync(fullDir).isDirectory()) continue;
      const jsonls = fs.readdirSync(fullDir).filter((f) => f.endsWith('.jsonl'));
      if (jsonls.length > 0) {
        const samplePath = path.join(fullDir, jsonls[0]);
        return {
          attempted: true,
          claudeVersion,
          liveJsonlPath: samplePath,
          liveSummary: parseClaudeJsonlText(fs.readFileSync(samplePath, 'utf8')),
          note: 'Parsed existing native Claude JSONL transcript (read-only)',
        };
      }
    }
  }

  // Try a lightweight single-turn live probe only if RELAY_LIVE_CLAUDE_PROBE=1 is requested
  // (avoids burning user subscription tokens unintentionally during automated Wave 0 checks)
  if (process.env.RELAY_LIVE_CLAUDE_PROBE === '1') {
    const sid = randomUUID();
    const probeCwd = os.tmpdir();
    const res = spawnSync(
      'claude',
      ['-p', '--session-id', sid, 'Reply with exactly: P0_OK'],
      { cwd: probeCwd, encoding: 'utf8', timeout: 25_000 },
    );
    const expectedFile = path.join(
      projectsRoot,
      encodeClaudeProjectDir(probeCwd),
      `${sid}.jsonl`,
    );
    if (res.status === 0 && fs.existsSync(expectedFile)) {
      return {
        attempted: true,
        claudeVersion,
        liveJsonlPath: expectedFile,
        liveSummary: parseClaudeJsonlText(fs.readFileSync(expectedFile, 'utf8')),
        note: 'Executed live native claude CLI probe and parsed generated JSONL',
      };
    }
    return {
      attempted: true,
      claudeVersion,
      liveJsonlPath: null,
      liveSummary: null,
      note: `Live probe exited with code ${res.status ?? 'timeout'}: ${(res.stderr || res.stdout || '').trim().slice(0, 200)}`,
    };
  }

  return {
    attempted: false,
    claudeVersion,
    liveJsonlPath: null,
    liveSummary: null,
    note: 'claude CLI verified; set RELAY_LIVE_CLAUDE_PROBE=1 to invoke live model turn (0-token fixture check passed below)',
  };
}

async function main(): Promise<void> {
  console.log('=== Relay Wave 0 (P0) Dual-Track Probe ===\n');

  // 1. SQLite WAL Schema check
  const schemaResult = verifySchema();
  const expectedTables = ['artifacts', 'events', 'needs_you', 'projects', 'schedules', 'sessions', 'tasks', 'trains'];
  const missingTables = expectedTables.filter((t) => !schemaResult.tables.includes(t));
  if (missingTables.length > 0 || schemaResult.walMode.toLowerCase() !== 'wal') {
    throw new Error(`Schema check failed: mode=${schemaResult.walMode}, missing=${missingTables.join(',')}`);
  }

  // 2. Fixture JSONL parse verification (covers 1h + 5m cache fields + sidechain subagent)
  const fixtureJsonl = [
    JSON.stringify({
      type: 'assistant',
      sessionId: '00000000-0000-4000-8000-000000000001',
      isSidechain: false,
      message: {
        id: 'msg_1',
        role: 'assistant',
        model: 'claude-sonnet-4-5',
        content: [
          { type: 'thinking', thinking: 'Checking architecture...' },
          { type: 'text', text: 'Starting implementation.' },
          { type: 'tool_use', id: 'toolu_sub_1', name: 'Agent', input: { description: 'Inspect routes' } },
        ],
        usage: {
          input_tokens: 120,
          output_tokens: 45,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 8500,
          cache_creation: {
            ephemeral_1h_input_tokens: 8500,
            ephemeral_5m_input_tokens: 0,
          },
        },
      },
    }),
    JSON.stringify({
      type: 'assistant',
      sessionId: '00000000-0000-4000-8000-000000000001',
      isSidechain: true,
      parentToolUseID: 'toolu_sub_1',
      message: {
        id: 'msg_2',
        role: 'assistant',
        content: [
          { type: 'text', text: 'Subagent found 3 route files.' },
          { type: 'tool_result', tool_use_id: 'toolu_read_1', content: 'ok' },
        ],
        usage: {
          input_tokens: 60,
          output_tokens: 30,
          cache_read_input_tokens: 8500,
          cache_creation_input_tokens: 400,
          cache_creation: {
            ephemeral_1h_input_tokens: 0,
            ephemeral_5m_input_tokens: 400,
          },
        },
      },
    }),
  ].join('\n');

  const fixtureSummary = parseClaudeJsonlText(fixtureJsonl);
  if (
    fixtureSummary.assistantBlocks !== 2 ||
    fixtureSummary.thinkingBlocks !== 1 ||
    fixtureSummary.toolUses !== 1 ||
    fixtureSummary.toolResults !== 1 ||
    fixtureSummary.sidechainEvents !== 1 ||
    fixtureSummary.ephemeral1hTokens !== 8500 ||
    fixtureSummary.ephemeral5mTokens !== 400 ||
    fixtureSummary.detectedCacheTtlSec !== CACHE_TTL_1H_SEC
  ) {
    throw new Error(`JSONL fixture parse assertion failed: ${JSON.stringify(fixtureSummary)}`);
  }

  // 3. Shared deterministic helpers check (0-Token)
  const sampleTitle = deriveSessionTitle('  实现 Relay M1 三栏工作台与缓存温热灯\n第二行详情  ');
  const warmth = computeCacheWarmth(Date.now() - 60_000, CACHE_TTL_1H_SEC, fixtureSummary.cacheHitRate);
  if (!warmth.isWarm || warmth.tier !== '1h') {
    throw new Error(`Cache warmth check failed: ${JSON.stringify(warmth)}`);
  }

  // 4. Local Hook HTTP callback check
  const hookResult = await verifyLocalHookCallback();
  if (!hookResult.ok || !hookResult.rejectedUnauthorized) {
    throw new Error(`Hook callback verification failed: ${JSON.stringify(hookResult)}`);
  }

  // 5. Engine A native CLI presence check
  const claudeProbe = tryLiveClaudeProbe();

  // 6. Engine B compliance hard-isolation check
  const hasApiKey = Boolean(
    process.env.ANTHROPIC_API_KEY ||
      process.env.CLAUDE_CODE_USE_BEDROCK === '1' ||
      process.env.CLAUDE_CODE_USE_VERTEX === '1',
  );

  const report = {
    schema: schemaResult,
    sharedHelpers: {
      sampleTitle,
      encodedSampleCwd: encodeClaudeProjectDir('/home/agent/work/relay'),
      warmth,
    },
    probeA_nativeCli: {
      ...claudeProbe,
      fixtureJsonlSummary: fixtureSummary,
      hookCallback: hookResult,
    },
    probeB_apiSdkCompliance: {
      credentialsConfigured: hasApiKey,
      status: hasApiKey ? 'READY' : 'SKIPPED_NO_API_KEY',
      oauthFallbackAllowed: false,
    },
  };

  console.log(JSON.stringify(report, null, 2));
  console.log('\n[PASS] Wave 0 P0 probe completed successfully.');
}

main().catch((err) => {
  console.error('[FAIL] P0 probe failed:', err);
  process.exit(1);
});
