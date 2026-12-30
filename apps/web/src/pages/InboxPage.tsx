import { useMemo, useState } from 'react';
import type { NeedsYouItem, NeedsYouKind, Session } from '@relay/shared';
import { Icon } from '../components/Icon';
import type { IconName } from '../components/icons';
import { PermissionCard } from '../components/PermissionCard';
import { useRelay } from '../store/RelayContext';
import { formatClockTime, formatShortId } from '../utils/format';

type InboxFilter = '全部' | '待授权' | '待澄清' | '阻塞' | '待验收';

const KIND_META: Record<
  NeedsYouKind,
  { filter: InboxFilter; label: string; tagClass: string; icon: IconName }
> = {
  permission: { filter: '待授权', label: '待授权', tagClass: 'orange', icon: 'ShieldAlert' },
  question: {
    filter: '待澄清',
    label: '待澄清',
    tagClass: 'orange',
    icon: 'MessageCircleQuestion',
  },
  blocked: { filter: '阻塞', label: '已阻塞', tagClass: 'red', icon: 'CircleAlert' },
  review: { filter: '待验收', label: '待验收', tagClass: 'orange', icon: 'CircleDashed' },
};

const FILTERS: InboxFilter[] = ['全部', '待授权', '待澄清', '阻塞', '待验收'];

function describeSyntheticSource(sessionId: string): string {
  if (sessionId.startsWith('train:')) return '发布班车调度';
  if (sessionId.startsWith('task:')) return '需求池任务';
  if (sessionId.startsWith('project:')) return '项目级任务拆解';
  return '关联任务';
}

