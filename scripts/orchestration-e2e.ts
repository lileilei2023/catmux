/**
 * 用真实的 Claude 和 Codex，从一句话走到合并。会消耗两边的额度。
 *
 *   npm run relay:build && npx tsx scripts/orchestration-e2e.ts [--model sonnet] [--port 48997]
 *
 * 开一个单独的 Saidone：临时项目（没有远端）、临时数据库和状态目录、单独端口和单独的 tmux 服务，
 * 不碰正在使用的服务和数据。结束时停掉它，删掉临时目录、这次的对话记录、批次材料、Codex 任务和新写的子代理类型。
 * 留下的两样：~/.claude.json 里临时目录的信任记录、~/.claude/history.jsonl 里的输入历史。
 * 走到合并并核对过结果时退出码是 0。
 */

import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const { values: args } = parseArgs({ options: { model: { type: 'string', default: 'sonnet' }, port: { type: 'string', default: '48997' }, minutes: { type: 'string', default: '25' }, keep: { type: 'boolean', default: false } } });
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'saidone-e2e-')));
const project = path.join(root, 'project');
const socket = `saidone-e2e-${process.pid}`;
const base = `http://127.0.0.1:${args.port}`;
const home = os.homedir();
const claudeDir = path.join(home, '.claude');
const agentsDir = path.join(claudeDir, 'agents');
const started = Date.now();
/** Set by Ctrl-C or kill: the run ends and still cleans up. */
let stopped = false;
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => { stopped = true; });

type Json = Record<string, any>;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const clock = (t: number) => new Date(t).toISOString().slice(11, 23);
const log = (s: string) => console.log(`[${clock(Date.now()).slice(0, 8)}] ${s}`);
const list = (dir: string) => { try { return fs.readdirSync(dir); } catch { return []; } };
const git = (...a: string[]) => execFileSync('git', ['-C', project, '-c', 'user.name=e2e', '-c', 'user.email=e2e@localhost', ...a], { encoding: 'utf8' }).trim();

async function api(method: string, url: string, body?: unknown): Promise<any> {
  const res = await fetch(base + url, { method, ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) });
  const data = await res.json() as Json;
  if (!res.ok) throw new Error(`${method} ${url} ${res.status}: ${data.error ?? JSON.stringify(data)}`);
  return data;
}

/** Nothing of the Saidone or the Claude chat this may be run from reaches the one under test. */
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(CLAUDE|RELAY|SAIDONE|AI_AGENT)/.test(k)));
Object.assign(env, { RELAY_PORT: args.port, RELAY_DB_PATH: path.join(root, 'data/relay.sqlite'), RELAY_STATE_DIR: path.join(root, 'state'), RELAY_TMUX_SOCKET: socket, SAIDONE_RESIDENT: '1', RELAY_DEFAULT_PROJECT_CWD: path.join(root, 'default') });

const before = { agents: new Set(list(agentsDir)), batches: new Set(list(path.join(home, '.relay/batches'))), jobs: new Set(list(path.join(home, '.relay/jobs'))) };

function makeProject(): void {
  fs.mkdirSync(path.join(root, 'default'), { recursive: true });
  fs.mkdirSync(project, { recursive: true });
  fs.writeFileSync(path.join(project, 'greet.js'), "const greet = (name) => `你好，${name}`;\nmodule.exports = { greet };\n");
  fs.writeFileSync(path.join(project, 'test.js'), "const assert = require('node:assert');\nconst { greet } = require('./greet');\nassert.strictEqual(greet('a'), '你好，a');\n");
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'e2e');
  git('config', 'user.email', 'e2e@localhost');
  git('add', '-A');
  git('commit', '-qm', 'start');
}

const pipeline = (projectId: string) => ({
  project_id: projectId, name: '并行调研', description: '',
  plan: [
    { kind: 'group', on: true, steps: [
      { kind: 'ask', on: true, name: 'Claude 调研', agent: 'claude', model: args.model, effort: 'low', prompt: '看现有代码怎么写，给出改法。两三句话即可。' },
      { kind: 'ask', on: true, name: 'Codex 调研', agent: 'codex', codexEffort: 'low', prompt: '看现有代码和测试，列出要注意的地方。两三句话即可。' },
    ], gather: { name: '改造方案', agent: 'claude', model: args.model, effort: 'low', prompt: '几句话即可' } },
    { kind: 'wait', on: true },
    { kind: 'split', on: true, prompt: '只拆一条需求' },
  ],
  lane: ['prepare', 'develop', 'check', 'open_pr', 'merge'].map((kind) => ({ kind, on: true })),
  train: ['check', 'confirm', 'merge'].map((kind) => ({ kind, on: true })),
});

