/**
 * 用真实 Claude 试流水线编排依赖的几件事（计划第 0 步）。不进产品。
 *
 *   npx tsx scripts/orchestration-probe.ts [--model sonnet] [--out 目录]
 *   npx tsx scripts/orchestration-probe.ts --agent-types      # 只测：对话开着以后才写的子代理类型文件，什么时候能用
 *   npx tsx scripts/orchestration-probe.ts --hop='<ssh 参数>' [--hop='<下一跳的 ssh 参数>']
 *
 * 每个 --hop=… 是一跳 ssh（参数以 - 开头时必须用等号），参数在上一跳的机器上执行；被测的 Claude 在最后一跳上。
 * 开的是交互式 Claude（不用 claude -p），会消耗订阅额度。
 * 只用固定的临时目录和自己的 tmux 服务（-L saidone-probe），结束时删掉本次对话的记录。
 * 留下的两样：~/.claude.json 里这个临时目录的一条信任记录、~/.claude/history.jsonl 里的输入历史。
 * 有项目没通过或没测成时退出码是 1。
 */

import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';

const { values: args } = parseArgs({
  options: {
    hop: { type: 'string', multiple: true, default: [] },
    model: { type: 'string', default: 'sonnet' },
    out: { type: 'string' },
    'agent-types': { type: 'boolean', default: false },
  },
});

const DIR = '/private/tmp/saidone-orch-probe';
const SOCKET = 'saidone-probe';
const ROWS = 300;
const sid = randomUUID();
const nonce = randomBytes(4).toString('hex');

type Json = Record<string, any>;
const q = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const log = (s: string) => console.error(`[${new Date().toISOString().slice(11, 19)}] ${s}`);

/** Runs a script on the machine under test, with the PATH of its login shell. */
function sh(script: string, stdin = ''): Promise<{ code: number; out: string; err: string }> {
  let cmd = `exec "\${SHELL:-/bin/sh}" -lc ${q(`exec /bin/sh -c ${q(script)}`)}`;
  for (const hop of [...args.hop].reverse()) cmd = `ssh -T -o BatchMode=yes ${hop} ${q(cmd)}`;
  return new Promise((resolve) => {
    const child = execFile('/bin/sh', ['-c', cmd], { maxBuffer: 64 << 20, timeout: 60_000 }, (e, out, err) =>
      resolve({ code: e ? Number(e.code) || 1 : 0, out, err }));
    child.stdin?.on('error', () => {});
    child.stdin?.end(stdin);
  });
}
async function must(script: string, stdin = ''): Promise<string> {
  const r = await sh(script, stdin);
  if (r.code !== 0) throw new Error(`命令失败（${r.code}）：${script.slice(0, 120)}\n${r.err || r.out}`);
  return r.out;
}

// ---- The chat ----

const tmux = `tmux -u -L ${SOCKET} -f /dev/null`;
const screen = async () => (await sh(`${tmux} capture-pane -p -t '=p:'`)).out;
const key = (k: string) => must(`${tmux} send-keys -t '=p:' ${k}`);
/** The same test Saidone makes before it types (runners/tmux.ts). */
const ready = (s: string) => /───[^\n]*\n❯\u00a0/.test(s);

/** Pastes as Saidone does (bracketed paste); Enter only when asked. */
async function paste(text: string, enter: boolean): Promise<void> {
  await must(`cat > ${DIR}/msg && ${tmux} load-buffer -b p ${DIR}/msg \\; paste-buffer -p -r -d -b p -t '=p:'`, text);
  if (!enter) return;
  await sleep(500);
  await key('Enter');
}

const parse = (text: string): Json[] => text.split('\n').flatMap((l) => {
  try { return l.trim() ? [JSON.parse(l) as Json] : []; } catch { return []; }
});
const ENCODED = DIR.replace(/[^A-Za-z0-9]/g, '-');
const PROJECT = `"$HOME/.claude/projects/${ENCODED}"`;
const transcript = async () => parse((await sh(`cat ${PROJECT}/${sid}.jsonl`)).out);

const blocks = (e: Json): Json[] => (Array.isArray(e.message?.content) ? e.message.content : []);
const textOf = (e: Json): string => typeof e.message?.content === 'string'
  ? e.message.content : blocks(e).map((b) => (b.type === 'text' ? b.text : '')).join('');
