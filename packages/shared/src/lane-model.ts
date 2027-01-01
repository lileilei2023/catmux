// Which model builds a lane of a Claude chat. The chat keeps its own model and with it its cache: a lane is
// built by a subagent, which has a context of its own anyway.

import type { AgentCli, EffortLevel, ProjectConfig } from './types.js';

export const LANE_MODELS = ['haiku', 'sonnet', 'opus', 'fable'] as const;
export type LaneModel = (typeof LANE_MODELS)[number];
/** same: the chat's own. */
export type LaneModelChoice = LaneModel | 'same';
export type LaneEffort = Exclude<EffortLevel, 'default'>;
export const LANE_EFFORTS: readonly LaneEffort[] = ['low', 'medium', 'high', 'xhigh', 'max'];

export interface LaneHelper { model: LaneModel; effort: LaneEffort }
export const DEFAULT_LANE_HELPER: LaneHelper = { model: 'sonnet', effort: 'medium' };

export const isLaneModel = (x: unknown): x is LaneModelChoice => x === 'same' || (LANE_MODELS as readonly unknown[]).includes(x);
export const isLaneEffort = (x: unknown): x is LaneEffort => (LANE_EFFORTS as readonly unknown[]).includes(x);

export interface LaneModelSettings { model?: LaneModelChoice; effort?: LaneEffort }

/** What is set for a project: the step of its pipeline says it, or else the project, or else the default. */
export function laneChoice(block: LaneModelSettings | undefined, config: Pick<ProjectConfig, 'laneModel' | 'laneEffort'>): { model: LaneModelChoice; effort: LaneEffort; from: 'step' | 'project' | 'default' } {
  const own = block?.model ?? config.laneModel;
  return { model: own ?? DEFAULT_LANE_HELPER.model, effort: block?.effort ?? config.laneEffort ?? DEFAULT_LANE_HELPER.effort, from: block?.model || block?.effort ? 'step' : own || config.laneEffort ? 'project' : 'default' };
}

/** null: the lane is built with the chat's own model. Nobody is given a dearer one than the chat's without having asked. */
export function laneHelper(block: LaneModelSettings | undefined, config: Pick<ProjectConfig, 'laneModel' | 'laneEffort'>, chat: { agent_cli?: AgentCli | null; model?: string | null } | null): LaneHelper | null {
  if (!chat || (chat.agent_cli ?? 'claude') !== 'claude') return null;
  const { model, effort, from } = laneChoice(block, config);
  if (model === 'same') return null;
  const main = LANE_MODELS.findIndex((x) => chat.model?.toLowerCase().includes(x));
  if (from === 'default' && main >= 0 && main <= LANE_MODELS.indexOf(model)) return null;
  return { model, effort };
}
