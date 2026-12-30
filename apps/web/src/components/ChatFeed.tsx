import { useEffect, useMemo, useRef, useState } from 'react';
import type {
  AssistantEventPayload,
  NeedsYouItem,
  Session,
  SessionEvent,
  SubagentEventPayload,
  SystemEventPayload,
  ThinkingEventPayload,
  ToolResultEventPayload,
  ToolUseEventPayload,
  UserEventPayload,
} from '@relay/shared';
import { FileTypeBadge, Icon } from './Icon';
import { AGENT_META, AgentIcon } from './ModelEffortPicker';
import { FrozenCard } from './FrozenCard';
import { PermissionCard } from './PermissionCard';
import type { IconName } from './icons';
import { MarkdownBlock } from './MarkdownBlock';
import { ContextMenu, useContextMenu, type ContextMenuEntry } from './ContextMenu';
import { useRelay } from '../store/RelayContext';
import { MessageText } from './Attachments';
import { flowNote } from '@relay/shared';
import { basename, copyToClipboard, formatClockTime, highlightCodeLine } from '../utils/format';

interface ChatFeedProps {
  session: Session;
  events: SessionEvent[];
  pendingNeedsYou: NeedsYouItem[];
}

function deriveStepIndex(session: Session, events: SessionEvent[]): number {
  if (session.status === 'done') return 4;
  const hasGate = events.some((e) => e.kind === 'gate');
  if (hasGate) return 3;
  const hasEdit = events.some((e) => {
    if (e.kind !== 'tool_use') return false;
    const p = e.payload as Partial<ToolUseEventPayload>;
    return p.name === 'Edit' || p.name === 'Write' || p.name === 'MultiEdit' || p.name === 'NotebookEdit';
  });
  const hasBashTest = events.some((e) => {
    if (e.kind !== 'tool_use') return false;
    const p = e.payload as Partial<ToolUseEventPayload>;
    const cmd = typeof p.input?.command === 'string' ? p.input.command : '';
    return p.name === 'Bash' && /(test|vitest|pytest|tsc|lint|build)/i.test(cmd);
  });
  if (hasBashTest) return 2;
  if (hasEdit) return 1;
  return 0;
}

function toolIconFor(name: string): IconName {
  switch (name) {
    case 'Read':
    case 'Glob':
    case 'Grep':
      return 'FolderSearch';
    case 'Edit':
    case 'Write':
    case 'MultiEdit':
      return 'FilePenLine';
    case 'Bash':
      return 'Terminal';
    case 'Agent':
    case 'Task':
      return 'Workflow';
    default:
      return 'Wrench';
  }
}

function summarizeToolInput(name: string, input: Record<string, unknown>): string {
  if (typeof input.file_path === 'string') return input.file_path;
  if (typeof input.path === 'string') return input.path;
  if (typeof input.pattern === 'string') return input.pattern;
  if (typeof input.command === 'string') return input.command.slice(0, 72);
  if (typeof input.description === 'string') return input.description.slice(0, 72);
  if (typeof input.query === 'string') return input.query.slice(0, 72);
  const firstVal = Object.values(input).find((v) => typeof v === 'string');
  if (typeof firstVal === 'string') return firstVal.slice(0, 64);
  return name;
}

