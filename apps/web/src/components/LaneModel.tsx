import { DEFAULT_LANE_HELPER, isLaneEffort, isLaneModel, laneChoice, laneHelper, type LaneEffort, type LaneModelChoice, type LaneModelSettings, type PipelineBlock, type Project, type Session } from '@relay/shared';
import { useRelay } from '../store/RelayContext';
import { Icon } from './Icon';
import { getEffortLabel, getModelDisplayLabel, ModelEffortPicker } from './ModelEffortPicker';

/** With its version: "Opus 5.6". */
export const laneModelLabel = (model: LaneModelChoice): string => (model === 'same' ? '和主对话一样' : getModelDisplayLabel('claude', model));
export const laneEffortLabel = (effort: LaneEffort): string => getEffortLabel(effort);

const SAME = { id: 'same', label: '和主对话一样', description: '主对话换模型，它也跟着换', effortNote: '推理强度也和主对话一样。选一个具体模型就能单独调' };

/** The same picker as for a chat. `unset` is there where leaving it open means something else than the default. */
function LanePicker({ model, effort, onChange, unset, hostId, text, title, compact }: LaneModelSettings & {
  onChange: (patch: LaneModelSettings) => void; unset?: string; hostId?: string | null; text?: string; title?: string; compact?: boolean;
}) {
  const { showToast } = useRelay();
  const own = model ?? (unset ? '' : DEFAULT_LANE_HELPER.model);
  const level = effort ?? DEFAULT_LANE_HELPER.effort;
  return <ModelEffortPicker plain agents={['claude']} hostId={hostId ?? null} compact={compact} fullWidth={!compact} align="down" triggerText={text} title={title}
    extras={[...(unset ? [{ id: '', label: unset, effortNote: '推理强度也用项目设置里的。选一个具体模型就能单独调' }] : []), SAME]}
    value={{ agentCli: 'claude', model: own, effort: level, fastMode: false }}
    onChange={next => {
      if (!next.model) onChange({ model: undefined, effort: undefined });
      else if (isLaneModel(next.model)) onChange({ model: next.model, effort: next.model === 'same' ? undefined : next.effort as LaneEffort });
      else showToast('这里只能填 Claude 的模型，名字以 claude- 开头');
    }} />;
}

export function LaneModelFields(props: LaneModelSettings & { onChange: (patch: LaneModelSettings) => void; unset?: string; hostId?: string | null; label?: string }) {
  return <div className="field">{props.label ?? '写代码用哪个模型'}<LanePicker {...props} /></div>;
}

/** Codex's side of a discussion; left open it is whatever Codex itself is set to. */
export function CodexModelFields({ model, effort, onChange, hostId }: { model?: string; effort?: LaneEffort; onChange: (patch: { codexModel?: string; codexEffort?: LaneEffort }) => void; hostId?: string | null }) {
  return <div className="field">Codex 一方用哪个模型<ModelEffortPicker plain fullWidth align="down" agents={['codex']} hostId={hostId ?? null}
    extras={[{ id: '', label: '用 Codex 自己的设置', effortNote: '推理强度也用 Codex 自己的。选一个具体模型就能单独调' }]}
    value={{ agentCli: 'codex', model: model ?? '', effort: effort ?? 'high', fastMode: false }}
    onChange={next => onChange(next.model ? { codexModel: next.model, codexEffort: isLaneEffort(next.effort) ? next.effort : undefined } : { codexModel: undefined, codexEffort: undefined })} /></div>;
}

/** What builds the lanes of this chat, and the place to change it without leaving the chat. */
export function LaneModelButton({ session, project, block }: { session: Session; project: Project; block?: PipelineBlock }) {
  const { updateProject, openSettings } = useRelay();
  if ((session.agent_cli ?? 'claude') !== 'claude' || block?.agent === 'codex') return null;
  const now = laneChoice(block, project.config);
  const used = laneHelper(block, project.config, session);
  const text = `写代码：${used ? laneModelLabel(used.model) : '和主对话一样'}`;
  if (now.from === 'step') return <button type="button" className="textbtn" title="这条流水线的「开发」里单独设了模型，点开去改" onClick={() => openSettings('pipelines')}>
    <Icon name="Bot" size={14} />{text}{used && ` · ${laneEffortLabel(used.effort)}`}</button>;
  return <LanePicker compact text={text} title="这个项目的需求由哪个模型来写。主对话的模型不变；改了以后，从下一批需求开始算" hostId={project.remote_host_id}
    model={used ? now.model : 'same'} effort={now.effort}
    onChange={patch => void updateProject(project.id, { config: { ...project.config, laneModel: patch.model, laneEffort: patch.effort ?? now.effort } })} />;
}