function InboxCard({
  item,
  session,
  hasRealSession,
  projectName,
}: {
  item: NeedsYouItem;
  session?: Session;
  hasRealSession: boolean;
  projectName: string;
}) {
  const { resolveNeedsYou, selectSession, setActivePage, setTerminalOpen } = useRelay();
  const meta = KIND_META[item.kind] ?? KIND_META.blocked;
  const payload = (item.payload ?? {}) as Record<string, unknown>;
  const rawToolInput = payload.toolInput ?? payload.tool_input ?? payload.input;
  const toolInput = (
    rawToolInput && typeof rawToolInput === 'object' && !Array.isArray(rawToolInput)
      ? rawToolInput
      : {}
  ) as Record<string, unknown>;

  const options = Array.isArray(payload.options)
    ? payload.options.filter((x): x is string => typeof x === 'string')
    : [];
  const [answerText, setAnswerText] = useState(options[0] ?? '');
  const [busy, setBusy] = useState(false);

  const summary =
    typeof payload.reason === 'string' && payload.reason
      ? payload.reason
      : typeof payload.message === 'string' && payload.message
        ? payload.message
        : typeof payload.detail === 'string' && payload.detail
          ? payload.detail
          : typeof payload.question === 'string' && payload.question
            ? payload.question
            : typeof payload.summary === 'string' && payload.summary
              ? payload.summary
              : '等待你的确认或处理后才能继续推进。';

  const detail =
    typeof payload.detail === 'string' && payload.detail && payload.detail !== summary
      ? payload.detail
      : null;

  const command =
    typeof payload.command === 'string' && payload.command
      ? payload.command
      : typeof toolInput.command === 'string' && toolInput.command
        ? toolInput.command
        : typeof toolInput.cmd === 'string' && toolInput.cmd
          ? toolInput.cmd
          : null;

  const filePath =
    typeof payload.filePath === 'string' && payload.filePath
      ? payload.filePath
      : typeof payload.file_path === 'string' && payload.file_path
        ? payload.file_path
        : typeof payload.path === 'string' && payload.path
          ? payload.path
          : typeof toolInput.filePath === 'string' && toolInput.filePath
            ? toolInput.filePath
            : typeof toolInput.file_path === 'string' && toolInput.file_path
              ? toolInput.file_path
              : typeof toolInput.path === 'string' && toolInput.path
                ? toolInput.path
                : null;

  const target =
    typeof payload.target === 'string' && payload.target
      ? payload.target
      : typeof toolInput.target === 'string' && toolInput.target
        ? toolInput.target
        : null;

  const branch =
    typeof payload.branchName === 'string' && payload.branchName
      ? payload.branchName
      : typeof payload.branch === 'string' && payload.branch
        ? payload.branch
        : typeof payload.trainBranch === 'string' && payload.trainBranch
          ? payload.trainBranch
          : null;

  const act = async (
    decision: 'approve' | 'deny' | 'answer' | 'accept' | 'retry' | 'dismiss',
    answer?: string,
  ) => {
    setBusy(true);
    try {
      await resolveNeedsYou(
        item.id,
        { decision, answer },
        decision === 'dismiss' ? 'dismissed' : 'resolved',
      );
    } finally {
      setBusy(false);
    }
  };

  const isPending = item.status === 'pending';
  const sessionTitle = session?.title || describeSyntheticSource(item.session_id);
  const canOpenTerminal = Boolean(hasRealSession && session?.runner_mode === 'native');

  const navButton = hasRealSession ? (
    <button
      type="button"
      className="btn tint tiny"
      onClick={() => selectSession(item.session_id, true)}
    >
      <Icon name="ArrowUpRight" size={13} />
      跳转对应会话
    </button>
  ) : (
    <button
      type="button"
      className="btn tint tiny"
      onClick={() => setActivePage('pool')}
    >
      <Icon name="Layers3" size={13} />
      前往需求池
    </button>
  );

  return (
    <div className="box" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
      <div className="row spread">
        <span
          className={`tag ${
            isPending ? meta.tagClass : item.status === 'dismissed' ? '' : 'green'
          }`}
        >
          <Icon
            name={
              isPending
                ? meta.icon
                : item.status === 'dismissed'
                  ? 'Ban'
                  : 'CircleCheck'
            }
            size={13}
          />
          {isPending ? meta.label : item.status === 'dismissed' ? '已忽略' : '已处理'}
        </span>
        <small className="mono">
          #{formatShortId(item.session_id)} · {projectName} · {formatClockTime(item.created_at)}
        </small>
      </div>

      {item.kind === 'permission' ? (
        <>
          <div className="small">
            来自{hasRealSession ? '会话' : '来源'}：{sessionTitle}
          </div>
          <PermissionCard
            item={item}
            onResolve={(id, decision) => resolveNeedsYou(id, { decision })}
            onOpenTerminal={
              canOpenTerminal
                ? () => {
                    selectSession(item.session_id, true);
                    setTerminalOpen(true);
                  }
                : undefined
            }
          />
          <div className="row spread wrap" style={{ marginTop: 'auto', paddingTop: 6 }}>
            <small className="cut mono">{branch || item.kind}</small>
            <div className="row wrap" style={{ gap: 6 }}>
              {isPending && (
                <button
                  type="button"
                  className="btn tiny"
                  disabled={busy}
                  onClick={() => void act('dismiss')}
                >
                  忽略
                </button>
              )}
              {navButton}
            </div>
          </div>
        </>
      ) : (
        <>
          <div style={{ marginTop: 4 }}>
            <h3 style={{ marginBottom: 4 }}>{item.title}</h3>
            <div className="small" style={{ marginBottom: 8 }}>
              来自{hasRealSession ? '会话' : '来源'}：{sessionTitle}
            </div>
            <p style={{ margin: 0 }}>{summary}</p>
            {detail && (
              <p className="small" style={{ margin: '6px 0 0', color: 'var(--muted)' }}>
                {detail}
              </p>
            )}
          </div>

          {(command || filePath || target) && (
            <pre
              className="logtext"
              style={{ marginLeft: 0, border: '1px solid #f0d5c8' }}
            >
              {command && <div>$ {command}</div>}
              {filePath && <div>path: {filePath}</div>}
              {target && target !== command && target !== filePath && (
                <div>target: {target}</div>
              )}
            </pre>
          )}

          {isPending && item.kind === 'question' && (
            <div>
              {options.length > 0 && (
                <div className="row wrap" style={{ gap: 6, marginBottom: 8 }}>
                  {options.map((opt) => (
                    <button
                      key={opt}
                      type="button"
                      className={`btn tiny ${answerText === opt ? 'tint' : ''}`}
                      onClick={() => setAnswerText(opt)}
                    >
                      {opt}
                    </button>
                  ))}
                </div>
              )}
              <input
                type="text"
                value={answerText}
                onChange={(e) => setAnswerText(e.target.value)}
                placeholder="输入回答或选择上方选项…"
              />
            </div>
          )}

          <div className="row spread wrap" style={{ marginTop: 'auto', paddingTop: 6 }}>
            <small className="cut mono">{branch || item.kind}</small>
            <div className="row wrap" style={{ gap: 6 }}>
              {isPending && item.kind === 'question' && (
                <button
                  type="button"
                  className="btn primary tiny"
                  disabled={busy || !answerText.trim()}
                  onClick={() => void act('answer', answerText.trim())}
                >
                  <Icon name="ArrowUp" size={13} />
                  提交回答
                </button>
              )}

              {isPending && item.kind === 'review' && (
                <button
                  type="button"
                  className="btn primary tiny"
                  disabled={busy}
                  onClick={() => void act('accept')}
                >
                  <Icon name="CheckCheck" size={13} />
                  标记已验收
                </button>
              )}

              {isPending && item.kind === 'blocked' && (
                <button
                  type="button"
                  className="btn primary tiny"
                  disabled={busy}
                  onClick={() => void act('retry')}
                >
                  <Icon name="RotateCcw" size={13} />
                  重试
                </button>
              )}

              {isPending && (
                <button
                  type="button"
                  className="btn tiny"
                  disabled={busy}
                  onClick={() => void act('dismiss')}
                >
                  忽略
                </button>
              )}

              {navButton}
            </div>
          </div>
        </>
      )}
    </div>
  );
}

