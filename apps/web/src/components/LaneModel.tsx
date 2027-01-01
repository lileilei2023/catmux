import { DEFAULT_LANE_HELPER, LANE_EFFORTS, LANE_MODELS, laneChoice, laneHelper, type LaneEffort, type LaneModelChoice, type LaneModelSettings, type PipelineBlock, type Project, type Session } from '@relay/shared';
import { useRelay } from '../store/RelayContext';
import { ContextMenu, useContextMenu } from './ContextMenu';
import { Icon } from './Icon';

export const LANE_MODEL_LABEL: Record<LaneModelChoice, string> = { same: '和主对话一样', haiku: 'Haiku', sonnet: 'Sonnet', opus: 'Opus', fable: 'Fable' };
export const LANE_EFFORT_LABEL: Record<LaneEffort, string> = { low: '低', medium: '中', high: '高', xhigh: '很高', max: '最高' };
const CHOICES: LaneModelChoice[] = [...LANE_MODELS, 'same'];

/** `unset` is there where leaving it open means something else than the default. */
export function LaneModelFields({ model, effort, onChange, unset }: LaneModelSettings & { onChange: (patch: LaneModelSettings) => void; unset?: string }) {
  const own = model ?? (unset ? '' : DEFAULT_LANE_HELPER.model);
  return <div className="grid">
    <label className="field">写代码用哪个模型
      <select value={own} onChange={e => onChange({ model: (e.target.value || undefined) as LaneModelChoice | undefined, ...(e.target.value ? {} : { effort: undefined }) })}>
        {unset && <option value="">{unset}</option>}{CHOICES.map(x => <option key={x} value={x}>{LANE_MODEL_LABEL[x]}</option>)}
      </select></label>
    {own !== '' && own !== 'same' && <label className="field">推理强度
      <select value={effort ?? (unset ? '' : DEFAULT_LANE_HELPER.effort)} onChange={e => onChange({ effort: (e.target.value || undefined) as LaneEffort | undefined })}>
        {unset && <option value="">{unset}</option>}{LANE_EFFORTS.map(x => <option key={x} value={x}>{LANE_EFFORT_LABEL[x]}</option>)}
      </select></label>}
  </div>;
}

/** What builds the lanes of this chat, and the place to change it without leaving the chat. */
export function LaneModelButton({ session, project, block }: { session: Session; project: Project; block?: PipelineBlock }) {
  const { updateProject, openSettings } = useRelay();
  const { menu, openMenuAt, closeMenu } = useContextMenu();
  if ((session.agent_cli ?? 'claude') !== 'claude' || block?.agent === 'codex') return null;
  const now = laneChoice(block, project.config);
  const used = laneHelper(block, project.config, session);
  const set = (patch: Partial<Project['config']>) => void updateProject(project.id, { config: { ...project.config, ...patch } });
  return <>
    <button type="button" className="textbtn" aria-haspopup="menu" title="这个项目的需求由哪个模型来写。主对话的模型不变；改了以后，从下一批需求开始算" onClick={e => {
      const at = e.currentTarget.getBoundingClientRect();
      openMenuAt(at.left, at.bottom + 4, now.from === 'step' ? [
        { type: 'label', label: '这条流水线的「开发」里单独设了模型' },
        { id: 'edit', label: '去流水线里改', icon: 'Workflow', onSelect: () => openSettings('pipelines') },
      ] : [
        { type: 'label', label: '写代码用哪个模型' },
        ...CHOICES.map(x => ({ id: x, label: LANE_MODEL_LABEL[x], checked: now.model === x, onSelect: () => set({ laneModel: x, laneEffort: now.effort }) })),
        ...(now.model === 'same' ? [] : [{ type: 'separator' as const }, { type: 'label' as const, label: '推理强度' },
          ...LANE_EFFORTS.map(x => ({ id: `effort-${x}`, label: LANE_EFFORT_LABEL[x], checked: now.effort === x, onSelect: () => set({ laneModel: now.model, laneEffort: x }) }))]),
      ]);
    }}><Icon name="Bot" size={14} />{used ? `写代码：${LANE_MODEL_LABEL[used.model]} · ${LANE_EFFORT_LABEL[used.effort]}` : '写代码：和主对话一样'}</button>
    <ContextMenu menu={menu} onClose={closeMenu} />
  </>;
}
