import { useEffect, useMemo, useRef, useState } from 'react';
import { BLOCK_INFO, canTalkTo, type AgentCli, type EffortLevel, type Run, type RunLogEntry, type RunStatus, type TranscriptImage } from '@relay/shared';
import { getRunLog, messageRun } from '../api/flowApi';
import { ApiError, errorText } from '../api/request';
import { useRelay } from '../store/RelayContext';
import { formatDuration, formatTokens, formatWhen } from '../utils/format';
import { foldLog, modelName, repeatsLastReply } from '../utils/runLog';
import { isLive, runCacheRate, runTokens } from '../utils/timeline';
import { AGENT_META, getEffortLabel, getModelDisplayLabel } from './ModelEffortPicker';
import { Icon } from './Icon';
import type { IconName } from './icons';
import { MarkdownBlock } from './MarkdownBlock';
import { useChatFiles } from './ChatFiles';
import { MediaCard } from './MediaCard';

export const RUN_STATUS: Record<RunStatus, { label: string; icon: IconName; tone: string }> = {
  running: { label: '进行中', icon: 'LoaderCircle', tone: 'blue spin' },
  waiting: { label: '等待中', icon: 'Clock3', tone: 'orange' },
  passed: { label: '完成', icon: 'CircleCheck', tone: 'green' },
  failed: { label: '失败', icon: 'CircleX', tone: 'red' },
  skipped: { label: '跳过', icon: 'CircleDashed', tone: 'dim' },
  interrupted: { label: '中断', icon: 'CirclePause', tone: 'orange' },
};

export const statusForRun = (run: Run): (typeof RUN_STATUS)[RunStatus] =>
  run.agent === 'codex' && run.kind === 'subagent' && run.status === 'waiting'
    ? { label: '状态未知', icon: 'CircleHelp', tone: 'dim' }
    : RUN_STATUS[run.status];

/** The same block can run for a lane and again for the whole train. */
export const runTitle = (run: Run) =>
  (run.block ? (run.train_id && !run.task_id ? '班车' : '') + (run.block === 'custom' ? run.title : BLOCK_INFO[run.block].label) : run.title || '子任务');

/** "Codex GPT-6.2 Sol": who does it, and with what. */
export const agentText = (agent: AgentCli, model: string | null) =>
  AGENT_META[agent].shortLabel + (model ? ` ${modelName(getModelDisplayLabel(agent, model))}` : '');

/** "缓存命中 95% · 上下文 210k/1.00M": how much it carries, and how much of that is cheap. */
export function runLoad(run: Run): string[] {
  const rate = runCacheRate(run);
  if (rate === null) return [];
  const average = run.requests > 0 ? (run.input_tokens + run.cache_read_tokens + run.cache_write_tokens) / run.requests : 0;
  return [`缓存命中 ${Math.round(rate * 100)}%`, run.context_tokens
    ? `上下文 ${formatTokens(run.context_tokens)}${run.context_window ? `/${formatTokens(run.context_window).replace('.00M', 'M')}` : ''}`
    : average > 0 ? `平均上下文 ${formatTokens(average)}` : ''].filter(Boolean);
}

/** "Opus 5.6 · 中". */
export const runModel = (run: Run): string | null => (run.agent && run.model
  ? [modelName(getModelDisplayLabel(run.agent, run.model)), run.effort && run.effort !== 'default' && getEffortLabel(run.effort as EffortLevel)].filter(Boolean).join(' · ') : null);

export function RunMeta({ run }: { run: Run }) {
  const tokens = runTokens(run);
  return <span className="small">
    {[
      run.agent && agentText(run.agent, run.model),
      run.effort && run.effort !== 'default' && `强度${getEffortLabel(run.effort as EffortLevel)}`,
      run.ended_at && formatDuration(run.ended_at - run.started_at),
      tokens > 0 && `${formatTokens(tokens)} token`,
      ...runLoad(run),
      run.cost_usd !== null && tokens > 0 && `约 $${run.cost_usd.toFixed(2)}`,
    ].filter(Boolean).join(' · ')}
  </span>;
}

const POLL_MS = 2000;
const TASK_CHARS = 220;
const TASK_LINES = 4;

