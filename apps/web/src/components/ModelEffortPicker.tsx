import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from 'react';
import { createPortal } from 'react-dom';
import {
  AGENT_MODEL_CATALOG,
  deviceModel,
  fitEffort,
  type AgentCli,
  type AgentModelOption,
  type AgentModels,
  type DeviceModels,
  type EffortLevel,
} from '@relay/shared';
import { useDeviceModels } from '../store/useDeviceModels';
import { modelName } from '../utils/runLog';
import { Icon } from './Icon';

export interface ModelEffortValue {
  agentCli: AgentCli;
  model: string;
  effort: EffortLevel;
  fastMode: boolean;
}

export const AGENT_ORDER: AgentCli[] = ['claude', 'codex', 'agy', 'custom'];

export const AGENT_META: Record<
  AgentCli,
  {
    label: string;
    shortLabel: string;
    defaultModel: string;
    placeholderBin: string;
    description: string;
  }
> = {
  claude: {
    label: 'Claude Code',
    shortLabel: 'Claude',
    defaultModel: 'opus',
    placeholderBin: 'claude',
    description: 'Anthropic Claude Code CLI',
  },
  codex: {
    label: 'Codex',
    shortLabel: 'Codex',
    defaultModel: 'gpt-6.3-astra',
    placeholderBin: 'codex',
    description: 'OpenAI Codex CLI',
  },
  agy: {
    label: 'Antigravity',
    shortLabel: 'AGY',
    defaultModel: 'gemini-4-neon',
    placeholderBin: 'agy',
    description: 'Google Antigravity CLI',
  },
  custom: {
    label: '自定义',
    shortLabel: '自定义',
    defaultModel: 'custom-default',
    placeholderBin: 'custom',
    description: '自定义 CLI 命令与模型',
  },
};

export const EFFORT_STEPS: Array<{ value: EffortLevel; label: string }> = [
  { value: 'default', label: '默认' },
  { value: 'low', label: '低' },
  { value: 'medium', label: '中' },
  { value: 'high', label: '高' },
  { value: 'xhigh', label: '极高' },
  { value: 'max', label: '最高' },
];

export function normalizeEffort(effort?: EffortLevel | null): EffortLevel {
  if (!effort) return 'default';
  return EFFORT_STEPS.some((s) => s.value === effort) ? effort : 'default';
}

export function getEffortLabel(effort?: EffortLevel | null): string {
  const norm = normalizeEffort(effort);
  return EFFORT_STEPS.find((s) => s.value === norm)?.label ?? '默认';
}

/** Codex has other models on every device: '' stands for the one set there. */
export function getDefaultModelForAgent(agent: AgentCli): string {
  if (agent === 'codex') return '';
  const first = AGENT_MODEL_CATALOG.find((m) => m.agent === agent);
  return first?.id ?? AGENT_META[agent]?.defaultModel ?? 'opus';
}

/** What the device can run, or the built-in list while nobody has asked it. */
export function modelsOn(device: DeviceModels | null, agent: AgentCli): AgentModels {
  return device?.agents.find((x) => x.agent === agent) ?? {
    agent, detected: false, models: AGENT_MODEL_CATALOG.filter((m) => m.agent === agent), current: null, current_effort: null, note: null,
  };
}

/** Keep an explicit choice visible even when it is missing, so it cannot silently launch another model. */
export function onDevice(value: ModelEffortValue, device: DeviceModels | null): ModelEffortValue {
  const list = modelsOn(device, value.agentCli);
  if (!list.detected || (!value.model && value.agentCli !== 'codex')) return value;
  const model = value.model ? deviceModel(list, value.model) ?? value.model : list.current ?? list.models[0]?.id ?? '';
  return { ...value, model, effort: fitEffort(value.effort, list.models.find(m => isModel(m, model))?.efforts) };
}

export function modelUnavailable(value: ModelEffortValue, device: DeviceModels | null): boolean {
  const list = modelsOn(device, value.agentCli);
  return Boolean(value.model && list.detected && !deviceModel(list, value.model) && !list.models.some(m => isModel(m, value.model)));
}

/** The steps to choose from: what the model takes, as far as the device said. */
export function effortSteps(efforts: EffortLevel[] | undefined, now: EffortLevel) {
  return EFFORT_STEPS.filter(({ value }) => value === 'default' || value === now || (efforts?.length ? efforts.includes(value) : value !== 'max'));
}