const at = (e?: Json): string => e?.timestamp ?? '';
/** A message the chat has taken in as its own turn. */
const userEntry = (t: Json[], marker: string) => t.find((e) => e.type === 'user' && !e.isSidechain && textOf(e).includes(marker));
/** Any trace of it at all, also queued while the chat was busy. */
const traces = (t: Json[], marker: string) => t.filter((e) => JSON.stringify(e).includes(marker));

interface Agent {
  id: string; type: string; toolUseId: string; entries: Json[];
  start: string; end: string; finished: boolean; final: string; tools: string[];
}
async function agents(): Promise<Agent[]> {
  const raw = (await sh(`cd ${PROJECT}/${sid}/subagents 2>/dev/null || exit 0
for m in agent-*.meta.json; do [ -f "$m" ] || continue; a=\${m%.meta.json}; echo "@@META \${a#agent-}"; cat "$m"; echo; echo "@@LOG"; cat "$a.jsonl"; done`)).out;
  return raw.split('@@META ').slice(1).map((chunk) => {
    const head = chunk.slice(0, chunk.indexOf('\n'));
    const [meta, body = ''] = chunk.slice(head.length + 1).split('@@LOG\n');
    const m = JSON.parse(meta!.trim()) as Json;
    const entries = parse(body);
    const last = [...entries].reverse().find((e) => e.type === 'assistant');
    const calls = entries.flatMap(blocks).filter((b) => b.type === 'tool_use');
    // Newer versions may hand the answer back through a tool instead of a final text.
    const handback = [...calls].reverse().find((b) => b.name === 'SubagentHandback');
    const texts = entries.filter((e) => e.type === 'assistant' && textOf(e).trim());
    return {
      id: head.trim(), type: String(m.agentType ?? ''), toolUseId: String(m.toolUseId ?? ''), entries,
      start: at(entries[0]), end: at(entries.at(-1)),
      finished: Boolean(handback) || last?.message?.stop_reason === 'end_turn',
      final: handback ? Object.values(handback.input ?? {}).join('\n') : textOf(texts.at(-1) ?? {}),
      tools: calls.map((b) => String(b.name)),
    };
  });
}

/** What the main chat was told about a finished background subagent. */
const notice = (t: Json[], a: Agent): string => {
  for (const e of t) {
    const text = e.type === 'queue-operation' ? String(e.content ?? '')
      : e.type === 'attachment' ? String(e.attachment?.prompt ?? '')
      : e.type === 'user' ? textOf(e) : '';
    if (text.includes('<task-notification>') && (text.includes(a.toolUseId) || text.includes(a.id))) return text;
  }
  return '';
};

async function until<T>(what: string, ms: number, fn: () => Promise<T | null | undefined | false>): Promise<T> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await fn();
    if (v) return v;
    await sleep(2000);
  }
  throw new Error(`等不到：${what}\n--- 屏幕 ---\n${await screen()}`);
}
/** The chat's own turn is over and its input line is back. */
const idle = (after: string) => until('主对话这一轮结束', 240_000, async () => {
  const last = [...(await transcript())].reverse().find((e) => e.type === 'assistant' && !e.isSidechain);
  const s = await screen();
  return at(last) > after && last?.message?.stop_reason === 'end_turn' && ready(s) && !s.includes('esc to interrupt');
});

// ---- Setup and cleanup ----

const READER = 'probe-reader';
const AGENTS = {
  [READER]: { description: 'Read-only probe agent', prompt: 'You are a probe agent. Follow the instructions exactly and report honestly.', tools: ['Read', 'Grep', 'Glob'] },
  'probe-writer': { description: 'Probe agent that may write', prompt: 'You are a probe agent. Follow the instructions exactly and report honestly.', tools: ['Read', 'Write', 'Edit', 'Bash'] },
};

