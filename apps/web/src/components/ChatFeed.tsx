import { useEffect, useMemo, useRef, useState } from 'react';
import type {
  AssistantEventPayload,
  NeedsYouItem,
  Run,
  Session,
  SessionEvent,
  SubagentEventPayload,
  SystemEventPayload,
  ThinkingEventPayload,
  ToolResultEventPayload,
  ToolUseEventPayload,
  UserEventPayload,
} from '@relay/shared';
import { fileReferences, mediaKind } from '@relay/shared';
import { FileTypeBadge, Icon } from './Icon';
import { AGENT_META, AgentIcon } from './ModelEffortPicker';
import { NeedCard } from './NeedCard';
import { StrayNote, useStrays } from './StrayNote';
import { SubagentList, type SubagentCall } from './SubagentList';
import { useFork, useRollback } from './useChatActions';
import { departs } from '../utils/home';
import type { IconName } from './icons';
import { MarkdownBlock } from './MarkdownBlock';
import { useChatFiles } from './ChatFiles';
import { MediaCard } from './MediaCard';
import { ContextMenu, useContextMenu, type ContextMenuEntry } from './ContextMenu';
import { useRelay } from '../store/RelayContext';
import { MessageText } from './Attachments';
import { flowNote } from '@relay/shared';
import { basename, copyToClipboard, formatClockTime, formatWhen, highlightCodeLine } from '../utils/format';
import { describeTool, groupSteps, joinSubagents, summarizeSteps, type Results } from '../utils/steps';

interface ChatFeedProps {
  session: Session;
  events: SessionEvent[];
  pendingNeedsYou: NeedsYouItem[];
}

/** Older chats hold these; the device's name in the status bar says it now. */
const isLinkNotice = (ev: SessionEvent) => ev.kind === 'system' && (ev.payload.code === 'cli_connection_lost' || ev.payload.code === 'cli_connection_restored');