function isModel(option: AgentModelOption, modelId: string): boolean {
  return option.id === modelId || option.fullId === modelId;
}

export function getModelOption(
  agent?: AgentCli | null,
  modelId?: string | null,
): AgentModelOption | undefined {
  if (modelId) {
    const exact = AGENT_MODEL_CATALOG.find(
      (m) => isModel(m, modelId) && (!agent || m.agent === agent),
    );
    if (exact) return exact;
    const byIdOnly = AGENT_MODEL_CATALOG.find((m) => isModel(m, modelId));
    if (byIdOnly) return byIdOnly;
  }
  if (agent) {
    return AGENT_MODEL_CATALOG.find((m) => m.agent === agent);
  }
  return undefined;
}

/** "GPT-6-Sol" says no more than its id: written like the others then. */
export const optionLabel = (m: AgentModelOption) => (m.label.toLowerCase() === m.id.toLowerCase() ? modelName(m.id) : m.label);

export function getModelDisplayLabel(
  agent?: AgentCli | null,
  modelId?: string | null,
): string {
  const trimmed = modelId?.trim();
  if (!trimmed && agent === 'codex') return '默认模型';
  const opt = getModelOption(agent, trimmed);
  if (opt && (!trimmed || isModel(opt, trimmed))) {
    return opt.label;
  }
  if (trimmed) return modelName(trimmed);
  return opt?.label ?? AGENT_META[agent ?? 'claude'].label;
}

export function buildResumeCommand(
  agentCli: AgentCli | undefined,
  sessionId: string | null | undefined,
): { cmd: string; shortLabel: string } | null {
  if (!sessionId) return null;
  switch (agentCli) {
    case 'codex':
      return { cmd: `codex resume ${sessionId}`, shortLabel: 'codex resume' };
    case 'agy':
      return { cmd: `agy --resume ${sessionId}`, shortLabel: 'agy --resume' };
    case 'custom':
      return { cmd: `custom --resume ${sessionId}`, shortLabel: 'custom --resume' };
    case 'claude':
    default:
      return { cmd: `claude --resume ${sessionId}`, shortLabel: 'claude --resume' };
  }
}