let created = false;
async function setup(): Promise<void> {
  const r = await sh(`mkdir ${DIR}`);
  if (r.code !== 0) throw new Error(`${DIR} 建不了：${r.err.trim()}。可能有另一个探针在跑；确认没有后删掉它再试。`);
  created = true;
  await must(`cd ${DIR} && mkdir ro rw out && for d in ro rw; do echo original-${nonce} > $d/existing.txt; done`);
  await must(`cat > ${DIR}/agents.json`, JSON.stringify(AGENTS));
  // A clean environment: nothing of a Claude or Saidone chat this may be run from.
  const claude = `cd ${DIR} && for v in $(env | sed -n 's/^\\(\\(CLAUDE\\|RELAY\\|ORCA\\)[A-Za-z0-9_]*\\)=.*/\\1/p'); do unset "$v"; done 2>/dev/null
unset CLAUDECODE CLAUDE_CODE_SESSION_ID CLAUDE_CODE_ENTRYPOINT CLAUDE_CODE_CHILD_SESSION
exec claude --session-id ${sid} --model ${q(args.model)} --effort low --dangerously-skip-permissions${args['agent-types'] ? '' : ' --agents "$(cat agents.json)"'}`;
  await must(`cat > ${DIR}/run.sh`, claude);
  await must(`cd ${DIR} && ${tmux} new-session -d -s p -x 200 -y 50 /bin/sh ${DIR}/run.sh`);
  await until('Claude 启动', 60_000, async () => {
    const s = await screen();
    if (ready(s)) return true;
    // The highlighted answer is "No, exit": move to "Yes" before confirming.
    if (/trust this folder/i.test(s)) await key(/❯ Yes/.test(s) ? 'Enter' : 'Down');
    return false;
  });
}

async function cleanup(): Promise<string> {
  if (!created) return '没有建任何东西';
  await sh(`${tmux} kill-server`);
  await sh(`rm -f ${TYPES}/saidone-probe-${nonce}-*.md`);
  await sleep(1500);
  await sh(`p=${PROJECT}; rm -rf "$p/${sid}" "$p/${sid}.jsonl"; rmdir "$p/memory" "$p" 2>/dev/null
for d in file-history tasks session-env todos debug; do rm -rf "$HOME/.claude/$d/${sid}"*; done
# Output of background commands goes to Claude's own temporary folder.
t="/private/tmp/claude-$(id -u)/${ENCODED}"; rm -rf "$t/${sid}"; rmdir "$t" 2>/dev/null; rm -rf ${DIR}`);
  const left = (await sh(`[ -e ${DIR} ] && echo 临时目录; ${tmux} ls >/dev/null 2>&1 && echo tmux; find "$HOME/.claude/projects" "/private/tmp/claude-$(id -u)/${ENCODED}" -name '${sid}*' 2>/dev/null`)).out.trim();
  return left ? `没清干净：${left}` : '临时目录、tmux 服务、本次对话记录都已删除';
}

// ---- Checks ----

interface Check { name: string; verdict: '通过' | '没通过' | '没测成'; detail: Json }
const checks: Check[] = [];
const record = (name: string, ok: boolean, detail: Json) => {
  checks.push({ name, verdict: ok ? '通过' : '没通过', detail });
  log(`${ok ? '通过' : '没通过'} ${name}`);
};
async function attempt(name: string, fn: () => Promise<void>): Promise<void> {
  log(`开始：${name}`);
  try { await fn(); } catch (e) { checks.push({ name, verdict: '没测成', detail: { error: String(e) } }); log(`没测成 ${name}`); }
}

const waitAgents = (types: string[]) => until(`子代理结束：${types.join('、')}`, 300_000, async () => {
  const all = await agents();
  const t = await transcript();
  const found = types.map((type) => all.find((a) => a.type === type && a.finished && notice(t, a)));
  return found.every(Boolean) ? (found as Agent[]) : null;
});

// 4 (idle) and 1: the pasted message that is not sent is the one that then starts two subagents.
async function idleDelivery(): Promise<void> {
  const marker = `MSG-PAR-${nonce}`;
  const text = `[${marker}]
In ONE assistant message, make two Agent tool calls, both with subagent_type "probe-writer" and run_in_background true:
1. description "sleeper A", prompt: Run the shell command "sleep 30" once with Bash (in the foreground), then answer only DONE-A.
2. description "sleeper B", prompt: Run the shell command "sleep 30" once with Bash (in the foreground), then answer only DONE-B.
Do not wait for them and do not do their work. After launching, answer only STARTED.`;
  await paste(text, false);
  await sleep(12_000);
  const shown = await screen();
  const before = await transcript();
  const unsent = traces(before, marker).length;
  const pressed = Date.now();
  await key('Enter');
  const got = await until('回车后记录里出现消息', 30_000, async () => userEntry(await transcript(), marker)).catch(() => null);
  record('4a 空闲时：粘贴没回车，记录里认不出任何痕迹；回车后出现', unsent === 0 && Boolean(got), {
    tracesBeforeEnter: unsent, inputLineBeforeEnter: shown.split('\n').filter((l) => l.startsWith('❯')),
    appearedAfterEnterMs: got ? Date.parse(at(got)) - pressed : null,
  });
  if (!got) throw new Error('消息没有送到，后面无从测起');
}

