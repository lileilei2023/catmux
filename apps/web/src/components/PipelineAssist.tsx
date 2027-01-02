import { useState } from 'react';
import {
  BLOCK_INFO, DEFAULT_ROUNDS, COMMAND_KEYS, COMMAND_LABEL, FLOW_AGENTS, blockLabel, changedFields, diffBlocks, diffPlan, planText, riskyCommand,
  type AgentCli, type BlockChange, type NeedsYouItem, type PipelineAssistRequest, type PipelineBlock, type PipelineDraft, type PipelineProposal, type PlanCell, type Project,
} from '@relay/shared';
import { applyPipelines, assistPipeline, startTrial, type PipelineExtras } from '../api/flowApi';
import { errorText } from '../api/request';
import { useRelay } from '../store/RelayContext';
import { Icon } from './Icon';
import { laneEffortLabel, laneModelLabel } from './LaneModel';
import { AGENT_META, getModelDisplayLabel } from './ModelEffortPicker';

/** What a block is set to, for its closed state. Commands are for the settings and the code view. */
export function summary(b: PipelineBlock): string {
  const agent = b.agent && { same: '当前对话', claude: 'Claude', codex: 'Codex' }[b.agent];
  return [
    b.kind === 'develop' || b.kind === 'review' ? agent : null,
    b.model ? (b.model === 'same' ? '和对话用同一个模型' : `${b.kind === 'discuss' ? 'Claude ' : ''}用 ${laneModelLabel(b.model)}`) : null, b.effort ? `强度${laneEffortLabel(b.effort)}` : null,
    b.kind === 'custom' ? (b.command ? null : '还没有命令') : b.command ? '用单独设的命令' : null,
    b.kind === 'discuss' ? `Codex ${b.codexModel ? `用 ${getModelDisplayLabel('codex', b.codexModel)}${b.codexEffort ? ` ${laneEffortLabel(b.codexEffort)}` : ''}` : '用它自己的设置'} · 最多 ${b.rounds ?? DEFAULT_ROUNDS} 轮 · ${b.ask === false ? '讨论完直接做' : '计划先给你看'}` : null,
    b.labels?.length ? `标签 ${b.labels.join('、')}` : null,
    b.paths?.length ? `改到 ${b.paths.join('、')} 才跑` : null,
    b.retry ? `先自动重跑 ${b.retry} 次` : null,
    b.onFail === 'continue' ? '没通过也不拦' : b.onFail === 'stop' && b.kind !== 'custom' ? '没通过就停下叫我' : b.onFail === 'fix_once' && (b.fixes || b.kind === 'custom') ? `没通过就发回去修，最多 ${b.fixes ?? 1} 次` : null,
    b.timeoutMin ? `最长 ${b.timeoutMin} 分钟` : null, b.prompt ? `要求：${b.prompt}` : null,
  ].filter(Boolean).join(' · ') || BLOCK_INFO[b.kind].hint;
}

const ENGINE_KEY = 'relay_pipeline_engine';
/** '' follows what the project was last worked on with. */
function useEngine(): [AgentCli | '', (next: AgentCli | '') => void] {
  const [engine, setEngine] = useState<AgentCli | ''>(() => { try { const x = localStorage.getItem(ENGINE_KEY) as AgentCli; return FLOW_AGENTS.includes(x) ? x : ''; } catch { return ''; } });
  return [engine, next => { setEngine(next); try { localStorage.setItem(ENGINE_KEY, next); } catch { /* not kept */ } }];
}