export function AgentIcon({
  agent,
  size = 18,
  className = '',
}: {
  agent: AgentCli;
  size?: number;
  className?: string;
}) {
  const gradId = useId();

  switch (agent) {
    case 'claude':
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 24 24"
          fill="none"
          aria-hidden="true"
          className={`agent-svg claude-svg ${className}`.trim()}
        >
          <g stroke="#d97757" strokeWidth="2.15" strokeLinecap="round">
            <line x1="12" y1="2.8" x2="12" y2="9.2" />
            <line x1="12" y1="14.8" x2="12" y2="21.2" />
            <line x1="2.8" y1="12" x2="9.2" y2="12" />
            <line x1="14.8" y1="12" x2="21.2" y2="12" />
            <line x1="5.2" y1="5.2" x2="9.8" y2="9.8" />
            <line x1="14.2" y1="14.2" x2="18.8" y2="18.8" />
            <line x1="18.8" y1="5.2" x2="14.2" y2="9.8" />
            <line x1="9.8" y1="14.2" x2="5.2" y2="18.8" />
            <line x1="8.4" y1="3.4" x2="10.9" y2="9.4" />
            <line x1="13.1" y1="14.6" x2="15.6" y2="20.6" />
            <line x1="20.6" y1="8.4" x2="14.6" y2="10.9" />
            <line x1="9.4" y1="13.1" x2="3.4" y2="15.6" />
          </g>
          <circle cx="12" cy="12" r="2.2" fill="#d97757" />
        </svg>
      );

    case 'codex':
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 24 24"
          fill="none"
          aria-hidden="true"
          className={`agent-svg codex-svg ${className}`.trim()}
        >
          <path
            d="M19.8 9.9a4.75 4.75 0 0 0-.41-3.9 4.82 4.82 0 0 0-5.18-2.31A4.77 4.77 0 0 0 10.63 2a4.83 4.83 0 0 0-4.6 3.34 4.77 4.77 0 0 0-3.18 2.31 4.84 4.84 0 0 0 .59 5.66 4.75 4.75 0 0 0 .41 3.9 4.82 4.82 0 0 0 5.18 2.31A4.78 4.78 0 0 0 12.61 21a4.83 4.83 0 0 0 4.6-3.34 4.77 4.77 0 0 0 3.18-2.31 4.84 4.84 0 0 0-.59-5.45Z"
            stroke="#232220"
            strokeWidth="1.55"
            strokeLinejoin="round"
          />
          <path
            d="M9.6 8.3 14.4 5.5m0 0v5.6m0-5.6 3.5 2m-8.3.8v5.5m0-5.5L6.1 10.3m3.5 3.5 4.8 2.8m-4.8-2.8-3.5 2m8.3.8 3.5-2m-3.5 2V11.1m0 0-4.8-2.8"
            stroke="#232220"
            strokeWidth="1.45"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );

    case 'agy':
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 24 24"
          fill="none"
          aria-hidden="true"
          className={`agent-svg agy-svg ${className}`.trim()}
        >
          <defs>
            <linearGradient id={gradId} x1="4" y1="20" x2="19" y2="3" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#2f7cf6" />
              <stop offset="48%" stopColor="#5b5ef5" />
              <stop offset="78%" stopColor="#25b864" />
              <stop offset="100%" stopColor="#ef5b4c" />
            </linearGradient>
          </defs>
          <path
            d="M4.2 19.6c2.6-2.4 4.3-8.5 5.9-13.2.62-1.8 2.98-1.8 3.6 0 1.6 4.7 3.3 10.8 5.9 13.2.5.45-.08 1.25-.68.93-2.46-1.32-4.3-3.55-6.92-3.55s-4.46 2.23-6.92 3.55c-.6.32-1.18-.48-.68-.93Z"
            fill={`url(#${gradId})`}
          />
          <path
            d="M9.6 14.3c.72-1.6 1.56-2.4 2.4-2.4s1.68.8 2.4 2.4c-1.5-.38-3.3-.38-4.8 0Z"
            fill="#ffffff"
            fillOpacity="0.92"
          />
        </svg>
      );

    case 'custom':
    default:
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 24 24"
          fill="none"
          aria-hidden="true"
          className={`agent-svg custom-svg ${className}`.trim()}
        >
          <rect
            x="5.5"
            y="4"
            width="13"
            height="16"
            rx="2.6"
            stroke="#232220"
            strokeWidth="2.4"
          />
          <rect x="9.5" y="8" width="5" height="8" rx="1" fill="#9c9a92" />
        </svg>
      );
  }
}

export function AgentBadge({
  agentCli,
  model,
  effort,
  fastMode,
  compact = false,
  className = '',
}: {
  agentCli?: AgentCli | null;
  model?: string | null;
  effort?: EffortLevel | null;
  fastMode?: boolean | null;
  compact?: boolean;
  className?: string;
}) {
  const agent: AgentCli = agentCli ?? 'claude';
  const modelLabel = getModelDisplayLabel(agent, model);
  const normEffort = normalizeEffort(effort);
  const effortLabel = getEffortLabel(normEffort);

  return (
    <span
      className={`agent-badge ${compact ? 'compact' : ''} ${className}`.trim()}
      title={`${AGENT_META[agent].label} · ${modelLabel} · 推理力度 ${effortLabel}${fastMode ? ' · 快速模式' : ''}`}
    >
      <AgentIcon agent={agent} size={compact ? 14 : 15} />
      <span className="agent-badge-model cut">{modelLabel}</span>
      {normEffort !== 'default' && (
        <span className="agent-badge-effort">{effortLabel}</span>
      )}
      {fastMode && (
        <span className="agent-badge-fast">
          <Icon name="Zap" size={11} />
          {!compact && <span>快速</span>}
        </span>
      )}
    </span>
  );
}

export interface ModelEffortPickerProps {
  value: ModelEffortValue;
  onChange: (next: ModelEffortValue, explicitModel?: boolean) => void;
  agents?: readonly AgentCli[];
  /** Where it will run; null is the machine Relay is on. */
  hostId: string | null | undefined;
  align?: 'up' | 'down';
  compact?: boolean;
  fullWidth?: boolean;
  disabled?: boolean;
  triggerClassName?: string;
  /** Choices above the models that are not models, such as "the same as the chat". They take no effort. */
  extras?: Array<{ id: string; label: string; description?: string; /** Said where the effort would be. */ effortNote?: string }>;
  /** Only model and effort: no fast mode, and the effort is always said. */
  plain?: boolean;
  triggerText?: string;
  title?: string;
}