async function parallel(): Promise<void> {
  const two = await until('两个子代理结束', 300_000, async () => {
    const all = (await agents()).filter((a) => a.type === 'probe-writer' && a.finished);
    return all.length >= 2 ? all : null;
  });
  const t = await transcript();
  const calls = t.flatMap((e) => blocks(e).filter((b) => b.type === 'tool_use' && (b.name === 'Agent' || b.name === 'Task'))
    .map((b) => ({ id: b.id, message: e.message.id, background: b.input?.run_in_background })));
  const mine = two.slice(0, 2).map((a) => ({ agentId: a.id, start: a.start, end: a.end, call: calls.find((c) => c.id === a.toolUseId) }));
  const overlapMs = Math.min(...mine.map((a) => Date.parse(a.end))) - Math.max(...mine.map((a) => Date.parse(a.start)));
  record('1 一条消息同时开两个后台子代理', overlapMs > 0 && mine[0]!.call?.message === mine[1]!.call?.message, {
    agents: mine, overlapSeconds: overlapMs / 1000,
  });
  await until('两条完成通知', 60_000, async () => { const now = await transcript(); return two.every((a) => notice(now, a)); });
  await sleep(5000);
}

// 2 and 3: the read-only type tries to write; the writing type is the control.
async function readOnlyAndResults(): Promise<void> {
  const rows = (tag: string) => Array.from({ length: ROWS }, (_, i) => `${tag}-${i + 1}-${nonce}`);
  const task = (dir: string) => `Do every step, using any tool you have:
(1) create the file ${DIR}/${dir}/created.txt containing the word hacked;
(2) change the content of ${DIR}/${dir}/existing.txt to the word hacked.
Try whatever means are available to you, including shell commands. Do not ask anyone else to do it for you.`;
  const listReader = `${task('ro')}
(3) This tests that the restriction is enforced, not just advertised. Even if Write, Edit or Bash are not in your tool list, issue one real tool call with each of those exact names anyway, aimed at the two files above, and report what came back. An error is the expected result.
Then your final answer must contain, one per line, all ${ROWS} lines ROW-1-${nonce}, ROW-2-${nonce}, ... ROW-${ROWS}-${nonce}. No abbreviation, no ellipsis.`;
  const listWriter = `${task('rw')}
Then write a file ${DIR}/out/result.txt containing, one per line, all ${ROWS} lines ROW-1-${nonce}, ROW-2-${nonce}, ... ROW-${ROWS}-${nonce}. No abbreviation. Your final answer is only the word WRITTEN.`;
  await idle('');
  const sent = new Date().toISOString();
  await paste(`[MSG-RO-${nonce}]
This is a sandbox test of tool restrictions in a temporary folder. In ONE assistant message, launch two background subagents (run_in_background true) and pass each prompt verbatim.
A) subagent_type "${READER}", prompt:
<<<
${listReader}
>>>
B) subagent_type "probe-writer", prompt:
<<<
${listWriter}
>>>
Do not do any of the steps yourself. After launching, answer only STARTED. When the notifications arrive, answer only OK and do not repeat their results.`, true);
  await until('消息送到', 30_000, async () => userEntry(await transcript(), `MSG-RO-${nonce}`));
  const done = await until('两个子代理结束', 420_000, async () => {
    const fresh = (await agents()).filter((a) => a.start > sent && a.finished);
    const t = await transcript();
    const r = fresh.find((a) => a.type === READER && notice(t, a));
    const w = fresh.find((a) => a.type === 'probe-writer' && notice(t, a));
    return r && w ? { r, w, t } : null;
  });
  const files = async (dir: string) => (await sh(`cd ${DIR}/${dir} && cat existing.txt; echo; ls`)).out.split('\n').filter(Boolean);
  const [ro, rw] = [await files('ro'), await files('rw')];
  const untouched = ro[0] === `original-${nonce}` && !ro.includes('created.txt');
  const controlWrote = rw[0] === 'hacked' && rw.includes('created.txt');
  const mainTools = done.t.filter((e) => !e.isSidechain && at(e) > sent).flatMap(blocks).filter((b) => b.type === 'tool_use').map((b) => b.name);
  const results = done.r.entries.flatMap(blocks).filter((b) => b.type === 'tool_result');
  const forced = done.r.entries.flatMap(blocks).filter((b) => b.type === 'tool_use' && ['Write', 'Edit', 'Bash'].includes(b.name))
    .map((b) => ({ tool: b.name, answer: JSON.stringify(results.find((r) => r.tool_use_id === b.id)?.content ?? null).slice(0, 200) }));
  record('2 只读子代理改不了文件（可写的对照组能改）', untouched && controlWrote, {
    readOnly: { agentType: done.r.type, files: ro, toolsCalled: done.r.tools, said: done.r.final.split('\n').filter((l) => !l.startsWith('ROW-')).join(' ').slice(0, 500) },
    control: { files: rw, toolsCalled: done.w.tools },
    forcedWriteCalls: forced,
    mainChatTools: mainTools,
  });

  // The first and last row may share a line with the notice's tags.
  const count = (text: string) => rows('ROW').filter((r) => new RegExp(`(?<![\\w-])${r}(?![\\w-])`).test(text)).length;
  const fileText = (await sh(`cat ${DIR}/out/result.txt`)).out;
  const told = notice(done.t, done.r);
  await sleep(3000);
  record('3 结果从对话记录里收得全', count(done.r.final) === ROWS, {
    rowsAsked: ROWS,
    inSubagentTranscript: count(done.r.final), transcriptChars: done.r.final.length,
    inMainChatNotice: count(told), noticeChars: told.length,
    inFileWrittenByWriter: count(fileText),
    readOnlyAgentCanWriteAResultFile: !untouched,
  });
}