/** Say in a sentence what should be different. The answer waits to be agreed to. */
export function AssistBar({ project, request, placeholder, label = '让 AI 改', empty = false, inChat = false, autoFocus = false, disabled, onSent }: {
  project: Project; request: Omit<PipelineAssistRequest, 'text' | 'agent_cli'>; placeholder: string; label?: string;
  /** May be sent without a word. */
  empty?: boolean;
  /** Asked in the chat on screen, so there is no engine to pick. */
  inChat?: boolean; autoFocus?: boolean; disabled?: string | null; onSent?: () => void;
}) {
  const { showToast } = useRelay();
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [engine, setEngine] = useEngine();
  const ready = !busy && !disabled && (empty || text.trim().length > 0);
  async function send() {
    if (!ready) return;
    setBusy(true);
    try {
      await assistPipeline(project.id, { ...request, text: text.trim(), ...(engine && !inChat ? { agent_cli: engine } : {}) });
      setText('');
      showToast('AI 正在处理，好了会提醒你，你同意才生效');
      onSent?.();
    } catch (err) { showToast(errorText(err)); } finally { setBusy(false); }
  }
  return <div className="assist row">
    <Icon name="WandSparkles" size={15} className="blue" />
    <input type="text" value={text} placeholder={placeholder} aria-label={placeholder} autoFocus={autoFocus} maxLength={2000} onChange={e => setText(e.target.value)}
      onKeyDown={e => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); void send(); } }} />
    {!inChat && <select value={engine} aria-label="用哪个引擎" title="用哪个引擎来改" onChange={e => setEngine(e.target.value as AgentCli | '')}>
      <option value="">跟随项目</option>{FLOW_AGENTS.map(x => <option key={x} value={x}>{AGENT_META[x].shortLabel}</option>)}
    </select>}
    <button type="button" className="btn" disabled={!ready} title={disabled ?? '会花一次 token'} onClick={() => void send()}>{busy ? '发送中…' : label}</button>
  </div>;
}

/** An answer is being written in a chat. */
export function Asking({ sessionId }: { sessionId: string }) {
  const { selectSession, sessions } = useRelay();
  const waits = sessions.find(s => s.id === sessionId)?.status === 'needs_you';
  return <div className="notice row"><Icon name={waits ? 'CircleAlert' : 'LoaderCircle'} size={15} className={waits ? 'orange' : 'spin'} />
    <span className="grow">{waits ? 'AI 停下来在等你回答' : 'AI 正在处理流水线，好了会放在这里等你同意'}</span>
    <button type="button" className="btn tiny" onClick={() => selectSession(sessionId, true)}>{waits ? '去回答' : '看过程'}</button></div>;
}

const FIELD: Record<string, string> = { on: '开关', name: '名字', command: '命令', agent: '谁来做', model: '模型', effort: '推理强度', onFail: '没通过时', fixes: '修几次', retry: '重跑次数', timeoutMin: '最长时间', paths: '什么时候跑', prompt: '额外要求', labels: '标签' };
const MARK = { added: '＋ 新增', removed: '－ 删掉', changed: '改了', same: '' } as const;

function Change({ change }: { change: BlockChange }) {
  const { block, before, how } = change;
  return <li className={`pipe-change is-${how} ${block.on ? '' : 'is-off'}`}>
    <div className="row"><b>{blockLabel(block)}</b>{MARK[how] && <span className={`tag ${how === 'added' ? 'green' : how === 'removed' ? 'red' : 'orange'}`}>{MARK[how]}</span>}{!block.on && <span className="tag">关着</span>}</div>
    {before ? <><span className="small"><s>{summary(before)}</s></span><span className="small">{summary(block)}（{changedFields(before, block).map(x => FIELD[x]).join('、')}）</span></>
      : how !== 'same' && <span className="small">{summary(block)}</span>}
    {how !== 'same' && how !== 'removed' && block.command && <code className="mono">{block.command}</code>}
  </li>;
}