export function ModelEffortPicker({
  value,
  onChange,
  agents = AGENT_ORDER,
  hostId,
  align = 'down',
  compact = false,
  fullWidth = false,
  disabled = false,
  triggerClassName = '',
  extras = [],
  plain = false,
  triggerText,
  title,
}: ModelEffortPickerProps) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState('');
  const [showMore, setShowMore] = useState(false);
  const [manualId, setManualId] = useState('');
  const [activeTab, setActiveTab] = useState<AgentCli>(value.agentCli);
  const [coords, setCoords] = useState<{
    top?: number;
    bottom?: number;
    left: number;
    width: number;
  } | null>(null);

  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const moreRef = useRef<HTMLButtonElement | null>(null);

  const { device, busy: reading, reload } = useDeviceModels(hostId);
  const own = modelsOn(device, value.agentCli);
  const tab = modelsOn(device, activeTab);
  const all = useMemo(() => agents.flatMap((agent) => modelsOn(device, agent).models), [device, agents]);

  const normEffort = normalizeEffort(value.effort);
  const extra = extras.find((x) => x.id === value.model);
  const steps = plain ? EFFORT_STEPS.filter((x) => x.value !== 'default') : effortSteps(own.models.find((m) => isModel(m, value.model))?.efforts, normEffort);
  const effortIndex = Math.max(
    0,
    steps.findIndex((s) => s.value === normEffort),
  );
  const currentEffortLabel = steps[effortIndex]?.label ?? '默认';
  const currentModelLabel = extra?.label ?? getModelDisplayLabel(value.agentCli, value.model);

  useEffect(() => {
    if (open) {
      void reload();
      setActiveTab(value.agentCli);
      setSearch('');
      window.requestAnimationFrame(() => {
        searchInputRef.current?.focus();
      });
    }
  }, [open, value.agentCli, reload]);

  useEffect(() => {
    setShowMore(false);
    setManualId('');
  }, [open, activeTab]);

  useLayoutEffect(() => {
    // The entry moves to the top, so that what it opened is in view.
    if (showMore && listRef.current && moreRef.current) {
      listRef.current.scrollTop = moreRef.current.offsetTop - listRef.current.offsetTop;
    }
  }, [showMore]);

  const updatePosition = useCallback(() => {
    const el = triggerRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const popWidth = Math.min(410, vw - 24);
    const estHeight = 392;
    // Rather over its own button than out of the window.
    const lowest = Math.max(12, vh - 12 - estHeight);

    let left = rect.left;
    if (left + popWidth > vw - 12) {
      left = Math.max(12, rect.right - popWidth);
    }
    if (left < 12) left = 12;

    const spaceBelow = vh - rect.bottom - 12;
    const spaceAbove = rect.top - 12;
    const placeUp =
      align === 'up'
        ? spaceAbove >= estHeight || spaceAbove >= spaceBelow
        : spaceBelow < estHeight && spaceAbove > spaceBelow;

    if (placeUp) {
      setCoords({
        bottom: Math.min(vh - rect.top + 8, lowest),
        left,
        width: popWidth,
      });
    } else {
      setCoords({
        top: Math.min(rect.bottom + 8, lowest),
        left,
        width: popWidth,
      });
    }
  }, [align]);

  useLayoutEffect(() => {
    if (!open) return;
    updatePosition();
    const onReflow = () => updatePosition();
    window.addEventListener('resize', onReflow);
    window.addEventListener('scroll', onReflow, true);
    return () => {
      window.removeEventListener('resize', onReflow);
      window.removeEventListener('scroll', onReflow, true);
    };
  }, [open, updatePosition]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (triggerRef.current?.contains(target)) return;
      if (popoverRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKeyDown = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    document.addEventListener('mousedown', onPointerDown, true);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('mousedown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [open]);

  const trimmedQuery = search.trim();
  const isSearching = trimmedQuery.length > 0;

  const displayedModels = useMemo(() => {
    if (!isSearching) {
      return all.filter((m) => m.agent === activeTab && !m.more);
    }
    const q = trimmedQuery.toLowerCase();
    return all.filter((m) => {
      const meta = AGENT_META[m.agent];
      return (
        m.label.toLowerCase().includes(q) ||
        m.id.toLowerCase().includes(q) ||
        (m.fullId?.toLowerCase().includes(q) ?? false) ||
        (m.description?.toLowerCase().includes(q) ?? false) ||
        m.agent.toLowerCase().includes(q) ||
        meta.label.toLowerCase().includes(q) ||
        meta.shortLabel.toLowerCase().includes(q)
      );
    });
  }, [all, activeTab, isSearching, trimmedQuery]);

  const hasExactMatch = useMemo(() => {
    if (!isSearching) return true;
    const q = trimmedQuery.toLowerCase();
    return all.some((m) => isModel(m, q) || m.label.toLowerCase() === q);
  }, [all, isSearching, trimmedQuery]);

  const moreModels = all.filter((m) => m.agent === activeTab && m.more);
  const isCurrent = (m: AgentModelOption) => value.agentCli === m.agent && isModel(m, value.model);
  /** The model in use has no row of its own: it is typed in, or among the folded ones. */
  const currentHidden =
    !isSearching &&
    !extra &&
    value.agentCli === activeTab &&
    Boolean(value.model) &&
    ![...displayedModels, ...(showMore ? moreModels : [])].some(isCurrent);
  const currentKnown = moreModels.find(isCurrent);

  const handleSelectModel = (agentCli: AgentCli, model: string) => {
    onChange({
      ...value,
      agentCli,
      model,
      effort: fitEffort(value.effort, modelsOn(device, agentCli).models.find((m) => m.id === model)?.efforts),
    }, true);
    // The effort comes with the model here, so it stays open to set it.
    if (!plain || extras.some((x) => x.id === model)) setOpen(false);
  };

  const handleSearchKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      if (!trimmedQuery) return;
      const exactMatch = displayedModels.find(
        (m) =>
          isModel(m, trimmedQuery.toLowerCase()) ||
          m.label.toLowerCase() === trimmedQuery.toLowerCase(),
      );
      if (exactMatch) {
        handleSelectModel(exactMatch.agent, exactMatch.id);
      } else if (displayedModels.length === 1 && hasExactMatch) {
        handleSelectModel(displayedModels[0].agent, displayedModels[0].id);
      } else if (!tab.detected) {
        handleSelectModel(activeTab, trimmedQuery);
      }
    }
  };

  const handleEffortSelect = (nextEffort: EffortLevel) => {
    onChange({
      ...value,
      effort: nextEffort,
    });
  };

  const handleToggleFast = () => {
    onChange({
      ...value,
      fastMode: !value.fastMode,
    });
  };

  const renderModel = (opt: AgentModelOption) => {
    const isSelected = isCurrent(opt);
    const isOwn = modelsOn(device, opt.agent).current === opt.id;
    const note = isOwn ? '设备当前设置' : opt.description ?? (opt.id === opt.label ? '' : opt.id);
    return (
      <button
        key={`${opt.agent}:${opt.id}`}
        type="button"
        role="option"
        aria-selected={isSelected}
        className={`mep-model-item ${isSelected ? 'selected' : ''}`}
        title={opt.fullId ?? opt.id}
        onClick={() => handleSelectModel(opt.agent, opt.id)}
      >
        <span className="mep-model-main">
          {isSearching && <AgentIcon agent={opt.agent} size={15} />}
          <span className="mep-model-label">{optionLabel(opt)}</span>
        </span>
        <span className="mep-model-desc cut">{note}</span>
      </button>
    );
  };

  const popoverNode =
    open && coords
      ? createPortal(
          <div
            ref={popoverRef}
            className="mep-popover"
            role="dialog"
            aria-label="选择智能体、模型与推理力度"
            style={{
              position: 'fixed',
              left: coords.left,
              top: coords.top,
              bottom: coords.bottom,
              width: coords.width,
            }}
          >
            {/* Top Search Bar */}
            <div className="mep-search">
              <Icon name="Search" size={16} className="mep-search-icon" />
              <input
                ref={searchInputRef}
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                onKeyDown={handleSearchKeyDown}
                placeholder="搜索所有模型和智能体..."
                aria-label="搜索所有模型和智能体"
              />
              {isSearching && (
                <button
                  type="button"
                  className="mep-search-clear"
                  aria-label="清空搜索"
                  onClick={() => {
                    setSearch('');
                    searchInputRef.current?.focus();
                  }}
                >
                  <Icon name="X" size={13} />
                </button>
              )}
            </div>

            {/* Middle Body: Left Agent Rail + Right Model List */}
            <div className="mep-body">
              <div className="mep-rail" role="tablist" aria-label="智能体列表">
                {agents.map((agent) => {
                  const isTabActive = !isSearching && activeTab === agent;
                  const isCurrentAgent = value.agentCli === agent;
                  return (
                    <button
                      key={agent}
                      type="button"
                      role="tab"
                      aria-selected={isTabActive}
                      className={`mep-agent-btn ${isTabActive ? 'active' : ''} ${
                        isCurrentAgent ? 'is-selected-agent' : ''
                      }`}
                      title={`${AGENT_META[agent].label} · ${AGENT_META[agent].description}`}
                      onClick={() => {
                        setActiveTab(agent);
                        if (isSearching) setSearch('');
                      }}
                    >
                      <AgentIcon agent={agent} size={22} />
                    </button>
                  );
                })}
              </div>

              {/* As tall as .mep-body may get: its grid row would grow past that and hide the rest. */}
              <div ref={listRef} className="mep-list" style={{ maxHeight: 262 }} role="listbox" aria-label="模型列表">
                {!isSearching && extras.map((x) => <button key={x.id || 'unset'} type="button" role="option" aria-selected={extra === x}
                  className={`mep-model-item ${extra === x ? 'selected' : ''}`} onClick={() => handleSelectModel(activeTab, x.id)}>
                  <span className="mep-model-main"><span className="mep-model-label">{x.label}</span></span>
                  <span className="mep-model-desc cut">{x.description}</span>
                </button>)}
                {displayedModels.map(renderModel)}

                {currentHidden && (
                  <button
                    type="button"
                    role="option"
                    aria-selected="true"
                    className="mep-model-item selected"
                    onClick={() => handleSelectModel(activeTab, value.model)}
                  >
                    <span className="mep-model-main">
                      <span className={`mep-model-label ${currentKnown ? '' : 'mono'}`.trim()}>
                        {currentKnown?.label ?? value.model}
                      </span>
                    </span>
                    <span className="mep-model-desc">
                      {currentKnown ? '当前模型' : own.current === value.model ? '设备当前设置' : own.detected ? '这台设备没有' : '当前自定义模型'}
                    </span>
                  </button>
                )}

                {!isSearching && (!tab.detected || moreModels.length > 0) && (
                  <button
                    ref={moreRef}
                    type="button"
                    className="mep-model-item mep-custom-entry"
                    aria-expanded={showMore}
                    onClick={() => setShowMore((v) => !v)}
                  >
                    <span className="mep-model-main">
                      <Icon name={showMore ? 'ChevronDown' : 'ChevronRight'} size={14} />
                      <span className="mep-model-label">更多模型</span>
                    </span>
                    <span className="mep-model-desc">
                      {tab.detected ? `${moreModels.length} 个` : moreModels.length > 0 ? `${moreModels.length} 个，或手动输入` : '手动输入模型 ID'}
                    </span>
                  </button>
                )}

                {!isSearching && showMore && (
                  <>
                    {!tab.detected && <form
                      className="mep-search"
                      onSubmit={(e) => {
                        e.preventDefault();
                        const id = manualId.trim();
                        if (id) handleSelectModel(activeTab, id);
                      }}
                    >
                      <Icon name="Pencil" size={14} className="mep-search-icon" />
                      <input
                        type="text"
                        value={manualId}
                        onChange={(e) => setManualId(e.target.value)}
                        placeholder="手动输入模型 ID"
                        aria-label={`手动输入 ${AGENT_META[activeTab].label} 的模型 ID`}
                        autoCapitalize="none"
                        autoCorrect="off"
                        spellCheck={false}
                      />
                      <button type="submit" className="btn tiny" disabled={!manualId.trim()}>
                        使用
                      </button>
                    </form>}
                    {moreModels.map(renderModel)}
                  </>
                )}

                {/* Direct custom model ID entry when searching */}
                {isSearching && !hasExactMatch && !tab.detected && (
                  <button
                    type="button"
                    className="mep-model-item mep-custom-entry"
                    onClick={() => handleSelectModel(activeTab, trimmedQuery)}
                  >
                    <span className="mep-model-main">
                      <AgentIcon agent={activeTab} size={15} />
                      <span className="mep-model-label">
                        使用自定义模型 <code className="mono">{trimmedQuery}</code>
                      </span>
                    </span>
                    <span className="mep-model-desc">回车选中</span>
                  </button>
                )}

                {isSearching && displayedModels.length === 0 && (
                  <div className="mep-empty-note">
                    {tab.detected ? <>这台设备的 {AGENT_META[activeTab].label} 没有 <code>{trimmedQuery}</code></>
                      : <>未找到预设模型，按 Enter 将以「{AGENT_META[activeTab].label}」使用模型 ID{' '}
                        <code>{trimmedQuery}</code></>}
                  </div>
                )}
              </div>
            </div>

            {activeTab !== 'custom' && !isSearching && (
              <div className="mep-source" role="status">
                <span>{reading ? '正在读取这台设备的模型…' : tab.detected ? `这台设备上有 ${tab.models.length} 个模型`
                  : tab.note ?? '没有检测到这台设备的模型，这是内置列表'}</span>
                {activeTab === 'codex' && <button type="button" className="icon" aria-label="重新检测模型" title="重新检测模型"
                  disabled={reading} onClick={() => void reload(true)}>
                  <Icon name={reading ? 'LoaderCircle' : 'RotateCcw'} size={13} className={reading ? 'spin' : ''} />
                </button>}
              </div>
            )}

            {/* Bottom Effort + Fast Mode Bar */}
            {extra?.effortNote && <div className="mep-footer small">{extra.effortNote}</div>}
            {!extra && <div className="mep-footer">
              <span className="mep-effort-label" title="推理力度 (Effort)">
                {plain ? `推理强度：${currentEffortLabel}` : currentEffortLabel}
              </span>

              <div
                className="mep-effort-track"
                role="radiogroup"
                aria-label="推理力度档位"
                style={{ gridTemplateColumns: `repeat(${steps.length}, 1fr)` }}
              >
                <span
                  className="mep-effort-thumb"
                  style={{
                    width: `calc((100% - 4px) / ${steps.length})`,
                    transform: `translateX(${effortIndex * 100}%)`,
                  }}
                />
                {steps.map((step) => {
                  const active = step.value === normEffort;
                  return (
                    <button
                      key={step.value}
                      type="button"
                      role="radio"
                      aria-checked={active}
                      className={`mep-effort-step ${active ? 'active' : ''}`}
                      aria-label={step.label}
                      title={step.value === 'default' && own.current_effort
                        ? `推理力度：默认，这台设备设为${getEffortLabel(own.current_effort)}` : `推理力度：${step.label} (${step.value})`}
                      onClick={() => handleEffortSelect(step.value)}
                    >
                      <span className="mep-effort-dot" />
                    </button>
                  );
                })}
              </div>

              {!plain && <button
                type="button"
                className={`mep-fast-btn ${value.fastMode ? 'active' : ''}`}
                aria-pressed={value.fastMode}
                title={value.fastMode ? '已开启快速模式' : '开启快速模式'}
                onClick={handleToggleFast}
              >
                <Icon name="Zap" size={14} />
                <span>快速</span>
              </button>}
            </div>}
          </div>,
          document.body,
        )
      : null;

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        disabled={disabled}
        aria-haspopup="dialog"
        aria-expanded={open}
        className={`mep-trigger ${compact ? 'compact' : ''} ${fullWidth ? 'full' : ''} ${
          open ? 'open' : ''
        } ${triggerClassName}`.trim()}
        onClick={() => setOpen((v) => !v)}
        title={title ?? `${AGENT_META[value.agentCli].label} · ${currentModelLabel} · 推理力度 ${currentEffortLabel}${
          value.fastMode ? ' · ⚡快速' : ''
        }`}
      >
        <span className="mep-trigger-left">
          <AgentIcon agent={value.agentCli} size={compact ? 15 : 17} />
          <span className="mep-trigger-model cut">{triggerText ?? currentModelLabel}</span>
          {!compact && (
            <span className="mep-trigger-agent">{AGENT_META[value.agentCli].shortLabel}</span>
          )}
          {normEffort !== 'default' && !extra && (
            <span className="mep-trigger-pill">{currentEffortLabel}</span>
          )}
          {value.fastMode && (
            <span className="mep-trigger-fast" title="快速模式已开启">
              <Icon name="Zap" size={11} />
              {!compact && <span>快速</span>}
            </span>
          )}
        </span>
        <Icon
          name="ChevronDown"
          size={13}
          className={`mep-trigger-chev ${open ? 'open' : ''}`}
        />
      </button>
      {popoverNode}
    </>
  );
}