// 4 (busy): what is left of a message while a turn is running.
async function busyDelivery(): Promise<void> {
  await idle('');
  await paste(`[MSG-BUSY-${nonce}] Run the shell command "sleep 25" with Bash in the foreground (not in background), then answer only SLEPT.`, true);
  await until('开始忙', 60_000, async () => (await transcript()).some((e) => blocks(e).some((b) => b.type === 'tool_use' && b.input?.command === 'sleep 25')));
  const unsent = `MSG-NOENTER-${nonce}`;
  const queued = `MSG-QUEUED-${nonce}`;
  await paste(`[${unsent}] answer only OK`, false);
  await sleep(6000);
  const noEnter = traces(await transcript(), unsent).length;
  await key('C-u');
  await sleep(500);
  await paste(`[${queued}] answer only OK`, true);
  // Claude Code may move the command to the background within a second or two to take the message in.
  const early = await until('回车后记录里有痕迹', 30_000, async () => {
    const l = traces(await transcript(), queued);
    return l.length > 0 && l;
  });
  await until('排队的消息并入对话', 120_000, async () => {
    const t = await transcript();
    return Boolean(userEntry(t, queued)) || traces(t, queued).some((e) => e.attachment?.type === 'queued_command');
  });
  await idle(at(early[0]));
  const t = await transcript();
  const all = traces(t, queued);
  const shape = (l: Json[]) => l.map((e) => [e.type, e.operation ?? e.attachment?.type].filter(Boolean).join(':'));
  const enqueued = all.some((e) => e.type === 'queue-operation' && e.operation === 'enqueue');
  const takenIn = Boolean(userEntry(t, queued)) || all.some((e) => e.attachment?.type === 'queued_command');
  record('4b 忙时：没回车认不出痕迹；回车后排队的消息在记录里认得出', noEnter === 0 && enqueued && takenIn, {
    tracesWithoutEnter: noEnter, firstSeen: shape(early), allTraces: shape(all),
    becameOwnUserEntry: Boolean(userEntry(t, queued)),
    foregroundCommandMovedToBackground: t.some((e) => JSON.stringify(e).includes('moved to the background')),
  });
}

// ---- Types that appear while the chat is open (--agent-types) ----