/** A transcript may be discovered before (or without) its parent tool event. */
export function orphanAgents(events: SessionEvent[], childIds: Iterable<string>, runs: Iterable<Run>): string[] {
  const attached = new Set(events.filter(e => e.kind === 'tool_use').map(e => e.payload.toolUseId));
  const ids = new Set(childIds);
  for (const run of runs) if (run.kind === 'subagent' && run.tool_use_id) ids.add(run.tool_use_id);
  return [...ids].filter(id => !attached.has(id));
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

/** Everything between two pieces of text on one line; open it for the single steps. */
function StepGroup({ steps, results, live, media, children }: { steps: SessionEvent[]; results: Results; live: boolean; media: React.ReactNode[]; children: React.ReactNode }) {
  const [open, setOpen] = useState(false);
  const { text, failed, current } = summarizeSteps(steps, results);
  const now = live && current ? (current.payload as Partial<ToolUseEventPayload>) : null;
  return (
    <div className="stepgroup">
      <button type="button" className="stepgroup-head" aria-expanded={open} onClick={() => setOpen(!open)}>
        <Icon name={now ? 'LoaderCircle' : 'ListChecks'} size={15} className={now ? 'spin blue' : 'dim'} />
        <span className="cut">{text}</span>
        {now && <span className="dim cut">正在：{describeTool(now.name ?? '', now.input ?? {})}</span>}
        {failed > 0 && <span className="stepgroup-failed">{failed} 次失败</span>}
        <Icon name="ChevronRight" size={14} className="chev dim" />
      </button>
      {open && <div className="stepgroup-body">{children}</div>}
      {!open && media.length > 0 && <div className="msg-files">{media}</div>}
    </div>
  );
}

function MessageActions({ at, onCopy, onFork, onRedo, busy }: {
  at: number;
  onCopy: () => void;
  onFork: () => void;
  /** Takes the message and everything after it back, to write it anew. */
  onRedo?: () => void;
  busy?: boolean;
}) {
  return <div className="msg-actions">
    <button type="button" className="icon" aria-label="复制" title="复制" onClick={onCopy}><Icon name="Copy" size={14} /></button>
    {onRedo && <button type="button" className="icon" aria-label="撤回重发" disabled={busy}
      title={busy ? '先中断当前回合，再撤回' : '撤回这条和后面的回复，改好再发'} onClick={onRedo}><Icon name="Undo2" size={14} /></button>}
    <button type="button" className="icon" aria-label="从这里分叉" title="从这里分叉出一个新对话" onClick={onFork}><Icon name="GitFork" size={14} /></button>
    <time title={new Date(at).toLocaleString()}>{formatWhen(at)}</time>
  </div>;
}

export function ChatFeed({ session, events, pendingNeedsYou }: ChatFeedProps) {
  const files = useChatFiles(session.id);
  const {
    showToast,
    openFilePreview,
    revertSessionFile,
    insertIntoComposer,
    openPromptDialog,
    setTerminalOpen,
    runs,
    chatAnchor,
    clearChatAnchor,
    showRun,
  } = useRelay();
  const runByTool = useMemo(
    () => new Map(Object.values(runs).filter(run => run.session_id === session.id && run.tool_use_id).map(run => [run.tool_use_id!, run])),
    [runs, session.id],
  );
  const strays = useStrays(session, events);
  const feedRef = useRef<HTMLDivElement | null>(null);
  const [away, setAway] = useState(false);
  useEffect(() => { setAway(false); }, [session.id]);
  const { menu, openMenu, closeMenu } = useContextMenu();

  const agentCli = session.agent_cli ?? 'claude';
  const agentLabel = AGENT_META[agentCli]?.label ?? 'Claude Code';
  const isNativeNonClaude = session.runner_mode === 'native' && agentCli !== 'claude';

  const fork = useFork();
  const handleForkFromEvent = (eventId: number) => fork(session.id, eventId);

  const askRollback = useRollback();
  const handleRollbackToEvent = (eventId: number, title: string, description: string) =>
    askRollback(session, { to_event_id: eventId }, title, description);
  const running = session.status === 'running';
  const copyMessage = async (text: string) => showToast(await copyToClipboard(text) ? '已复制' : '复制失败');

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
            images: p.images,
            isError: Boolean(p.isError),
          });
          continue;
        }
      }
      top.push(ev);
    }

    return { topEvents: top, resultByToolId: resMap, childrenByParentId: childMap };
  }, [events]);

  const orphanSubagentIds = useMemo(
    () => orphanAgents(topEvents, childrenByParentId.keys(), runByTool.values()),
    [topEvents, childrenByParentId, runByTool],
  );

  useEffect(() => {
    if (!feedRef.current || away) return;
    feedRef.current.scrollTop = feedRef.current.scrollHeight;
  }, [events.length, pendingNeedsYou.length, session.id, away]);
  // Cards and pictures get their height later; stay at the end while the user is there.
  useEffect(() => {
    const feed = feedRef.current;
    if (!feed?.firstElementChild || away) return;
    const grow = new ResizeObserver(() => { feed.scrollTop = feed.scrollHeight; });
    grow.observe(feed.firstElementChild);
    return () => grow.disconnect();
  }, [session.id, away]);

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

  /** The last text of each turn carries the buttons; the ones in between keep the context menu. */
  const turnEnds = useMemo(() => {
    const ends = new Set<number>();
    let last: number | null = null;
    for (const ev of topEvents) {
      if (ev.kind === 'assistant') last = ev.id;
      else if (ev.kind === 'user') { if (last) ends.add(last); last = null; }
    }
    if (last && !running) ends.add(last);
    return ends;
  }, [topEvents, running]);

  const connectionNotices = topEvents.filter(ev => ev.kind === 'system' && (
    ev.payload.code === 'remote_native_abort' || ev.payload.code === 'remote_ssh_disconnected' ||
    String(ev.payload.message ?? '').startsWith('remote ssh session exited')
  ));
  const lastMessage = [...topEvents].reverse().find(item => item.kind === 'user' || item.kind === 'assistant');
  const historical = new Set(connectionNotices.filter(ev => ev.id < (lastMessage?.id ?? 0)).map(ev => ev.id));

  const isSubagent = (ev: SessionEvent) => {
    const tu = ev.payload as Partial<ToolUseEventPayload>;
    return ev.kind === 'tool_use' && (tu.name === 'Agent' || tu.name === 'Task' ||
      childrenByParentId.has(tu.toolUseId ?? '') || runByTool.get(tu.toolUseId ?? '')?.kind === 'subagent');
  };
  const blocks = joinSubagents(groupSteps(topEvents.filter(ev => !historical.has(ev.id) && !isLinkNotice(ev)), isSubagent), isSubagent);

  // Coming from a requirement or a subtask: show the place it is about, not the end of the chat.
  useEffect(() => {
    if (!chatAnchor || chatAnchor.sessionId !== session.id || !topEvents.length) return;
    const exact = chatAnchor.toolUseId ? topEvents.find(ev => ev.kind === 'tool_use' && ev.payload.toolUseId === chatAnchor.toolUseId) : undefined;
    const target = exact ?? [...topEvents].reverse().find(ev => ev.created_at <= chatAnchor.at) ?? topEvents[0];
    const nodes = [...feedRef.current?.querySelectorAll<HTMLElement>('[data-ev]') ?? []];
    const node = nodes.filter(n => Number(n.dataset.ev) <= target.id).pop() ?? nodes[0];
    clearChatAnchor();
    if (!node) return;
    setAway(true);
    window.requestAnimationFrame(() => {
      node.scrollIntoView({ block: 'center' });
      node.classList.add('is-anchor');
      window.setTimeout(() => node.classList.remove('is-anchor'), 2400);
    });
  }, [chatAnchor, session.id, topEvents, clearChatAnchor]);

  let lastSpeaker: 'user' | 'assistant' | null = null;

  /** The name above the first thing the agent does after somebody else spoke. */
  const headerFor = (ev: SessionEvent) => {
    const showHeader = lastSpeaker !== 'assistant' && ev.kind !== 'system';
    if (ev.kind !== 'system') {
      lastSpeaker = 'assistant';
    }

    return showHeader ? (
      <div className="row by">
        <AgentIcon agent={agentCli} size={18} />
        <b>{agentLabel}</b>
        <time>{formatClockTime(ev.created_at)}</time>
        {session.active_subagents > 0 && ev.id === lastAssistantHeaderEventId && (
          <span className="tag blue" style={{ fontSize: 11, padding: '1px 7px' }}>
            <Icon name="Workflow" size={12} />
            {session.active_subagents} 个子任务
          </span>
        )}
      </div>
    ) : null;
  };

  const toolMedia = (ev: SessionEvent) => {
    if (ev.kind !== 'tool_use') return null;
    const { input, toolUseId } = ev.payload as Partial<ToolUseEventPayload>;
    const target = input?.file_path ?? input?.path;
    const file = typeof target === 'string' && mediaKind(target) ? target : null;
    const result = toolUseId ? resultByToolId.get(toolUseId) : undefined;
    const images = result?.images;
    if (images && images.length) return <span key={ev.id} className="msg-files">{images.map((image, i) => <MediaCard key={i} session={session.id}
      file={file?.split('/').at(-1) || `图片 ${i + 1}.${image.format}`} image={image} />)}</span>;
    const refs = new Set([...(file ? [file] : []), ...(result?.content ? fileReferences(result.content.slice(0, 8000)).filter(mediaKind) : [])]);
    return refs.size && files?.media ? <span key={ev.id} className="msg-files">{[...refs].slice(0, 8).map(files.media)}</span> : null;
  };

  const renderEvent = (ev: SessionEvent) => {
    if (ev.kind === 'user') {
      lastSpeaker = 'user';
      const p = ev.payload as Partial<UserEventPayload>;
      const text = p.subtask?.text || p.text || '';
      const redo = () => handleRollbackToEvent(ev.id, '撤回重发？', '撤回这条消息和它后面的全部回复，原文放回输入框。');
      return (
        <div key={ev.id} className="msg msg-user">
        <div
          className={`user ${p.relay && !p.subtask ? 'from-relay' : ''}`}
          onContextMenu={(e) => {
            const items: ContextMenuEntry[] = [
              {
                id: 'copy-user',
                label: '复制消息',
                icon: 'Copy',
                onSelect: () => copyMessage(text),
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
                label: '从这里分叉',
                icon: 'CopyPlus',
                onSelect: () => handleForkFromEvent(ev.id),
              },
              {
                id: 'rollback-user',
                label: '撤回重发',
                icon: 'Undo2',
                danger: true,
                disabled: running,
                onSelect: redo,
              },
            ];
            openMenu(e, items);
          }}
        >
          {p.subtask
            ? <><button type="button" className="subtask-to" onClick={() => showRun(p.subtask!.run_id)}><Icon name="Workflow" size={13} />发给子任务「{p.subtask.title}」</button><MessageText text={p.subtask.text} media={files} /></>
            : p.relay
            ? <details><summary>Saidone 自动发送：{text.split('\n')[0]}</summary>{text}</details>
            : <MessageText text={text} media={files} />}
          {p.flow && p.flow !== 'plain' && <details className="flow-note"><summary>{p.flow === 'direct' ? '直接做，不走流水线' : p.discuss ? '已附带说明：先讨论计划，再拆需求' : '已附带需求拆解说明'}</summary>{flowNote(p.flow, agentCli, p.discuss)}</details>}
        </div>
        {strays.has(ev.id) && <StrayNote part={strays.get(ev.id)!} />}
        <MessageActions at={ev.created_at} busy={running}
          onCopy={() => void copyMessage(text)}
          onFork={() => void handleForkFromEvent(ev.id)}
          onRedo={p.relay ? undefined : redo} />
        </div>
      );
    }

    if (ev.kind === 'usage' || ev.kind === 'gate') {
      return null;
    }

    const header = headerFor(ev);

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
        <div key={ev.id} className="msg">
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
                  label: '从这里分叉',
                  icon: 'CopyPlus',
                  onSelect: () => handleForkFromEvent(ev.id),
                },
                {
                  id: 'rollback-assistant',
                  label: '撤回这条之后的内容',
                  icon: 'Undo2',
                  danger: true,
                  onSelect: () =>
                    handleRollbackToEvent(
                      ev.id,
                      '撤回这条之后的内容？',
                      '这条回复会留下，之后的消息都撤回。',
                    ),
                },
              ];
              openMenu(e, items);
            }}
          >
            <MarkdownBlock text={mdText} onCopy={showToast} files={files} />
          </div>
          {turnEnds.has(ev.id) && <MessageActions at={ev.created_at}
            onCopy={() => void copyMessage(mdText)} onFork={() => void handleForkFromEvent(ev.id)} />}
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
      const isFileEdit =
        tu.name === 'Edit' || tu.name === 'Write' || tu.name === 'MultiEdit';
      const targetSummary = describeTool(tu.name, tu.input ?? {});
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
                <span className={`dim cut ${targetSummary === tu.input.description ? '' : 'mono'}`}>{targetSummary}</span>
                {result && (
                  <span className={`push ${result.isError ? 'small red' : 'step-ok'}`} title={result.isError ? undefined : '完成'}>
                    {result.isError ? '失败' : <Icon name="Check" size={13} />}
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
            {toolMedia(ev)}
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
      // Bookkeeping of Claude Code with something to read: a summary, long output.
      if (typeof ev.payload.detail === 'string') {
        return (
          <details key={ev.id} className="thinking-block">
            <summary>
              <Icon name={p.code === 'claude_context_compacted' ? 'Archive' : p.code === 'claude_command_output' ? 'Terminal' : 'FileText'} size={14} />
              <span className={`cut ${p.level === 'warn' ? 'orange' : ''}`}>{p.message}</span>
              <Icon name="ChevronRight" size={13} className="chev dim push" />
            </summary>
            <div className="thinking-body">{ev.payload.detail}</div>
          </details>
        );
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
  };

  return (
    <>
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

          {topEvents.length === 0 && orphanSubagentIds.length === 0 && (
            <div className="empty-state">
              <div style={{ display: 'inline-flex', marginBottom: 10 }}>
                <AgentIcon agent={agentCli} size={28} />
              </div>
              <h3>对话已就绪</h3>
              <p className="small">
                在下面说要改什么。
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
          {blocks.map((block, blockIndex) => {
            if (isSubagent(block[0])) return (
              <div key={block[0].id} data-ev={block[0].id}>
                {headerFor(block[0])}
                <SubagentList calls={block.map((ev): SubagentCall => {
                  const use = ev.payload as Partial<ToolUseEventPayload>;
                  const id = use.toolUseId ?? String(ev.id);
                  return { id, use, result: resultByToolId.get(id), children: childrenByParentId.get(id) ?? [], run: runByTool.get(id) };
                })} />
              </div>
            );
            if (block.length === 1) return <div key={block[0].id} data-ev={block[0].id}>{renderEvent(block[0])}</div>;
            const header = headerFor(block.find(ev => ev.kind !== 'system') ?? block[0]);
            return (
              <div key={`steps-${block[0].id}`} data-ev={block[0].id}>
                {header}
                <StepGroup steps={block} results={resultByToolId}
                  media={block.map(toolMedia).filter(Boolean)}
                  live={session.status === 'running' && blockIndex === blocks.length - 1}>
                  {block.map(renderEvent)}
                </StepGroup>
              </div>
            );
          })}

          {orphanSubagentIds.length > 0 && <SubagentList calls={orphanSubagentIds.map(id => ({ id, children: childrenByParentId.get(id) ?? [], run: runByTool.get(id) }))} />}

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
                  ? `进行中，${session.active_subagents} 个子任务一起做`
                  : '进行中…'}
              </span>
            </div>
          )}

          {pendingNeedsYou.map((item) => (
            <div key={item.id} className={`card ${departs(item) ? '' : item.kind === 'blocked' ? 'err' : item.kind === 'permission' ? 'warn' : ''}`}><NeedCard need={item} inChat /></div>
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
