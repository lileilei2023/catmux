import { useState, type ReactNode } from 'react';
import type { GateReport, NeedsYouItem } from '@relay/shared';
import { depart, retryLane, skipLaneStep } from '../api/flowApi';
import { errorText } from '../api/request';
import { useRelay } from '../store/RelayContext';
import { needScope, needTask, needTasks, needTrain } from '../utils/home';
import { BatchCard, TidyCard, TidyResult } from './Batch';
import { DepartureCard } from './DepartureCard';
import { LaneActions } from './ItemActions';
import { ProposalCard } from './PipelineAssist';
import { SwitchPipeline, wantsOtherPipeline } from './SwitchPipeline';
import { PermissionCard } from './PermissionCard';
import { PlanCard } from './pipeline/PlanCard';
import { StuckStep } from './pipeline/StuckStep';
import { Icon } from './Icon';

const REASON: Record<string, string> = {
  release_unknown: '不确定有没有发布出去',
  local_changes: '主目录里有没提交的改动，会和这次合并撞在一起',
};

/** What a lane can go on without. */
const SKIPPABLE: Record<string, string> = { check: '检查', review: '审查', custom: '这一步' };

const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null);

/** Why Relay stopped, and the buttons that move it on. */
export function NeedCard({ need, inChat = false }: { need: NeedsYouItem; inChat?: boolean }) {
  const { home, sessions, resolveNeedsYou, selectSession, setTerminalOpen, reloadHome, openRun, showToast } = useRelay();
  const payload = need.payload ?? {};
  const reason = str(payload.reason);
  const taskId = needTask(need);
  const trainId = needTrain(need);
  const session = sessions.find(s => s.id === need.session_id);
  const options = Array.isArray(payload.options) ? payload.options.filter((x): x is string => typeof x === 'string') : [];
  const [answer, setAnswer] = useState('');
  const [busy, setBusy] = useState(false);

  async function run(work: () => Promise<unknown>, done?: string) {
    setBusy(true);
    try {
      await work();
      if (done) showToast(done);
      await reloadHome();
    } catch (err) { showToast(errorText(err)); } finally { setBusy(false); }
  }
  const button = (label: string, work: () => Promise<unknown>, primary = false, done?: string) =>
    <button type="button" className={`btn ${primary ? 'primary' : ''}`} disabled={busy} onClick={() => void run(work, done)}>{label}</button>;
  const chat = session && !inChat &&
    <button type="button" className="btn" onClick={() => selectSession(session.id, true)}>打开对话</button>;
  const ignore = button('忽略', () => resolveNeedsYou(need.id, { decision: 'dismiss' }, 'dismissed'));

  if (reason === 'confirm_departure' && trainId) return <DepartureCard trainId={trainId} titled={inChat}
    stopped={payload.stopped ? str(payload.detail) ?? need.title : null}
    skip={payload.stopped && (payload.block === 'custom' || payload.block === 'review') ? str(payload.label) ?? '这一步' : null} />;

  const later = () => resolveNeedsYou(need.id, { decision: 'dismiss' }, 'dismissed');
  if (reason === 'batch_ready') return <BatchCard need={need} onIgnore={later} />;
  if (reason === 'pool_tidy') return <TidyCard need={need} onIgnore={later} />;
  if (reason === 'tidy_ready') return <TidyResult need={need} onIgnore={later} />;

  if (reason === 'batch_approve') return <PlanCard need={need} inChat={inChat} />;
  if (reason === 'batch_step') return <StuckStep need={need} inChat={inChat} />;
  if (reason === 'pipeline_ready') return <ProposalCard need={need} />;
  if (reason === 'terminal_menu') return <TerminalMenu need={need} inChat={inChat} />;

  if (need.kind === 'permission') return <PermissionCard
    item={need} titled={inChat}
    onResolve={(id, decision) => resolveNeedsYou(id, { decision }, decision === 'dismiss' ? 'dismissed' : 'resolved')}
    onOpenSession={session && !inChat ? id => selectSession(id, true) : undefined}
    onOpenTerminal={session?.runner_mode === 'native' ? () => { if (!inChat) selectSession(session.id, true); setTerminalOpen(true, session.id); } : undefined}
  />;

  if (need.kind === 'question') {
    const question = str(payload.question) ?? str(payload.message) ?? str(payload.description);
    return <form className="need" onSubmit={e => {
      e.preventDefault();
      if (answer.trim()) void run(() => resolveNeedsYou(need.id, { decision: 'answer', answer: answer.trim() }));
    }}>
      {inChat && <b>{need.title}</b>}
      {question && !need.title.includes(question) && <p>{question}</p>}
      {options.length > 0 && <div className="row wrap">
        {options.map(option => <button key={option} type="button" className={`prompt-chip ${answer === option ? 'active' : ''}`}
          aria-pressed={answer === option} onClick={() => setAnswer(option)}>{option}</button>)}
      </div>}
      <input type="text" value={answer} onChange={e => setAnswer(e.target.value)} placeholder="输入回答…" aria-label="回答" />
      <div className="row wrap">
        <button type="submit" className="btn primary" disabled={busy || !answer.trim()}>回答</button>{chat}{ignore}
      </div>
    </form>;
  }

  const files = Array.isArray(payload.files) ? payload.files.filter((x): x is string => typeof x === 'string') : [];
  const failed = ((payload.gateReport ?? payload.gate_report) as GateReport | undefined)?.checks?.filter(c => c.status === 'fail') ?? [];
  const output = str(payload.tail) ?? failed.map(c => `${c.label}\n${c.tailError || c.summary}`).join('\n\n');
  const detail = str(payload.detail) ?? str(payload.summary) ?? str(payload.message);
  const runId = str(payload.runId);
  const prUrl = str(payload.prUrl);

  let actions: ReactNode;
  if (reason === 'release_failed' && trainId) actions = <>
    {runId && <button type="button" className="btn primary" onClick={() => openRun(runId)}>看日志</button>}
    {button('重试发布', () => depart(trainId, 'again'), !runId, '正在重新发布')}
    {button('其实已经发布了', () => depart(trainId, 'done'))}
  </>;
  else if (reason === 'release_unknown' && trainId) actions = <>
    {button('已经发布了', () => depart(trainId, 'done'), true)}
    {button('重新发布', () => depart(trainId, 'again'))}
    {runId && <button type="button" className="btn" onClick={() => openRun(runId)}>看日志</button>}
  </>;
  else if (reason === 'local_changes' && trainId && needScope(need) === 'train') actions = button('重试', () => depart(trainId), true);
  else if ((reason === 'lane_blocked' || reason === 'local_changes') && taskId) {
    const lanes = needTasks(need);
    const open = home.filter(e => e.item.task_id && lanes.includes(e.item.task_id) && e.item.status !== 'done' && e.item.status !== 'cancelled').map(e => e.item.id);
    const step = typeof payload.block === 'string' ? SKIPPABLE[payload.block] : undefined;
    const misfit = payload.block === 'develop' && wantsOtherPipeline(detail);
    const project = home.find(e => e.item.task_id === taskId)?.item.project_id ?? session?.project_id;
    actions = <>{button(session || payload.block ? '重试' : '新开对话继续', async () => { for (const id of lanes) await retryLane(id); }, !misfit, '正在重试')}
      {payload.block === 'develop' && project && <SwitchPipeline taskIds={lanes} projectId={project} currentId={str(payload.pipelineId)} primary={misfit} onDone={() => void reloadHome()} />}
      {step && button(payload.block === 'review' ? '不处理，继续' : `跳过${payload.block === 'custom' && str(payload.label) ? `「${str(payload.label)}」` : step}，继续`, () => skipLaneStep(taskId), false, '已跳过，继续往下走')}
      {runId && <button type="button" className="btn" onClick={() => openRun(runId)}>看输出</button>}{chat}
      <LaneActions itemIds={open} oneLane={lanes.length === 1} onDone={() => void reloadHome()} /></>;
  }
  else if (need.kind === 'review') actions = <>{button('确认', () => resolveNeedsYou(need.id, { decision: 'accept' }), true)}{chat}{ignore}</>;
  else actions = <>
    {prUrl && <a className="btn primary" href={prUrl} target="_blank" rel="noreferrer">打开 PR</a>}
    {taskId && button('重试', () => resolveNeedsYou(need.id, { decision: 'retry' }), !prUrl)}{chat}{ignore}
  </>;

  return <div className="need">
    {inChat && <b>{need.title}</b>}
    {reason && REASON[reason] && <p>{REASON[reason]}</p>}
    {typeof payload.exitCode === 'number' && <p>命令退出码 {payload.exitCode}</p>}
    {detail && detail !== need.title && <p className="need-detail">{detail}</p>}
    {files.length > 0 && <ul className="plainlist">{files.slice(0, 6).map(f => <li key={f} className="mono cut">{f}</li>)}
      {files.length > 6 && <li className="small">还有 {files.length - 6} 个文件</li>}</ul>}
    {output && <pre className="need-tail">{output.split('\n').slice(-14).join('\n')}</pre>}
    <div className="row wrap">{actions}</div>
  </div>;
}