function EditCodePreview({
  name,
  input,
  onOpenFile,
}: {
  name: string;
  input: Record<string, unknown>;
  onOpenFile?: (path: string) => void;
}) {
  const filePath = String(input.file_path ?? input.path ?? 'file');
  const oldStr = typeof input.old_string === 'string' ? input.old_string : '';
  const newStr =
    typeof input.new_string === 'string'
      ? input.new_string
      : typeof input.content === 'string'
        ? input.content
        : '';

  const previewLines = useMemo(() => {
    const out: Array<{ kind: 'add' | 'del' | 'ctx'; lineNo: number; text: string }> = [];
    if (name === 'Edit' && oldStr) {
      const oldLines = oldStr.split('\n').slice(0, 12);
      oldLines.forEach((l, idx) => out.push({ kind: 'del', lineNo: idx + 1, text: l }));
    }
    const newLines = newStr.split('\n').slice(0, 28);
    newLines.forEach((l, idx) => out.push({ kind: 'add', lineNo: idx + 1, text: l }));
    return out;
  }, [name, oldStr, newStr]);

  if (!newStr && !oldStr) return null;

  const addedCount = newStr ? newStr.split('\n').length : 0;
  const deletedCount = oldStr ? oldStr.split('\n').length : 0;

  return (
    <div className="editor">
      <div className="row editorbar">
        <FileTypeBadge filename={basename(filePath)} />
        <span className="cut mono">{filePath}</span>
        <span className="push stat">
          <span style={{ color: '#6be2ad' }}>+{addedCount}</span>
          {deletedCount > 0 && <span style={{ color: '#ff8e97' }}>−{deletedCount}</span>}
        </span>
        {onOpenFile && (
          <button
            type="button"
            className="icon"
            title="预览完整文件"
            onClick={() => onOpenFile(filePath)}
          >
            <Icon name="Maximize2" size={14} />
          </button>
        )}
      </div>
      <pre>
        {previewLines.map((row, idx) => (
          <span
            key={idx}
            className={
              row.kind === 'add'
                ? 'editor-line-add'
                : row.kind === 'del'
                  ? 'editor-line-del'
                  : 'editor-line-ctx'
            }
          >
            <span className="no">
              {row.kind === 'add' ? '+' : row.kind === 'del' ? '−' : row.lineNo}
            </span>
            {highlightCodeLine(row.text)}
          </span>
        ))}
      </pre>
    </div>
  );
}

function SubagentFold({
  parentToolUse,
  parentResult,
  childEvents,
  activeSubagents,
  onCopy,
}: {
  parentToolUse?: ToolUseEventPayload;
  parentResult?: ToolResultEventPayload;
  childEvents: SessionEvent[];
  activeSubagents: number;
  onCopy: (msg: string) => void;
}) {
  const latestSubMeta = [...childEvents]
    .reverse()
    .find((e) => e.kind === 'subagent')
    ?.payload as Partial<SubagentEventPayload> | undefined;

  const title =
    (typeof parentToolUse?.input?.description === 'string' && parentToolUse.input.description) ||
    latestSubMeta?.description ||
    '子代理侧链执行';
  const agentType =
    (typeof parentToolUse?.input?.subagent_type === 'string' && parentToolUse.input.subagent_type) ||
    latestSubMeta?.agentType ||
    'Subagent';

  const isCompleted =
    Boolean(parentResult) ||
    latestSubMeta?.state === 'completed' ||
    latestSubMeta?.state === 'failed';
  const isFailed = Boolean(parentResult?.isError) || latestSubMeta?.state === 'failed';

  const childToolCount = childEvents.filter((e) => e.kind === 'tool_use').length;

  return (
    <details className="subagent-fold" open={!isCompleted && activeSubagents > 0}>
      <summary>
        <span className={`node ${isFailed ? 'err' : isCompleted ? 'agent' : 'active'}`}>
          <Icon
            name={isFailed ? 'CircleX' : isCompleted ? 'Workflow' : 'LoaderCircle'}
            size={16}
            className={!isCompleted ? 'spin' : ''}
          />
        </span>
        <span className="cut">
          子代理 · {title}
        </span>
        <span className="tag blue" style={{ fontSize: 11, padding: '1px 6px' }}>
          {agentType}
        </span>
        <span className="dim small push">
          {!isCompleted
            ? `运行中${activeSubagents > 0 ? ` · ${activeSubagents} 活跃` : ''}`
            : isFailed
              ? '失败'
              : `已完成 · ${childToolCount} 次工具调用`}
        </span>
        <Icon name="ChevronRight" size={14} className="chev dim" />
      </summary>

      <div className="subagent-children">
        {childEvents.map((ev) => {
          if (ev.kind === 'subagent') {
            const sp = ev.payload as Partial<SubagentEventPayload>;
            return (
              <div key={ev.id} className="subagent-step small">
                <b style={{ color: '#c6613f' }}>
                  {sp.state === 'started'
                    ? '子代理已启动'
                    : sp.state === 'completed'
                      ? '子代理已完成'
                      : sp.state === 'failed'
                        ? '子代理执行失败'
                        : '子代理进度'}
                </b>
                {sp.summary || sp.description ? ` — ${sp.summary || sp.description}` : ''}
              </div>
            );
          }
          if (ev.kind === 'tool_use') {
            const tu = ev.payload as Partial<ToolUseEventPayload>;
            return (
              <div key={ev.id} className="subagent-step">
                <span className="mono blue">{tu.name || 'Tool'}</span>{' '}
                <span className="small">{summarizeToolInput(tu.name || '', tu.input ?? {})}</span>
              </div>
            );
          }
          if (ev.kind === 'tool_result') {
            const tr = ev.payload as Partial<ToolResultEventPayload>;
            return (
              <div key={ev.id} className="subagent-step">
                <pre className="logtext" style={{ marginLeft: 0, maxHeight: 140, overflow: 'auto' }}>
                  {tr.content || '(空输出)'}
                </pre>
              </div>
            );
          }
          if (ev.kind === 'assistant') {
            const ap = ev.payload as Partial<AssistantEventPayload>;
            return (
              <div key={ev.id} className="subagent-step">
                <MarkdownBlock text={ap.text || ''} onCopy={onCopy} />
              </div>
            );
          }
          if (ev.kind === 'thinking') {
            const tp = ev.payload as Partial<ThinkingEventPayload>;
            return (
              <div key={ev.id} className="subagent-step small">
                思考：{tp.summary || (tp.thinking || '').slice(0, 120)}
              </div>
            );
          }
          return null;
        })}
        {parentResult?.content && (
          <div className="subagent-step">
            <div className="small" style={{ marginBottom: 4 }}>
              子代理汇总返回
            </div>
            <pre className="logtext" style={{ marginLeft: 0 }}>
              {parentResult.content}
            </pre>
          </div>
        )}
      </div>
    </details>
  );
}

