// Which model builds a lane of a Claude chat. The chat keeps its own model and with it its cache: a lane is
// built by a subagent, which has a context of its own anyway.

import { AGENT_MODEL_CATALOG, type AgentCli, type EffortLevel, type ProjectConfig } from './types.js';

export const LANE_MODELS = ['haiku', 'sonnet', 'opus', 'fable'] as const;
export type LaneModel = (typeof LANE_MODELS)[number];
/** same: the chat's own. A family name is its newest model; a full name is exactly that one. */
export type LaneModelChoice = LaneModel | 'same' | `claude-${string}`;
export type LaneEffort = Exclude<EffortLevel, 'default'>;
export const LANE_EFFORTS: readonly LaneEffort[] = ['low', 'medium', 'high', 'xhigh', 'max'];

export interface LaneHelper {
  model: LaneModel | `claude-${string}`;
  effort: LaneEffort;
  /** Full name of the model, when the family name would get another version. */
  exact?: string;
}
export const DEFAULT_LANE_HELPER: LaneHelper = { model: 'sonnet', effort: 'medium' };

const isFamily = (x: unknown): x is LaneModel => (LANE_MODELS as readonly unknown[]).includes(x);
export const isLaneModel = (x: unknown): x is LaneModelChoice => x === 'same' || isFamily(x) || (typeof x === 'string' && x.length <= 80 && /^claude-[a-z0-9][a-z0-9.-]*(\[1m\])?$/.test(x));
/** The subagent type that runs on exactly this model; the executor gets a file for it. */
export const laneAgentName = (exact: string): string => `saidone-${exact.replace(/[^a-z0-9]+/g, '-').replace(/-$/, '')}`;
/** Only these: a helper that has them cannot change a file, however the chat itself is allowed to. */
export const READ_ONLY_TOOLS = ['Read', 'Grep', 'Glob'] as const;
/** Without a version it runs on the chat's own model. Never the name of a type that may write. */
export const readOnlyAgentName = (exact?: string): string => (exact ? `${laneAgentName(exact)}-readonly` : 'saidone-readonly');
const fullName = (model: string): string => AGENT_MODEL_CATALOG.find((m) => m.agent === 'claude' && m.id === model)?.fullId ?? model;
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
  const own = chat.model?.toLowerCase() ?? '';
  const main = LANE_MODELS.findIndex((x) => own.includes(x));
  if (from === 'default' && main >= 0 && main <= (LANE_MODELS as readonly string[]).indexOf(model)) return null;
  // Claude Code gives a subagent asked for by family name the chat's own version when the chat is of that family.
  const shifted = isFamily(model) && own.includes(model) && own !== model && own !== fullName(model);
  return { model, effort, ...(isFamily(model) && !shifted ? {} : { exact: fullName(model) }) };
}
