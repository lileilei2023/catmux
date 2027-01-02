import { useEffect, useState } from 'react';
import { BLOCK_INFO, FLOW_AGENTS, blockLabel, discussStep, pipelineIdForTemplate, type HomeEntry, type Pipeline, type Session, type Stage } from '@relay/shared';
import { ignoreQuota, listPipelines } from '../api/flowApi';
import { errorText } from '../api/request';
import { useRelay } from '../store/RelayContext';
import { formatDuration } from '../utils/format';
import { isLive } from '../utils/timeline';
import { useNow } from '../utils/useNow';
import { Icon } from './Icon';
import { BatchProgress, batchesOfChat, useBatches } from './pipeline/BatchProgress';
import { NewerPipelines } from './NewerPipeline';
import { LaneModelButton } from './LaneModel';
import { AssistBar } from './PipelineAssist';
import { entriesOfChat } from './ProgressPanel';
import { runLoad, runModel } from './RunView';
import { Stages } from './Stages';
import { SwitchPipeline } from './SwitchPipeline';

const ROWS = 3;
const FOLD_KEY = 'relay_flow_folded';

/** The step a lane stands on: the one that runs, or else the next. */
export const currentStage = (stages: Stage[]): Stage | undefined =>
  stages.find(x => x.state === 'running' || x.state === 'waiting') ?? stages.find(x => x.state === 'failed' || x.state === 'interrupted' || x.state === 'todo');

/** One row for each lane, however many requirements it carries. */
export function laneRows(entries: HomeEntry[]): HomeEntry[][] {
  const lanes = new Map<string, HomeEntry[]>();
  for (const e of entries) if (e.stages?.length) { const key = e.item.task_id ?? e.item.id; lanes.set(key, [...lanes.get(key) ?? [], e]); }
  return [...lanes.values()];
}

/** Why it stopped is on the card in the chat; here one line has to do. */
export const stepText = (e: HomeEntry): string => (e.item.status === 'blocked' && e.needs_you.length ? '停下了，等你处理' : e.step);

function Lane({ entries, folded, usual }: { entries: HomeEntry[]; folded: boolean; usual?: string }) {
  const { openItem, reloadHome, runs, showRun, showToast } = useRelay();
  const first = entries.find(e => e.group === 'needs_you') ?? entries[0];
  const stages = first.stages!;
  const at = currentStage(stages);
  const counting = Boolean(at?.started_at && !at.ended_at);
  const now = useNow(1000, counting);
  const { hold } = first;
  // Who is building it: the one at work, or else the last that was.
  const maker = Object.values(runs).filter(r => r.task_id && r.task_id === first.item.task_id && r.kind !== 'block' && r.model)
    .sort((a, b) => Number(isLive(b)) - Number(isLive(a)) || b.started_at - a.started_at)[0];
  return <div className={`flow-lane ${first.group === 'needs_you' ? 'is-stuck' : ''}`}>
    <button type="button" className="flow-now" title={entries.map(e => `#${e.item.number} ${e.item.title}`).join('\n')} onClick={() => openItem(first.item.id)}>
      <span className="item-no">{entries.map(e => `#${e.item.number}`).slice(0, 3).join(' ')}{entries.length > 3 && ' …'}</span>
      <b className="cut">{stepText(first)}</b>
      {counting && !hold && <span className="small">{formatDuration(now - at!.started_at!)}</span>}
      {folded && <span className="small">第 {stages.indexOf(at ?? stages[0]) + 1}/{stages.length} 步</span>}
    </button>
    {first.pipeline && first.item.task_id && (first.item.status === 'doing' && !first.needs_you.length
      ? <SwitchPipeline taskIds={[first.item.task_id]} projectId={first.item.project_id} currentId={first.pipeline.id} primary={false} live={first.pipeline.name} onDone={() => void reloadHome()} />
      : first.pipeline.name !== usual && <span className="small" title="这一组单独选的流水线">{first.pipeline.name}</span>)}
    {hold && <button type="button" className="btn tiny" onClick={async () => { try { await ignoreQuota(first.item.project_id); await reloadHome(); } catch (err) { showToast(errorText(err)); } }}>不等了，现在继续</button>}
    {maker && <button type="button" className="flow-maker" title="看这个子任务的过程，也可以直接跟它说话" onClick={() => showRun(maker.id)}>{[runModel(maker), ...runLoad(maker)].join(' · ')}</button>}
    {!folded && <Stages stages={stages} small />}
  </div>;
}