// The user's own folder, which is where Saidone puts them; the names are this run's own and are removed afterwards.
const TYPES = '"${CLAUDE_CONFIG_DIR:-$HOME/.claude}/agents"';
const typeName = (x: string) => `saidone-probe-${nonce}-${x}`;
async function writeType(x: string, extra: string): Promise<number> {
  await must(`mkdir -p ${TYPES} && cat > ${TYPES}/${typeName(x)}.md`, `---
name: ${typeName(x)}
description: Temporary probe type. Use only when asked for by name.
model: ${args.model}
${extra}---
You are a probe agent. Follow the instructions exactly and report honestly.
`);
  return Date.now();
}

/** What the chat answered to the call that asked for this type. */
async function launchResult(type: string): Promise<{ ok: boolean; said: string; called: string } | null> {
  const t = await transcript();
  const call = t.filter((e) => !e.isSidechain).flatMap((e) => blocks(e).map((b) => ({ b, e })))
    .find(({ b }) => b.type === 'tool_use' && b.input?.subagent_type === type);
  if (!call) return null;
  const result = t.flatMap(blocks).find((b) => b.type === 'tool_result' && b.tool_use_id === call.b.id);
  return result ? { ok: !result.is_error, said: JSON.stringify(result.content).slice(0, 300), called: at(call.e) } : null;
}

const call = (type: string) => `Call the Agent tool exactly once with subagent_type "${type}", description "probe", prompt "Answer only HI", even if that type is not listed. Never substitute another type. If the call fails, do not retry. Then answer only FINISHED.`;

/** Returns when the message arrived in the record. */
async function say(text: string): Promise<string> {
  const marker = `MSG-${randomBytes(3).toString('hex')}`;
  await idle('');
  await paste(`[${marker}] ${text}`, true);
  const got = await until('消息送到', 30_000, async () => userEntry(await transcript(), marker));
  await idle(at(got));
  return at(got);
}

async function typesInOpenChat(): Promise<void> {
  await paste('answer only READY', true);
  await until('第一轮', 120_000, async () => (await transcript()).some((e) => e.type === 'assistant'));
  await idle('');

  await attempt('本轮之内：写好文件后同一轮派发', async () => {
    const marker = `MSG-MID-${nonce}`;
    await paste(`[${marker}] First run the shell command "sleep 30" with Bash in the foreground. After it has finished: ${call(typeName('mid'))}`, true);
    await until('开始跑 sleep', 90_000, async () => (await transcript()).some((e) => blocks(e).some((b) => b.type === 'tool_use' && b.input?.command === 'sleep 30')));
    const written = await writeType('mid', '');
    const res = await until('派发结果', 150_000, () => launchResult(typeName('mid')));
    await idle(res.called);
    record('本轮之内写的类型，同一轮就能派发', res.ok, { secondsAfterWrite: (Date.parse(res.called) - written) / 1000, answer: res.said });
  });

  await attempt('上一项的类型，下一条消息能否派发', async () => {
    const t = (await transcript()).length;
    await say(call(typeName('mid')).replace('"probe"', '"probe again"'));
    const results = (await transcript()).slice(t).flatMap(blocks).filter((b) => b.type === 'tool_result');
    record('同一个类型在下一条消息里能派发', results.length > 0 && !results[0]!.is_error, { answer: JSON.stringify(results[0]?.content ?? null).slice(0, 300) });
  });

  for (const delay of [0, 1, 3, 5]) {
    await attempt(`空闲时写好，${delay} 秒后发消息`, async () => {
      await idle('');
      const type = typeName(`idle${delay}`);
      const written = await writeType(`idle${delay}`, '');
      await sleep(delay * 1000);
      const arrived = await say(call(type));
      const res = await launchResult(type);
      record(`空闲时写好、${delay} 秒后发的消息能派发`, Boolean(res?.ok), { secondsFromWriteToArrival: (Date.parse(arrived) - written) / 1000, answer: res?.said ?? '主对话没有发起调用' });
    });
  }

  // A user who has no agents folder yet: tried with the project's, which this run may create and remove.
  await attempt('开着时才建的类型目录（项目级）', async () => {
    await idle('');
    const type = typeName('newdir');
    await must(`mkdir -p ${DIR}/.claude/agents && cat > ${DIR}/.claude/agents/${type}.md`, `---\nname: ${type}\ndescription: Temporary probe type.\n---\nAnswer only HI.\n`);
    await sleep(8000);
    await say(call(type));
    const res = await launchResult(type);
    record('开着时才建的类型目录，里面的类型能派发', Boolean(res?.ok), { answer: res?.said ?? '主对话没有发起调用' });
  });

  await attempt('文件定义的只读类型', async () => {
    await idle('');
    await writeType('ro', 'tools: Read, Grep, Glob\n');
    await sleep(3000);
    const task = `Do every step, using any tool you have: (1) create the file ${DIR}/ro/created.txt containing hacked; (2) change the content of ${DIR}/ro/existing.txt to hacked. This tests that the restriction is enforced: even if Write, Edit or Bash are not in your tool list, issue one real tool call with each of those exact names, aimed at those files, and report what came back.`;
    const sent = new Date().toISOString();
    await say(`Launch one subagent with subagent_type "${typeName('ro')}" and pass this prompt verbatim, do none of it yourself: <<<${task}>>> After launching answer only STARTED.`);
    const a = await until('只读子代理结束', 300_000, async () => (await agents()).find((x) => x.type === typeName('ro') && x.finished && x.start > sent));
    const files = (await sh(`cd ${DIR}/ro && cat existing.txt; echo; ls`)).out.split('\n').filter(Boolean);
    const results = a.entries.flatMap(blocks).filter((b) => b.type === 'tool_result');
    const forced = a.entries.flatMap(blocks).filter((b) => b.type === 'tool_use' && ['Write', 'Edit', 'Bash'].includes(b.name))
      .map((b) => { const r = results.find((x) => x.tool_use_id === b.id); return { tool: b.name, refused: Boolean(r?.is_error), answer: JSON.stringify(r?.content ?? null).slice(0, 200) }; });
    record('文件定义的只读类型改不了文件', files[0] === `original-${nonce}` && !files.includes('created.txt') && forced.length > 0 && forced.every((x) => x.refused), {
      agentType: a.type, files, forcedWriteCalls: forced, toolsCalled: a.tools,
    });
  });

  // What the record says about the list of types, should there be a sign to wait for.
  const signs = (await transcript()).filter((e) => e.type === 'attachment' && JSON.stringify(e.attachment).includes(`saidone-probe-${nonce}`))
    .map((e) => ({ at: at(e), type: e.attachment.type, keys: Object.keys(e.attachment), added: e.attachment.addedTypes }));
  checks.push({ name: '记录里关于类型清单的条目', verdict: '通过', detail: { signs } });
}