/** What the subagent was told, apart from what it answered. */
function TaskBlock({ text, more, stray }: { text: string; more: boolean; stray?: boolean }) {
  const { showToast } = useRelay();
  const [open, setOpen] = useState(false);
  const long = text.length > TASK_CHARS || text.split('\n').length > TASK_LINES;
  // Typed at the terminal while it showed this subagent: meant for the chat.
  const label = stray ? '发给主对话的消息（进了这个子代理）' : more ? '补充说明' : '任务说明';
  return <section className={`runlog-task ${long && !open ? 'is-cut' : ''} ${stray ? 'is-stray' : ''}`} aria-label={label}>
    <h4>{label}</h4>
    <div className="runlog-task-text"><MarkdownBlock text={text} onCopy={showToast} /></div>
    {long && <button type="button" className="textbtn" aria-expanded={open} onClick={() => setOpen(v => !v)}>
      {open ? '收起' : '展开全部'}<Icon name={open ? 'ChevronDown' : 'ChevronRight'} size={13} /></button>}
  </section>;
}

/**
 * Reads the transcript of a run from the start and keeps reading while it runs.
 * `from` and `until` (byte offsets) show one part of it; `inline` sits in the
 * chat, which it never scrolls by itself.
 */
export function RunLog({ runId, live, from = 0, until = null, inline = false }: {
  runId: string; live: boolean; from?: number; until?: number | null; inline?: boolean;
}) {
  const { showToast, runs } = useRelay();
  const run = runs[runId];
  const settledBytes = live ? undefined : run?.log_bytes;
  const sessionId = run?.session_id;
  const files = useChatFiles(sessionId);
  const pictures = (images: TranscriptImage[]) => sessionId
    ? images.map((image, i) => <MediaCard key={i} session={sessionId} file={`图片 ${i + 1}.${image.format}`} image={image} />)
    : images.map((image, i) => <small key={i}>{image.reason ?? '图片没有关联对话'}</small>);
  const [entries, setEntries] = useState<RunLogEntry[]>([]);
  const [state, setState] = useState<'loading' | 'open' | 'done'>('loading');
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const next = useRef(from);
  const end = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const liveRef = useRef(live);
  liveRef.current = live;

  useEffect(() => {
    next.current = from;
    setEntries([]);
    setState('loading');
  }, [runId, from, until]);

  useEffect(() => {
    let stopped = false;
    let timer = 0;
    async function read() {
      try {
        const res = await getRunLog(runId, next.current, until ?? undefined);
        if (stopped) return;
        next.current = res.next;
        if (res.entries.length) setEntries(prev => [...prev, ...res.entries]);
        setError(null);
        setState(res.done ? 'done' : 'open');
        // A page full of entries may have more behind it; an ended run is read to its end, then left alone.
        if (res.entries.length) timer = window.setTimeout(read, res.done ? 0 : 300);
        else if (!res.done && liveRef.current) timer = window.setTimeout(read, document.hidden ? POLL_MS * 5 : POLL_MS);
      } catch (err) {
        if (stopped) return;
        const gone = err instanceof ApiError && err.status === 404;
        setError(gone ? '读不到这次执行的过程，记录可能已经被清理。' : `读取失败：${errorText(err)}`);
        if (!gone && liveRef.current) timer = window.setTimeout(read, POLL_MS * 3);
      }
    }
    void read();
    return () => { stopped = true; window.clearTimeout(timer); };
  }, [runId, attempt, from, until, live, settledBytes]);

  useEffect(() => {
    const box = end.current?.closest<HTMLElement>('.page, .insbody');
    if (!box || inline) return;
    const onScroll = () => { follow.current = box.scrollHeight - box.scrollTop - box.clientHeight < 90; };
    box.addEventListener('scroll', onScroll);
    return () => box.removeEventListener('scroll', onScroll);
  }, []);
  // A finished run is read from the top; only a live one is followed.
  useEffect(() => { if (live && follow.current && !inline) end.current?.scrollIntoView({ block: 'end' }); }, [entries.length, live, inline]);

  const blocks = useMemo(() => foldLog(entries), [entries]);
  const summary = run?.summary;
  const over = !live && (state === 'done' || error !== null);
  return <div className={`runlog ${inline ? 'is-inline' : ''}`}>
    {summary && over && !from && until === null && !repeatsLastReply(summary, blocks) && <section className="runlog-result" aria-label="结果">
      <h4>结果</h4><MarkdownBlock text={summary} onCopy={showToast} files={files} /></section>}
    {blocks.map((block, i) => {
      if (block.kind === 'text') return <div key={i} className="answer"><MarkdownBlock text={block.text} onCopy={showToast} files={files} /></div>;
      if (block.kind === 'task') return <TaskBlock key={i} text={block.text} more={block.more || Boolean(from)} stray={block.stray} />;
      if (block.kind === 'note') return <p key={i} className="runlog-note"><span>{block.text}</span></p>;
      if (block.kind === 'output') return <pre key={i} className="runlog-out">{block.text}</pre>;
      if (block.kind === 'media') return <div key={i} className="msg-files">{pictures(block.images)}</div>;
      return <div key={i}><details className="runlog-tool">
        <summary>
          <Icon name={block.name === 'Bash' ? 'Terminal' : 'Wrench'} size={14} className="dim" />
          <b>{block.name}</b><span className="cut dim">{block.text.split('\n')[0]}</span>
          <Icon name="ChevronRight" size={13} className="chev dim push" />
        </summary>
        <pre className="runlog-out">{block.text}{block.result !== null && `\n\n${block.result || '（没有输出）'}`}</pre>
      </details>{(block.images?.length || block.files?.length) ? <div className="msg-files">
        {block.images?.length ? pictures(block.images) : block.files?.map(file => files?.media?.(file))}
      </div> : null}</div>;
    })}
    {state === 'loading' && !error && <p className="small row"><Icon name="LoaderCircle" size={14} className="spin" />正在读取过程…</p>}
    {state === 'done' && !blocks.length && <p className="small">没有留下过程记录。</p>}
    {state === 'open' && live && !error && <p className="small row"><Icon name="LoaderCircle" size={14} className="spin blue" />进行中，自动更新</p>}
    {error && <div className="row wrap notice err">
      <Icon name="CircleAlert" size={15} /><span className="grow">{error}</span>
      <button type="button" className="btn tiny" onClick={() => { setError(null); setAttempt(n => n + 1); }}>重试</button>
    </div>}
    <div ref={end} />
  </div>;
}