/** A lane that stopped without a question attached to it. */
export function StuckLane({ taskId, sessionId, note }: { taskId: string | null; sessionId: string | null; note: string | null }) {
  const { home, selectSession, sessions, reloadHome, showToast } = useRelay();
  const [busy, setBusy] = useState(false);
  const open = home.filter(e => taskId && e.item.task_id === taskId && e.item.status !== 'done' && e.item.status !== 'cancelled').map(e => e.item.id);
  return <div className="need">
    <p>{note || '停下来了'}</p>
    <div className="row wrap">
      {taskId && <button type="button" className="btn primary" disabled={busy} onClick={async () => {
        setBusy(true);
        try { await retryLane(taskId); showToast('正在重试'); await reloadHome(); } catch (err) { showToast(errorText(err)); } finally { setBusy(false); }
      }}><Icon name="RotateCcw" size={13} />重试</button>}
      {sessionId && sessions.some(s => s.id === sessionId) &&
        <button type="button" className="btn" onClick={() => selectSession(sessionId, true)}>打开对话</button>}
      <LaneActions itemIds={open} oneLane onDone={() => void reloadHome()} />
    </div>
  </div>;
}

interface MenuOption { index: number; label: string }

/** A menu Claude shows in its terminal, answered from here by number. */
function TerminalMenu({ need, inChat }: { need: NeedsYouItem; inChat: boolean }) {
  const { sessions, answerMenu, selectSession, setTerminalOpen, showToast } = useRelay();
  const [picked, setPicked] = useState<number | null>(null);
  const prompt = str(need.payload?.prompt);
  const options = (Array.isArray(need.payload?.options) ? need.payload.options : []) as MenuOption[];
  const session = sessions.find(s => s.id === need.session_id);
  return <div className="need" role="group" aria-label={prompt ?? need.title}>
    {(inChat || !need.title.includes(prompt ?? '\0')) && <p className="menu-prompt">{prompt ?? need.title}</p>}
    <div className="menu-options">{options.map((option, i) => <button key={option.index} type="button" className={`btn ${i === 0 ? 'tint' : ''}`}
      disabled={picked !== null} onClick={async () => {
        setPicked(option.index);
        try { await answerMenu(need.id, option.index); } catch (err) { setPicked(null); showToast(errorText(err)); }
      }}><span className="menu-no">{option.index}</span><span>{option.label}</span>
      {picked === option.index && <Icon name="LoaderCircle" size={13} className="spin" />}</button>)}</div>
    {session && <div className="row wrap">
      <button type="button" className="textbtn" onClick={() => { if (!inChat) selectSession(session.id, true); setTerminalOpen(true, session.id); }}>到终端里选</button>
      {!inChat && <button type="button" className="textbtn" onClick={() => selectSession(session.id, true)}>打开对话</button>}
    </div>}
  </div>;
}