/** Both columns with what is added, taken out and changed; without an earlier version just the steps. */
export function PipelineChanges({ before, after }: { before: (PipelineDraft & { plan?: PlanCell[] }) | null; after: PipelineDraft & { plan?: PlanCell[] } }) {
  const column = (key: 'lane' | 'train', title: string) => {
    const list = before ? diffBlocks(before[key], after[key]) : after[key].map((block): BlockChange => ({ how: 'same', block }));
    return <div><h4>{title}</h4>{list.length ? <ol>{list.map((x, i) => before ? <Change key={i} change={x} />
      : <li key={i} className={`pipe-change ${x.block.on ? '' : 'is-off'}`}><div className="row"><b>{blockLabel(x.block)}</b>{(x.block.kind === 'develop' || x.block.kind === 'review') && <span className="tag orange">花 token</span>}</div>
        <span className="small">{summary(x.block)}</span></li>)}</ol> : <p className="small">没有步骤</p>}</div>;
  };
  const plan = after.plan && (before ? diffPlan(before.plan ?? [], after.plan) : after.plan.map(c => ({ how: 'same' as const, label: '', text: planText(c), before: undefined })));
  return <div className="pipe-changes">
    {plan && <div className="pb-plan-changes"><h4>拆需求前</h4>{plan.length ? <ol>{plan.map((x, i) => <li key={i} className={`pipe-change is-${x.how}`}>
      {MARK[x.how] && <span className="row"><span className={`tag ${x.how === 'added' ? 'green' : x.how === 'removed' ? 'red' : 'orange'}`}>{MARK[x.how]}</span></span>}
      {x.before && <span className="small"><s>{x.before}</s></span>}<span>{x.text}</span></li>)}</ol> : <p className="small">没有步骤</p>}</div>}
    {column('lane', '每条 lane')}{column('train', '整趟班车')}</div>;
}

/** What the model made, to be taken or left. */
export function ProposalCard({ need, onDone }: { need: NeedsYouItem; onDone?: (pipelineId: string | null) => void }) {
  const { resolveNeedsYou, selectSession, sessions, showToast, putProject } = useRelay();
  const proposal = need.payload.proposal as PipelineProposal;
  const projectId = String(need.payload.projectId);
  const [picked, setPicked] = useState(() => Math.min(1, proposal.pipelines.length - 1));
  const [keepAll, setKeepAll] = useState(true);
  const [withCommands, setWithCommands] = useState(true);
  const [busy, setBusy] = useState(false);
  const chosen = proposal.pipelines[picked];
  const commands = COMMAND_KEYS.filter(k => proposal.commands[k]);
  async function run(work: () => Promise<unknown>) { setBusy(true); try { await work(); } catch (err) { showToast(errorText(err)); } finally { setBusy(false); } }
  const take = () => run(async () => {
    const res = await applyPipelines(projectId, need.id, { ...(proposal.base ? {} : { keep: keepAll ? proposal.pipelines.map((_, i) => i) : [], use: picked }), commands: withCommands });
    putProject(res.project);
    showToast(proposal.base ? '改好了' : `本项目改用「${chosen.name}」`);
    onDone?.(res.pipeline_id);
  });
  return <div className="need proposal">
    {!proposal.base && <div className="proposal-picks" role="group" aria-label="选一条">{proposal.pipelines.map((p, i) => <button key={i} type="button" aria-pressed={i === picked} onClick={() => setPicked(i)}>
      <b>{p.name}</b><span className="small">{p.why}</span></button>)}</div>}
    {proposal.base && chosen.why && <p>{chosen.why}</p>}
    <PipelineChanges before={proposal.before} after={chosen} />
    {proposal.notes.length > 0 && <ul className="cautions">{proposal.notes.map(x => <li key={x} className="dim"><Icon name="Info" size={13} /><span>{x}</span></li>)}</ul>}
    {commands.length > 0 && <div className="proposal-commands"><label className="option"><input type="checkbox" checked={withCommands} onChange={e => setWithCommands(e.target.checked)} /><span>同时更新本项目的命令（{commands.map(k => COMMAND_LABEL[k]).join('、')}）</span></label>
      <details><summary>看命令</summary><dl className="facts">{commands.map(k => <div key={k} className="contents"><dt>{COMMAND_LABEL[k]}</dt><dd className="mono">{proposal.commands[k]}</dd></div>)}</dl></details></div>}
    {!proposal.base && proposal.pipelines.length > 1 && <label className="option"><input type="checkbox" checked={keepAll} onChange={e => setKeepAll(e.target.checked)} /><span>其他几条也留着，以后可以换</span></label>}
    <div className="row wrap">
      <button type="button" className="btn primary" disabled={busy} onClick={() => void take()}>{proposal.base ? '同意，改成这样' : `用「${chosen.name}」`}</button>
      <button type="button" className="btn" disabled={busy} onClick={() => void run(() => resolveNeedsYou(need.id, { decision: 'dismiss' }, 'dismissed'))}>不要</button>
      {sessions.some(s => s.id === need.session_id) && <button type="button" className="btn" onClick={() => selectSession(need.session_id, true)}>打开对话，再说两句</button>}
    </div>
  </div>;
}