function InlineNeedsYouCard({
  item,
  isNative,
}: {
  item: NeedsYouItem;
  isNative: boolean;
}) {
  const { resolveNeedsYou, selectSession, setTerminalOpen, setInspectorTab, setInspectorHidden } = useRelay();

  if (item.kind === 'permission') {
    return (
      <PermissionCard
        item={item}
        onResolve={(id, decision) => resolveNeedsYou(id, { decision })}
        onOpenSession={(sid) => selectSession(sid, true)}
        onOpenTerminal={isNative ? () => setTerminalOpen(true) : undefined}
      />
    );
  }

  if (item.kind === 'blocked') {
    return (
      <FrozenCard
        item={item}
        onRetry={() => void resolveNeedsYou(item.id, { decision: 'retry' })}
        onOpenInspectorVerify={() => {
          setInspectorHidden(false);
          setInspectorTab('tests');
        }}
        onOpenTerminal={() => setTerminalOpen(true)}
      />
    );
  }

  return <InlineQuestionOrReviewCard item={item} />;
}

function InlineQuestionOrReviewCard({ item }: { item: NeedsYouItem }) {
  const { resolveNeedsYou, setInspectorTab, setInspectorHidden } = useRelay();
  const payload = item.payload as Record<string, unknown>;
  const options = Array.isArray(payload.options)
    ? payload.options.filter((x): x is string => typeof x === 'string')
    : [];
  const [selectedOpt, setSelectedOpt] = useState<string>(options[0] ?? '');
  const [customAnswer, setCustomAnswer] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const isReview = item.kind === 'review';
  const cardTone = isReview ? 'ok' : '';
  const cardIcon: IconName = isReview ? 'CircleCheck' : 'MessageCircleQuestion';
  const iconTone = isReview ? 'green' : 'blue';

  const handleResolve = async (
    decision: 'answer' | 'accept' | 'dismiss',
    answer?: string,
  ) => {
    setSubmitting(true);
    try {
      await resolveNeedsYou(item.id, { decision, answer });
    } finally {
      setSubmitting(false);
    }
  };

  const cmd = typeof payload.command === 'string' ? payload.command : null;
  const cwd = typeof payload.cwd === 'string' ? payload.cwd : null;
  const reason =
    typeof payload.reason === 'string'
      ? payload.reason
      : typeof payload.question === 'string'
        ? payload.question
        : typeof payload.summary === 'string'
          ? payload.summary
          : '当前会话等待你的决策后才能继续执行。';

  return (
    <div className={`card ${cardTone}`}>
      <h3>
        <Icon name={cardIcon} size={18} className={iconTone} />
        {item.title}
      </h3>
      <p>{reason}</p>

      {(cmd || cwd) && (
        <pre>
          {cmd ? `$ ${cmd}` : ''}
          {cmd && cwd ? '\n' : ''}
          {cwd ? cwd : ''}
        </pre>
      )}

      {item.kind === 'question' && (
        <div style={{ marginBottom: 12 }}>
          {options.map((opt) => (
            <label key={opt} className="option">
              <input
                type="radio"
                name={`ans-${item.id}`}
                checked={selectedOpt === opt}
                onChange={() => setSelectedOpt(opt)}
              />
              <span>{opt}</span>
            </label>
          ))}
          <input
            type="text"
            style={{ marginTop: 8 }}
            placeholder={options.length > 0 ? '或输入补充说明…' : '输入你的回复…'}
            value={customAnswer}
            onChange={(e) => setCustomAnswer(e.target.value)}
          />
        </div>
      )}

      <div className="row">
        {item.kind === 'question' && (
          <>
            <button
              type="button"
              className="btn primary"
              disabled={submitting || (!customAnswer.trim() && !selectedOpt)}
              onClick={() => void handleResolve('answer', customAnswer.trim() || selectedOpt)}
            >
              <Icon name="ArrowUp" size={15} />
              确认并继续
            </button>
            <button
              type="button"
              className="btn"
              disabled={submitting}
              onClick={() => void handleResolve('dismiss')}
            >
              忽略
            </button>
          </>
        )}

        {item.kind === 'review' && (
          <>
            <button
              type="button"
              className="btn primary"
              disabled={submitting}
              onClick={() => void handleResolve('accept')}
            >
              <Icon name="CheckCheck" size={15} />
              确认已验收
            </button>
            <button
              type="button"
              className="btn"
              onClick={() => {
                setInspectorHidden(false);
                setInspectorTab('diff');
              }}
            >
              查看变更 Diff
            </button>
          </>
        )}
      </div>
    </div>
  );
}