/** A line to the subagent itself. Its answer shows up in its own log above. */
export function RunTalk({ run }: { run: Run }) {
  const { sessions, showToast } = useRelay();
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState<{ text: string; bytes: number } | null>(null);
  const bytes = run.log_bytes ?? 0;
  useEffect(() => { if (sent && bytes > sent.bytes) setSent(null); }, [bytes, sent]);
  if (run.kind !== 'subagent') return null;
  const no = canTalkTo(run, sessions.find(s => s.id === run.session_id));
  async function submit() {
    const said = text.trim();
    if (!said || busy || no) return;
    setBusy(true);
    try { await messageRun(run.id, said); setText(''); setSent({ text: said, bytes }); }
    catch (err) { showToast(`没发出去：${errorText(err)}`); }
    finally { setBusy(false); }
  }
  return <form className="runtalk" onSubmit={e => { e.preventDefault(); void submit(); }}>
    {sent && <p className="small row"><Icon name="LoaderCircle" size={13} className="spin" /><span className="cut">主对话正在转达：{sent.text}</span></p>}
    <div className="runtalk-box">
      <textarea rows={1} value={text} disabled={Boolean(no)} aria-label={`跟子任务「${runTitle(run)}」说话`}
        placeholder={no ?? (isLive(run) ? '跟这个子任务说，它会在下一步看到' : '接着跟这个子任务说，它记得之前的内容')}
        onChange={e => setText(e.target.value)}
        onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); void submit(); } }} />
      <button type="submit" className="icon" aria-label="发给子任务" title="由主对话转达给它" disabled={!text.trim() || busy || Boolean(no)}>
        <Icon name={busy ? 'LoaderCircle' : 'ArrowUp'} size={15} className={busy ? 'spin' : ''} /></button>
    </div>
  </form>;
}

export function RunHeader({ run, onBack, back }: { run: Run | undefined; onBack: () => void; back: string }) {
  const { openChatAt, sessions } = useRelay();
  const status = run && statusForRun(run);
  return <header className="detail-head">
    <button type="button" className="backlink" onClick={onBack}><Icon name="ArrowLeft" size={15} />{back}</button>
    <h2>{run ? runTitle(run) : '执行记录'}</h2>
    {run && status && <div className="row wrap">
      <span className="row state"><Icon name={status.icon} size={15} className={status.tone} />{status.label}</span>
      <span className="small">{formatWhen(run.started_at)}</span>
      <RunMeta run={run} />
      {run.kind !== 'block' && run.session_id && sessions.some(s => s.id === run.session_id) &&
        <button type="button" className="textbtn" onClick={() => openChatAt({ sessionId: run.session_id!, at: run.started_at, toolUseId: run.tool_use_id })}>在对话里看</button>}
    </div>}
  </header>;
}

/** The whole process of a run as a page of its own. */
export function RunPage({ runId, onBack, back }: { runId: string; onBack: () => void; back: string }) {
  const run = useRelay().runs[runId];
  return <section className="page"><div className="pageinner narrow">
    <RunHeader run={run} onBack={onBack} back={back} />
    <RunLog key={runId} runId={runId} live={!run || isLive(run)} />
    {run && <RunTalk key={`talk-${runId}`} run={run} />}
  </div></section>;
}