const TRIAL = { waiting: ['Circle', 'todo', '等着'], running: ['LoaderCircle', 'spin', '正在跑'], passed: ['CircleCheck', 'green', '通过'], failed: ['CircleX', 'red', '没通过'], skipped: ['Ban', 'dim', '没有跑'] } as const;

/** The commands of this pipeline on the code as it is now, so that an old failure is not taken for a new one. */
export function TrialPanel({ project, draft, extras, onStarted }: { project: Project; draft: PipelineDraft; extras: PipelineExtras | null; onStarted: () => void }) {
  const { openSettings, showToast } = useRelay();
  const on = [...draft.lane, ...draft.train].filter(b => b.on);
  const checks = on.some(b => b.kind === 'check');
  const own = (['lintCmd', 'typecheckCmd', 'testCmd'] as const).flatMap(k => (checks && project.config[k]?.trim() ? [{ command: project.config[k]!.trim(), label: COMMAND_LABEL[k] }] : []));
  const all = [...own, ...on.flatMap(b => ((b.kind === 'custom' || b.kind === 'check') && b.command?.trim() ? [{ command: b.command.trim(), label: blockLabel(b) }] : []))]
    .filter((x, i, list) => list.findIndex(y => y.command === x.command) === i);
  const trial = extras?.trial;
  const live = trial?.running;
  const stateOf = (command: string) => (live && trial.steps.find(x => x.command === command)) || null;
  const start = async () => { try { await startTrial(project.id, all); onStarted(); } catch (err) { showToast(errorText(err)); } };
  return <section className="home-section trial"><h3>会跑哪些检查<span className="push" />
    {all.length > 0 && <button type="button" className="btn tiny" disabled={live} title="在单独的目录里，用主干现在的代码跑一遍，不花 token" onClick={() => void start()}><Icon name="Play" size={12} />{live ? '试跑中…' : '试跑一遍'}</button>}</h3>
    {checks && !own.length && <p className="small orange">本项目还没有检查命令，「检查」不会真的检查。让 AI 生成，或<button type="button" className="textbtn" onClick={() => openSettings('project')}>自己填</button></p>}
    <ul className="plainlist">{all.map(x => {
      const now = stateOf(x.command); const old = extras?.tried[x.command];
      const state = now?.state ?? (old ? (old.ok ? 'passed' : 'failed') : null);
      const [icon, tone, text] = state ? TRIAL[state] : ['CircleDashed', 'dim', riskyCommand(x.command) ? '不试跑' : '没试过'] as const;
      const seconds = now ? now.seconds : old?.seconds;
      const tail = now ? now.tail : old?.tail;
      return <li key={x.command}><div className="row"><Icon name={icon} size={15} className={tone} /><b>{x.label}</b><code className="mono cut" title={x.command}>{x.command}</code>
        <span className="small push">{text}{seconds ? ` · ${seconds} 秒` : ''}</span></div>
        {state === 'failed' && <details><summary className="small orange">还没改代码就不通过，先看看原因</summary><pre className="need-tail">{tail}</pre></details>}</li>;
    })}</ul>
    {trial?.problem && !live && <p className="small red">试跑没能进行：{trial.problem}</p>}
  </section>;
}