export function ChatFeed({ session, events, pendingNeedsYou }: ChatFeedProps) {
  const {
    showToast,
    openFilePreview,
    forkSession,
    rollbackSession,
    revertSessionFile,
    insertIntoComposer,
    openPromptDialog,
    setTerminalOpen,
  } = useRelay();
  const feedRef = useRef<HTMLDivElement | null>(null);
  const [away, setAway] = useState(false);
  useEffect(() => { setAway(false); }, [session.id]);
  const { menu, openMenu, closeMenu } = useContextMenu();

  const agentCli = session.agent_cli ?? 'claude';
  const agentLabel = AGENT_META[agentCli]?.label ?? 'Claude Code';
  const isNativeNonClaude = session.runner_mode === 'native' && agentCli !== 'claude';

  const handleForkFromEvent = async (eventId: number) => {
    const res = await forkSession(session.id, { from_event_id: eventId });
    if (res?.cacheExpiredWarning) {
      openPromptDialog({
        mode: 'confirm',
        title: '父会话缓存已冷却',
        description:
          res.message ||
          '父会话 Prompt Cache 已过期，继续从此检查点 Fork 将重新计费缓存创建。是否仍要分叉？',
        confirmLabel: '仍要 Fork',
        onConfirm: async () => {
          await forkSession(session.id, { from_event_id: eventId, confirmColdFork: true });
        },
      });
    }
  };

  const handleRollbackToEvent = (eventId: number, title: string, description: string) => {
    openPromptDialog({
      mode: 'confirm',
      title,
      description,
      checkboxLabel: '同时还原工作区未提交的 Git 修改（git checkout -- .）',
      checkboxDefault: false,
      confirmLabel: '确认回滚',
      danger: true,
      onConfirm: async (_v, revertGit) => {
        const res = await rollbackSession(session.id, {
          to_event_id: eventId,
          revert_git: revertGit,
        });
        if (res?.restoredPrompt) {
          insertIntoComposer(res.restoredPrompt, 'replace');
        }
      },
    });
  };

  // Pair tool_result by toolUseId, and group child events by parent_tool_use_id
  const { topEvents, resultByToolId, childrenByParentId } = useMemo(() => {
    const resMap = new Map<string, ToolResultEventPayload>();
    const childMap = new Map<string, SessionEvent[]>();
    const top: SessionEvent[] = [];

    for (const ev of events) {
      if (ev.parent_tool_use_id) {
        const list = childMap.get(ev.parent_tool_use_id) ?? [];
        list.push(ev);
        childMap.set(ev.parent_tool_use_id, list);
        continue;
      }
      if (ev.kind === 'tool_result') {
        const p = ev.payload as Partial<ToolResultEventPayload>;
        if (p.toolUseId) {
          resMap.set(p.toolUseId, {
            toolUseId: p.toolUseId,
            name: p.name,
            content: String(p.content ?? ''),
            isError: Boolean(p.isError),
          });
          continue;
        }
      }
      top.push(ev);
    }

    return { topEvents: top, resultByToolId: resMap, childrenByParentId: childMap };
  }, [events]);

  // Identify orphan sidechain parentIds (where parent tool_use wasn't logged at top level)
  const orphanSubagentIds = useMemo(() => {
    const topToolIds = new Set<string>();
    for (const ev of topEvents) {
      if (ev.kind === 'tool_use') {
        const tu = ev.payload as Partial<ToolUseEventPayload>;
        if (tu.toolUseId) topToolIds.add(tu.toolUseId);
      }
    }
    return Array.from(childrenByParentId.keys()).filter((pid) => !topToolIds.has(pid));
  }, [topEvents, childrenByParentId]);

  useEffect(() => {
    if (!feedRef.current || away) return;
    feedRef.current.scrollTop = feedRef.current.scrollHeight;
  }, [events.length, pendingNeedsYou.length, session.id, away]);

  const stepIndex = deriveStepIndex(session, events);
  const steps = ['理解', '实现', '验证', '交付'];

  const lastAssistantHeaderEventId = useMemo(() => {
    let speaker: 'user' | 'assistant' | null = null;
    let lastId: number | null = null;
    for (const ev of topEvents) {
      if (ev.kind === 'user') {
        speaker = 'user';
      } else if (ev.kind === 'usage' || ev.kind === 'gate' || ev.kind === 'system') {
        continue;
      } else {
        if (speaker !== 'assistant') {
          lastId = ev.id;
        }
        speaker = 'assistant';
      }
    }
    return lastId;
  }, [topEvents]);

  const connectionNotices = topEvents.filter(ev => ev.kind === 'system' && (
    ev.payload.code === 'remote_native_abort' || ev.payload.code === 'remote_ssh_disconnected' ||
    String(ev.payload.message ?? '').startsWith('remote ssh session exited')
  ));
  const lastMessage = [...topEvents].reverse().find(item => item.kind === 'user' || item.kind === 'assistant');
  const historical = new Set(connectionNotices.filter(ev => ev.id < (lastMessage?.id ?? 0)).map(ev => ev.id));

  let lastSpeaker: 'user' | 'assistant' | null = null;

  return (
    <>
      {session.task_id && <div className="steps row" aria-label="任务阶段">
        {steps.map((label, idx) => (
          <div key={label} className="row" style={{ flex: idx === 0 ? 'none' : 1, gap: 10 }}>
            {idx > 0 && <span className={`line ${idx <= stepIndex ? 'done' : ''}`} />}
            <span
              className={`step ${idx < stepIndex ? 'past' : idx === stepIndex ? 'now' : ''}`}
            >
              <i>{idx < stepIndex ? <Icon name="Check" size={12} /> : idx + 1}</i>
              {label}
            </span>
          </div>
        ))}
      </div>}

      <div className="feed" ref={feedRef} onScroll={e => {
        const el = e.currentTarget;
        setAway(el.scrollHeight - el.scrollTop - el.clientHeight > 90);
      }}>
        <div className="feedinner">
          {isNativeNonClaude && (
            <div
              className="row spread wrap"
              style={{
                marginBottom: 14,
                padding: '10px 14px',
                borderRadius: 10,
                border: '1px solid #f0d5c8',
                background: '#f5f4ed',
                gap: 10,
              }}
            >
              <div className="row" style={{ gap: 10, minWidth: 0 }}>
                <AgentIcon agent={agentCli} size={18} />
                <span className="small" style={{ color: '#5c5b54' }}>
                  <b>{agentLabel}</b> 运行在交互式原生 PTY 终端中，完整流式输出与交互确认请在下方终端抽屉查看与操作。
                </span>
              </div>
              <button
                type="button"
                className="btn tint tiny"
                onClick={() => setTerminalOpen(true)}
              >
                <Icon name="Terminal" size={13} />
                展开原生终端
              </button>
            </div>
          )}

          {topEvents.length === 0 && (
            <div className="empty-state">
              <div style={{ display: 'inline-flex', marginBottom: 10 }}>
                <AgentIcon agent={agentCli} size={28} />
              </div>
              <h3>对话已就绪</h3>
              <p className="small">
                在下方输入你的开发需求，Relay 将通过{' '}
                {session.runner_mode === 'native'
                  ? `原生 ${agentLabel} CLI（订阅安全 · 引擎 A）`
                  : 'Claude Agent SDK（API Key · 引擎 B）'}{' '}
                实时同步对话、子代理与文件变更。
              </p>
            </div>
          )}

          {historical.size > 0 && (
            <details className="small" style={{ marginBottom: 12 }}>
              <summary style={{ cursor: 'pointer' }}>历史连接记录（{historical.size}）</summary>
              {connectionNotices.filter(ev => historical.has(ev.id)).map(ev => (
                <div key={ev.id}>{String(ev.payload.message)}</div>
              ))}
            </details>
          )}
          {topEvents.map((ev) => {
            if (historical.has(ev.id)) return null;
            if (ev.kind === 'user') {
              lastSpeaker = 'user';
              const p = ev.payload as Partial<UserEventPayload>;
              const text = p.text || '';
              return (
                <div
                  key={ev.id}
                  className={`user ${p.relay ? 'from-relay' : ''}`}
                  onContextMenu={(e) => {
                    const items: ContextMenuEntry[] = [
                      {
                        id: 'copy-user',
                        label: '复制消息',
                        icon: 'Copy',
                        onSelect: async () => {
                          const ok = await copyToClipboard(text);
                          showToast(ok ? '已复制消息' : '复制失败');
                        },
                      },
                      {
                        id: 'reedit-user',
                        label: '填入输入框重新编辑',
                        icon: 'Pencil',
                        onSelect: () => {
                          insertIntoComposer(text, 'replace');
                          showToast('已填入输入框');
                        },
                      },
                      { type: 'separator', id: 'sep-u' },
                      {
                        id: 'fork-user',
                        label: '从此处分叉新会话 (Fork)',
                        icon: 'CopyPlus',
                        onSelect: () => handleForkFromEvent(ev.id),
                      },
                      {
                        id: 'rollback-user',
                        label: '回滚到此轮之前（撤回本轮及后续）',
                        icon: 'Undo2',
                        danger: true,
                        onSelect: () =>
                          handleRollbackToEvent(
                            ev.id,
                            '回滚到此轮之前',
                            '将撤回本条用户消息及其后续全部回复，并将原指令填回输入框。',
                          ),
                      },
                    ];
                    openMenu(e, items);
                  }}
                >
                  {p.relay
                    ? <details><summary>Relay 自动发送：{text.split('\n')[0]}</summary>{text}</details>
                    : <MessageText text={text} />}
                  {p.flow && <details className="flow-note"><summary>已附带需求拆解说明</summary>{flowNote(p.flow)}</details>}
                </div>
              );
            }

            if (ev.kind === 'usage' || ev.kind === 'gate') {
              return null;
            }

            const showHeader = lastSpeaker !== 'assistant' && ev.kind !== 'system';
            if (ev.kind !== 'system') {
              lastSpeaker = 'assistant';
            }

            const header = showHeader ? (
              <div className="row by">
                <AgentIcon agent={agentCli} size={18} />
                <b>{agentLabel}</b>
                <time>{formatClockTime(ev.created_at)}</time>
                {session.active_subagents > 0 && ev.id === lastAssistantHeaderEventId && (
                  <span className="tag blue" style={{ fontSize: 11, padding: '1px 7px' }}>
                    <Icon name="Workflow" size={12} />
                    {session.active_subagents} 个子代理活跃
                  </span>
                )}
              </div>
            ) : null;

            if (ev.kind === 'thinking') {
              const p = ev.payload as Partial<ThinkingEventPayload>;
              return (
                <div key={ev.id}>
                  {header}
                  <details className="thinking-block">
                    <summary>
                      <Icon name="Orbit" size={14} className="blue" />
                      <span className="cut">
                        思考过程{p.summary ? ` · ${p.summary}` : ''}
                      </span>
                      <Icon name="ChevronRight" size={13} className="chev dim push" />
                    </summary>
                    <div className="thinking-body">{p.thinking || p.summary || ''}</div>
                  </details>
                </div>
              );
            }

            if (ev.kind === 'assistant') {
              const p = ev.payload as Partial<AssistantEventPayload>;
              const mdText = p.text || '';
              return (
                <div key={ev.id}>
                  {header}
                  <div
                    className="answer"
                    onContextMenu={(e) => {
                      const items: ContextMenuEntry[] = [
                        {
                          id: 'copy-assistant',
                          label: '复制回复原文 (Markdown)',
                          icon: 'Copy',
                          onSelect: async () => {
                            const ok = await copyToClipboard(mdText);
                            showToast(ok ? '已复制 Markdown 原文' : '复制失败');
                          },
                        },
                        { type: 'separator', id: 'sep-a' },
                        {
                          id: 'fork-assistant',
                          label: '从此处分叉新会话 (Fork)',
                          icon: 'CopyPlus',
                          onSelect: () => handleForkFromEvent(ev.id),
                        },
                        {
                          id: 'rollback-assistant',
                          label: '回滚此回复之后的内容',
                          icon: 'Undo2',
                          danger: true,
                          onSelect: () =>
                            handleRollbackToEvent(
                              ev.id,
                              '回滚此回复之后的内容',
                              '将保留此条回复，移除此后产生的全部消息与工具调用。',
                            ),
                        },
                      ];
                      openMenu(e, items);
                    }}
                  >
                    <MarkdownBlock text={mdText} onCopy={showToast} />
                  </div>
                </div>
              );
            }

            if (ev.kind === 'tool_use') {
              const rawTu = ev.payload as unknown as Partial<ToolUseEventPayload>;
              const tu: ToolUseEventPayload = {
                toolUseId: String(rawTu.toolUseId ?? ''),
                name: String(rawTu.name ?? 'Tool'),
                input: (rawTu.input && typeof rawTu.input === 'object' ? rawTu.input : {}) as Record<
                  string,
                  unknown
                >,
              };
              const result = tu.toolUseId ? resultByToolId.get(tu.toolUseId) : undefined;
              const childEvents = tu.toolUseId ? childrenByParentId.get(tu.toolUseId) : undefined;
              const isSubagentCall =
                tu.name === 'Agent' || tu.name === 'Task' || (childEvents && childEvents.length > 0);

              if (isSubagentCall) {
                return (
                  <div key={ev.id}>
                    {header}
                    <SubagentFold
                      parentToolUse={tu}
                      parentResult={result}
                      childEvents={childEvents ?? []}
                      activeSubagents={session.active_subagents}
                      onCopy={showToast}
                    />
                  </div>
                );
              }

              const isFileEdit =
                tu.name === 'Edit' || tu.name === 'Write' || tu.name === 'MultiEdit';
              const targetSummary = summarizeToolInput(tu.name, tu.input ?? {});
              const editedFilePath =
                typeof tu.input?.file_path === 'string'
                  ? tu.input.file_path
                  : typeof tu.input?.path === 'string'
                    ? tu.input.path
                    : null;

              return (
                <div key={ev.id}>
                  {header}
                  <div
                    className="flow"
                    onContextMenu={(e) => {
                      const items: ContextMenuEntry[] = [
                        {
                          id: 'copy-tool-input',
                          label: '复制工具输入 JSON',
                          icon: 'Copy',
                          onSelect: async () => {
                            const ok = await copyToClipboard(
                              JSON.stringify(tu.input ?? {}, null, 2),
                            );
                            showToast(ok ? `已复制 ${tu.name} 输入参数` : '复制失败');
                          },
                        },
                      ];
                      if (result) {
                        items.push({
                          id: 'copy-tool-result',
                          label: '复制执行结果',
                          icon: 'Terminal',
                          onSelect: async () => {
                            const ok = await copyToClipboard(result.content || '');
                            showToast(ok ? `已复制 ${tu.name} 执行结果` : '复制失败');
                          },
                        });
                      }
                      if (isFileEdit && editedFilePath) {
                        items.push(
                          { type: 'separator', id: 'sep-t' },
                          {
                            id: 'preview-edited-file',
                            label: '预览完整文件',
                            icon: 'Eye',
                            onSelect: () => openFilePreview(session.id, editedFilePath),
                          },
                          {
                            id: 'revert-edited-file',
                            label: '回滚该文件修改',
                            icon: 'Undo2',
                            danger: true,
                            onSelect: () => {
                              openPromptDialog({
                                mode: 'confirm',
                                danger: true,
                                title: '回滚文件修改',
                                description: `确定要还原 ${editedFilePath} 的未提交修改吗？`,
                                confirmLabel: '确认回滚',
                                onConfirm: async () => {
                                  await revertSessionFile(session.id, editedFilePath);
                                },
                              });
                            },
                          },
                        );
                      }
                      openMenu(e, items);
                    }}
                  >
                    <details>
                      <summary>
                        <span className={`node ${result?.isError ? 'err' : ''}`}>
                          <Icon name={toolIconFor(tu.name)} size={16} />
                        </span>
                        <span style={{ fontWeight: 550 }}>{tu.name}</span>
                        <span className="dim cut mono">{targetSummary}</span>
                        {result && (
                          <span className={`small push ${result.isError ? 'red' : 'green'}`}>
                            {result.isError ? '失败' : '完成'}
                          </span>
                        )}
                        <Icon name="ChevronRight" size={14} className="chev dim" />
                      </summary>
                      <div className="detail">
                        <div style={{ marginBottom: 6, color: 'var(--soft)' }}>
                          输入参数
                        </div>
                        <pre style={{ marginBottom: result ? 10 : 0 }}>
                          {JSON.stringify(tu.input ?? {}, null, 2)}
                        </pre>
                        {result && (
                          <>
                            <div style={{ marginBottom: 4, color: result.isError ? 'var(--red)' : 'var(--soft)' }}>
                              执行结果
                            </div>
                            <pre>{result.content || '(无输出)'}</pre>
                          </>
                        )}
                      </div>
                    </details>
                    {isFileEdit && (
                      <EditCodePreview
                        name={tu.name}
                        input={tu.input ?? {}}
                        onOpenFile={(fp) => void openFilePreview(session.id, fp)}
                      />
                    )}
                  </div>
                </div>
              );
            }

            if (ev.kind === 'system') {
              const p = ev.payload as Partial<SystemEventPayload>;
              if (p.code === 'claude_task_notification') {
                return <details className="task-notice small" key={ev.id}>
                  <summary className={p.level === 'warn' ? 'orange' : ''}>{p.message}</summary>
                  {String(ev.payload.summary ?? '')}
                </details>;
              }
              return (
                <div
                  key={ev.id}
                  className="row small"
                  style={{
                    margin: '10px 0',
                    padding: '7px 11px',
                    borderRadius: 8,
                    background:
                      p.level === 'error'
                        ? '#fff3f3'
                        : p.level === 'warn'
                          ? '#fff9ec'
                          : '#f5f4ed',
                    color:
                      p.level === 'error'
                        ? 'var(--red)'
                        : p.level === 'warn'
                          ? 'var(--orange)'
                          : 'var(--muted)',
                  }}
                >
                  <Icon
                    name={
                      p.level === 'error'
                        ? 'CircleAlert'
                        : p.level === 'warn'
                          ? 'ShieldAlert'
                          : 'ShieldCheck'
                    }
                    size={14}
                  />
                  <span>{p.message || ''}</span>
                </div>
              );
            }

            return null;
          })}

          {orphanSubagentIds.map((pid) => (
            <SubagentFold
              key={pid}
              childEvents={childrenByParentId.get(pid) ?? []}
              activeSubagents={session.active_subagents}
              onCopy={showToast}
            />
          ))}

          {session.status === 'running' && (
            <div className="row livebar">
              <span className="signal">
                <i />
                <i />
                <i />
                <i />
              </span>
              <span className="blue cut">
                {session.active_subagents > 0
                  ? `${agentLabel} 运行中 · ${session.active_subagents} 个子代理协同工作`
                  : `${agentLabel} 正在思考与执行…`}
              </span>
            </div>
          )}

          {pendingNeedsYou.map((item) => (
            <InlineNeedsYouCard
              key={item.id}
              item={item}
              isNative={session.runner_mode === 'native'}
            />
          ))}
        </div>
      </div>

      {away && <div className="jump-anchor">
        <button className="icon" aria-label="跳到最新消息" onClick={() => setAway(false)}>
          <Icon name="ArrowDown" size={17} />
        </button>
      </div>}
      <ContextMenu menu={menu} onClose={closeMenu} />
    </>
  );
}