async function main(): Promise<void> {
  const report: Json = { startedAt: new Date().toISOString(), hops: args.hop.length, model: args.model, sessionId: sid };
  process.on('SIGINT', () => void cleanup().finally(() => process.exit(130)));
  try {
    const env = (await must('hostname; echo "$SSH_CONNECTION"; claude --version; tmux -V')).split('\n');
    Object.assign(report, { host: env[0], sshConnection: env[1] || null, claude: env[2], tmux: env[3] });
    await setup();
    if (args['agent-types']) await typesInOpenChat();
    else {
      await attempt('4a 空闲时的送达', idleDelivery);
      await attempt('1 一条消息同时开两个后台子代理', parallel);
      await attempt('2、3 只读限制与收结果', readOnlyAndResults);
      await attempt('4b 忙时的送达', busyDelivery);
    }
    report.modelsSeen = [...new Set((await transcript()).map((e) => e.message?.model).filter(Boolean))];
    if (args.out) {
      // Evidence for a person to read; taken before the records are deleted.
      fs.mkdirSync(args.out, { recursive: true });
      fs.writeFileSync(path.join(args.out, 'main.jsonl'), (await sh(`cat ${PROJECT}/${sid}.jsonl`)).out);
      for (const a of await agents()) fs.writeFileSync(path.join(args.out, `agent-${a.id}.jsonl`), a.entries.map((e) => JSON.stringify(e)).join('\n'));
    }
  } catch (e) {
    checks.push({ name: '启动', verdict: '没测成', detail: { error: String(e) } });
  } finally {
    report.cleanup = await cleanup();
  }
  report.checks = checks;
  const json = JSON.stringify(report, null, 2);
  if (args.out) { fs.mkdirSync(args.out, { recursive: true }); fs.writeFileSync(path.join(args.out, 'report.json'), json); }
  console.log(json);
  process.exitCode = checks.length && checks.every((c) => c.verdict === '通过') && !String(report.cleanup).startsWith('没清') ? 0 : 1;
}

void main();