export function InboxPage() {
  const {
    needsYou,
    sessions,
    projects,
    notifPermission,
    requestDesktopNotification,
  } = useRelay();

  const [filter, setFilter] = useState<InboxFilter>('全部');
  const [showResolved, setShowResolved] = useState(false);

  const sessionMap = useMemo(() => new Map(sessions.map((s) => [s.id, s])), [sessions]);
  const projectMap = useMemo(() => new Map(projects.map((p) => [p.id, p])), [projects]);

  const pendingItems = useMemo(
    () => needsYou.filter((n) => n.status === 'pending'),
    [needsYou],
  );
  const visiblePool = useMemo(
    () => (showResolved ? needsYou : pendingItems),
    [needsYou, pendingItems, showResolved],
  );

  const filteredItems = useMemo(() => {
    if (filter === '全部') return visiblePool;
    return visiblePool.filter((n) => KIND_META[n.kind]?.filter === filter);
  }, [visiblePool, filter]);

  const notifLabel =
    notifPermission === 'granted'
      ? '桌面通知已开启'
      : notifPermission === 'denied'
        ? '通知权限被禁用'
        : notifPermission === 'unsupported'
          ? '浏览器不支持通知'
          : '开启桌面通知';

  return (
    <section className="page">
      <div className="pageinner">
        <div className="row pagehead spread wrap">
          <div>
            <h2>{pendingItems.length} 项需要你处理</h2>
            <p>授权、澄清、阻塞和验收集中处理，拒绝人工轮询终端。</p>
          </div>
          <div className="row wrap">
            <button
              type="button"
              className="btn"
              onClick={() => setShowResolved((v) => !v)}
            >
              {showResolved ? '仅看未处理' : '查看已处理历史'}
            </button>
            <button
              type="button"
              className={`btn ${notifPermission === 'granted' ? 'tint' : ''}`}
              disabled={notifPermission === 'unsupported'}
              onClick={() => void requestDesktopNotification()}
            >
              <Icon
                name="Bell"
                size={15}
                className={notifPermission === 'granted' ? 'blue' : ''}
              />
              {notifLabel}
            </button>
          </div>
        </div>

        <div className="filters">
          {FILTERS.map((f) => {
            const count =
              f === '全部'
                ? visiblePool.length
                : visiblePool.filter((n) => KIND_META[n.kind]?.filter === f).length;
            return (
              <button
                key={f}
                type="button"
                className={filter === f ? 'sel' : ''}
                onClick={() => setFilter(f)}
              >
                {f}
                {count > 0 && <span className="small" style={{ marginLeft: 2 }}>({count})</span>}
              </button>
            );
          })}
        </div>

        {filteredItems.length > 0 ? (
          <div className="grid">
            {filteredItems.map((item) => {
              const hasRealSession = sessionMap.has(item.session_id);
              const sess = sessionMap.get(item.session_id);
              const proj = sess ? projectMap.get(sess.project_id) : undefined;
              return (
                <InboxCard
                  key={item.id}
                  item={item}
                  session={sess}
                  hasRealSession={hasRealSession}
                  projectName={proj?.name || '本地项目'}
                />
              );
            })}
          </div>
        ) : (
          <div className="box empty-state">
            <h3>当前没有待处理事项</h3>
            <p className="small">
              当 Claude 触发权限请求、需要澄清或等待验收时，会通过 SSE 实时推送至此并触发桌面通知。
            </p>
          </div>
        )}
      </div>
    </section>
  );
}