/** Which pipeline this chat's work goes through, and where it stands right now. */
export function FlowDock({ session }: { session: Session }) {
  const { home, projects, pipelinesVersion, openSettings, inspectorHidden, inspectorTab, setInspectorHidden, setInspectorTab } = useRelay();
  const project = projects.find(p => p.id === session.project_id);
  const [pipeline, setPipeline] = useState<Pipeline | null>(null);
  const [asking, setAsking] = useState(false);
  const [folded, setFolded] = useState(() => { try { return localStorage.getItem(FOLD_KEY) === '1'; } catch { return false; } });
  const wanted = project?.pipeline_id ?? null; const fallback = project && pipelineIdForTemplate(project.workflow_template);
  useEffect(() => {
    let stale = false;
    listPipelines(session.project_id).then(list => { if (!stale) setPipeline(list.find(p => p.id === wanted) ?? list.find(p => p.id === fallback) ?? null); }, () => {});
    return () => { stale = true; };
  }, [session.project_id, wanted, fallback, pipelinesVersion]);

  const batches = batchesOfChat(useBatches({ sessionId: session.id }));
  const entries = entriesOfChat(home, session);
  const open = entries.filter(e => e.group !== 'done');
  const rows = laneRows(open);
  if (!project || (!pipeline && !open.length && !batches.length)) return null;
  const shown = !inspectorHidden && inspectorTab === 'progress';
  // Only a Claude chat can lead the two sides.
  const talks = (session.agent_cli ?? 'claude') === 'claude';
  const steps = pipeline ? [...pipeline.lane.filter(b => b.on && (talks || b.kind !== 'discuss')).map(b => ({ b, train: false })), ...pipeline.train.filter(b => b.on).map(b => ({ b, train: true }))] : [];
  const canAsk = pipeline && FLOW_AGENTS.includes(session.agent_cli ?? 'claude') && !session.archived;
  const fold = () => { setFolded(!folded); try { localStorage.setItem(FOLD_KEY, folded ? '0' : '1'); } catch { /* not kept */ } };
  return <section className="flowbar" aria-label="流水线">
    <div className="row flowbar-head">
      <button type="button" className="icon" aria-label={folded ? '展开流水线' : '收起流水线'} aria-expanded={!folded} onClick={fold}><Icon name={folded ? 'ChevronRight' : 'ChevronDown'} size={14} /></button>
      <button type="button" className="textbtn flowbar-name" title="看这条流水线怎么设的" onClick={() => openSettings('pipelines')}><Icon name="Workflow" size={14} /><span className="cut">{pipeline?.name ?? '流水线'}</span></button>
      {!rows.length && !folded && <span className="flow-plan" title={steps.map(({ b }) => `${blockLabel(b)}：${BLOCK_INFO[b.kind].hint}`).join('\n')}>
        {steps.map(({ b, train }, i) => <span key={i} className={train && !steps[i - 1]?.train ? 'starts-train' : ''}>{blockLabel(b)}</span>)}</span>}
      {!rows.length && folded && <span className="small">{steps.length} 步</span>}
      {!talks && discussStep(pipeline) && <span className="small" title="讨论要由 Claude 对话来主持">这个对话不讨论计划</span>}
      <span className="push" />
      {pipeline && !session.archived && <LaneModelButton session={session} project={project} block={pipeline.lane.find(b => b.kind === 'develop' && b.on)} />}
      {canAsk && <button type="button" className="textbtn" aria-expanded={asking} title="在这个对话里改流水线，AI 知道刚才做了什么" onClick={() => setAsking(!asking)}>改流程</button>}
      {entries.length > 0 && <button type="button" className="textbtn" aria-label="在右侧查看进展" aria-expanded={shown} onClick={() => { setInspectorTab('progress'); setInspectorHidden(false); }}>
        {entries.length} 项需求{entries.length > open.length && `，完成 ${entries.length - open.length}`}</button>}
    </div>
    <NewerPipelines entries={open} />
    {batches.length > 0 && <div className="batch-list">{batches.map(batch => <BatchProgress key={batch.id} batch={batch} folded={folded} />)}</div>}
    {asking && canAsk && <AssistBar project={project} request={{ pipeline_id: pipeline.id, session_id: session.id }} inChat autoFocus placeholder="例如：以后改接口都要跑刚才那个测试" onSent={() => setAsking(false)} />}
    {rows.slice(0, folded ? 1 : ROWS).map(list => <Lane key={list[0].item.task_id ?? list[0].item.id} entries={list} folded={folded} usual={pipeline?.name} />)}
    {rows.length > (folded ? 1 : ROWS) && <button type="button" className="textbtn flow-more" onClick={() => { setInspectorTab('progress'); setInspectorHidden(false); }}>还有 {rows.length - (folded ? 1 : ROWS)} 组在走</button>}
    {!rows.length && open.length > 0 && <p className="small flow-more cut">{stepText(open[0])}</p>}
  </section>;
}