/** Start and end of each side, from what Claude Code and Codex wrote themselves. */
function times(chatId: string, jobs: string[]): Array<{ who: string; start: number; end: number }> {
  const out: Array<{ who: string; start: number; end: number }> = [];
  for (const dir of list(path.join(claudeDir, 'projects'))) {
    const sub = path.join(claudeDir, 'projects', dir, chatId, 'subagents');
    for (const file of list(sub).filter((x) => x.endsWith('.jsonl'))) {
      const stamps = fs.readFileSync(path.join(sub, file), 'utf8').split('\n').flatMap((l) => { try { const t = Date.parse(JSON.parse(l).timestamp); return t ? [t] : []; } catch { return []; } });
      const meta = JSON.parse(fs.readFileSync(path.join(sub, file.replace(/\.jsonl$/, '.meta.json')), 'utf8')) as Json;
      if (stamps.length) out.push({ who: `Claude 子代理「${meta.description}」(${meta.agentType})`, start: Math.min(...stamps), end: Math.max(...stamps) });
    }
  }
  for (const id of jobs) {
    const dir = path.join(home, '.relay/jobs', id);
    try { out.push({ who: `Codex 任务 ${id}`, start: fs.statSync(path.join(dir, 'run.sh')).mtimeMs, end: fs.statSync(path.join(dir, 'exit')).mtimeMs }); } catch { /* not ended */ }
  }
  return out.sort((a, b) => a.start - b.start);
}

async function main(): Promise<boolean> {
  makeProject();
  const server = spawn(process.execPath, ['--no-warnings=ExperimentalWarning', path.join(repo, 'apps/server/dist/index.js')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  const out = fs.createWriteStream(path.join(root, 'server.log'));
  server.stdout.pipe(out); server.stderr.pipe(out);
  let chatClaude = '';
  try {
    for (let i = 0; ; i += 1) {
      try { await api('GET', '/api/health'); break; } catch (err) { if (i > 40 || server.exitCode !== null) throw err; await sleep(500); }
    }
    const made = await api('POST', '/api/projects', { name: 'e2e', cwd: project, workflow_template: 'train', default_base_branch: 'main', pr_target_branch: 'main',
      config: { testCmd: 'node test.js', laneModel: args.model, laneEffort: 'low', commandsReviewed: true, maxLanes: 1 } });
    const saved = await api('POST', '/api/pipelines', pipeline(made.id));
    await api('PATCH', `/api/projects/${made.id}`, { pipeline_id: saved.id });
    const sentence = '给 greet.js 加一个 shout(name) 函数，返回 greet(name) 后面加一个全角感叹号，并在 test.js 里测它';
    const { session } = await api('POST', '/api/sessions', { project_id: made.id, agent_cli: 'claude', runner_mode: 'native', model: args.model, effort: 'low', permission_mode: 'full_access', flow: 'auto', prompt: sentence });
    log(`一句话已发出：${sentence}`);

    const end = Date.now() + Number(args.minutes) * 60_000;
    const seen = new Set<string>();
    const say = (line: string) => { if (!seen.has(line)) { seen.add(line); log(line); } };
    const merged = () => { try { return git('show', 'main:greet.js').includes('shout') && git('show', 'main:test.js').includes('shout'); } catch { return false; } };
    let ok = false;
    while (Date.now() < end && !ok && !stopped) {
      await sleep(3000);
      const chat = (await api('GET', '/api/sessions?projectId=' + made.id)).items?.find((x: Json) => x.id === session.id);
      chatClaude = chat?.claude_session_id ?? chatClaude;
      const { batches } = await api('GET', `/api/batches?projectId=${made.id}`);
      for (const b of batches) for (const s of b.steps) say(`批次 ${s.label}：${s.state}${s.waiting ? `（${s.waiting}）` : ''}${s.attempts.at(-1)?.error ? ` ${s.attempts.at(-1).error}` : ''}`);
      for (const card of (await api('GET', '/api/needs-you?status=pending')).items as Json[]) {
        say(`卡片 ${card.payload.reason ?? card.kind}：${card.title}`);
        if (card.payload.reason === 'batch_approve') await api('POST', `/api/needs-you/${card.id}/resolve`, { resolution: { decision: 'accept' } });
        else if (card.payload.reason === 'confirm_departure' && !card.payload.stopped) await api('POST', `/api/trains/${card.payload.trainId}/depart`, {});
        // A new folder is asked about once; the person would answer this on the card.
        else if (card.title === 'Trust this folder?') await api('POST', `/api/needs-you/${card.id}/resolve`, { resolution: { decision: 'answer', answer: '2' } });
        else say(`  内容：${JSON.stringify(card.payload).slice(0, 600)}`);
      }
      for (const t of (await api('GET', `/api/tasks?projectId=${made.id}`)).items as Json[]) say(`lane ${t.lane_key ?? ''}：${t.status}`);
      for (const t of (await api('GET', `/api/trains?projectId=${made.id}`)).items as Json[]) { say(`班车：${t.status}`); ok = t.status === 'released' || t.status === 'merged' || (t.status === 'done' && merged()); }
      ok ||= merged() && (await api('GET', `/api/tasks?projectId=${made.id}`)).items.every((t: Json) => ['done', 'merged', 'completed'].includes(t.status));
    }

    if (merged()) { execFileSync(process.execPath, ['test.js'], { cwd: project }); log('main 上有 shout 和它的测试，node test.js 通过'); }
    log(`main 的提交：\n${git('log', '--oneline', 'main')}`);
    const { batches } = await api('GET', `/api/batches?projectId=${made.id}`);
    const jobs = list(path.join(home, '.relay/jobs')).filter((x) => x.startsWith('plan-') && !before.jobs.has(x)
      && fs.readFileSync(path.join(home, '.relay/jobs', x, 'run.sh'), 'utf8').includes(project));
    const spans = times(chatClaude, jobs);
    for (const x of spans) log(`${x.who}：${clock(x.start)} 到 ${clock(x.end)}（UTC）`);
    const codex = spans.find((x) => x.who.startsWith('Codex'));
    const claude = spans.find((x) => x.who.includes('Claude 调研'));
    if (codex && claude) log(`两边重叠 ${((Math.min(codex.end, claude.end) - Math.max(codex.start, claude.start)) / 1000).toFixed(1)} 秒`);
    log(`批次状态 ${batches.map((b: Json) => b.status).join(',')}；用时 ${Math.round((Date.now() - started) / 1000)} 秒`);
    return ok && merged();
  } finally {
    server.kill('SIGTERM');
    await sleep(2000);
    server.kill('SIGKILL');
    try { execFileSync('tmux', ['-L', socket, 'kill-server'], { stdio: 'ignore' }); } catch { /* none */ }
    fs.rmSync(path.join('/private/tmp', `tmux-${process.getuid!()}`, socket), { force: true });
    if (!args.keep) clean();
    else log(`保留了 ${root}`);
  }
}

function clean(): void {
  const drop = (p: string) => fs.rmSync(p, { recursive: true, force: true });
  const encoded = root.replace(/[^A-Za-z0-9]/g, '-');
  for (const dir of list(path.join(claudeDir, 'projects'))) if (dir.startsWith(encoded)) drop(path.join(claudeDir, 'projects', dir));
  // Only what names the temporary project: the Saidone in use writes into the same folders.
  const ours = (dir: string): boolean => list(dir).some((x) => { try { return fs.readFileSync(path.join(dir, x), 'utf8').includes(root); } catch { return false; } });
  // After a clean close there is no -wal file.
  const db = ['data/relay.sqlite', 'data/relay.sqlite-wal'].map((x) => { try { return fs.readFileSync(path.join(root, x), 'latin1'); } catch { return ''; } }).join('');
  for (const id of list(path.join(home, '.relay/batches'))) if (!before.batches.has(id) && db.includes(id)) drop(path.join(home, '.relay/batches', id));
  for (const id of list(path.join(home, '.relay/jobs'))) if (!before.jobs.has(id) && ours(path.join(home, '.relay/jobs', id))) drop(path.join(home, '.relay/jobs', id));
  for (const name of list(agentsDir)) if (!before.agents.has(name) && /^saidone-.*\.md$/.test(name)) drop(path.join(agentsDir, name));
  const sessions = path.join(home, '.codex/sessions');
  for (const file of (() => { try { return fs.readdirSync(sessions, { recursive: true, encoding: 'utf8' }); } catch { return []; } })()) {
    const full = path.join(sessions, file);
    try { const s = fs.statSync(full); if (s.isFile() && s.mtimeMs >= started && fs.readFileSync(full, 'utf8').slice(0, 20_000).includes(root)) drop(full); } catch { /* gone */ }
  }
  drop(root);
}

void main().then((ok) => process.exit(ok ? 0 : 1), (err) => { console.error(err); process.exit(1); });
