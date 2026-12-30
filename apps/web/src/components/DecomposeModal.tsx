import { useMemo, useState } from 'react';
import type { DecomposeDraftTask, DecomposeTasksResponse, Task } from '@relay/shared';
import { batchCreateTasks, decomposeTasks } from '../api/wave23Api';
import { Icon } from './Icon';

export interface DecomposeModalProps {
  open: boolean;
  projectId: string;
  trainId?: string | null;
  sessionId?: string;
  useMock?: boolean;
  onEnqueued: (tasks: Task[]) => void;
  onClose: () => void;
  onNotify?: (message: string) => void;
}

const PRIORITY_LABEL: Record<1 | 2 | 3, { text: string; tagClass: string }> = {
  1: { text: 'P1 高', tagClass: 'red' },
  2: { text: 'P2 中', tagClass: 'orange' },
  3: { text: 'P3 低', tagClass: '' },
};

export function DecomposeModal({
  open,
  projectId,
  trainId = null,
  sessionId,
  useMock = false,
  onEnqueued,
  onClose,
  onNotify,
}: DecomposeModalProps) {
  const [brief, setBrief] = useState('');
  const [loading, setLoading] = useState(false);
  const [enqueuing, setEnqueuing] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [result, setResult] = useState<DecomposeTasksResponse | null>(null);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());

  const selectedDrafts = useMemo(() => {
    if (!result) return [];
    return result.drafts.filter((d) => selectedIds.has(d.tempId));
  }, [result, selectedIds]);

  const selectedHasCycle = useMemo(() => {
    if (selectedDrafts.length === 0) return false;
    const inDegree = new Map<string, number>();
    const adj = new Map<string, string[]>();
    for (const draft of selectedDrafts) {
      inDegree.set(draft.tempId, 0);
      adj.set(draft.tempId, []);
    }
    for (const draft of selectedDrafts) {
      const seenDeps = new Set<string>();
      for (const dep of draft.dependsOnTempIds) {
        if (!selectedIds.has(dep) || seenDeps.has(dep)) continue;
        seenDeps.add(dep);
        adj.get(dep)?.push(draft.tempId);
        inDegree.set(draft.tempId, (inDegree.get(draft.tempId) ?? 0) + 1);
      }
    }
    const queue: string[] = [];
    for (const [id, deg] of inDegree) {
      if (deg === 0) queue.push(id);
    }
    let visited = 0;
    while (queue.length > 0) {
      const curr = queue.shift()!;
      visited += 1;
      for (const next of adj.get(curr) ?? []) {
        const nextDeg = (inDegree.get(next) ?? 0) - 1;
        inDegree.set(next, nextDeg);
        if (nextDeg === 0) queue.push(next);
      }
    }
    return visited < selectedDrafts.length;
  }, [selectedDrafts, selectedIds]);

  if (!open) return null;

  const handleDecompose = async () => {
    if (!brief.trim()) {
      setErrorMsg('请先输入一段需求背景、目标或拆解要点。');
      return;
    }
    setErrorMsg(null);
    setLoading(true);
    try {
      const res = await decomposeTasks(
        {
          project_id: projectId,
          session_id: sessionId,
          brief: brief.trim(),
        },
        useMock,
      );
      setResult(res);
      setSelectedIds(new Set(res.drafts.map((d) => d.tempId)));
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  const toggleSelect = (tempId: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(tempId)) next.delete(tempId);
      else next.add(tempId);
      return next;
    });
  };

  const toggleAll = () => {
    if (!result) return;
    if (selectedIds.size === result.drafts.length) {
      setSelectedIds(new Set());
    } else {
      setSelectedIds(new Set(result.drafts.map((d) => d.tempId)));
    }
  };

  const handleEnqueue = async () => {
    if (!result || selectedDrafts.length === 0) return;
    setErrorMsg(null);
    setEnqueuing(true);
    try {
      const created = await batchCreateTasks(
        {
          project_id: projectId,
          train_id: trainId,
          tasks: selectedDrafts.map((draft: DecomposeDraftTask) => ({
            temp_id: draft.tempId,
            title: draft.title,
            description: draft.needsClarification && draft.clarificationQuestion
              ? `${draft.description}\n\n[待澄清] ${draft.clarificationQuestion}`
              : draft.description,
            acceptance: draft.acceptance,
            depends_on: draft.dependsOnTempIds.filter((dep) => selectedIds.has(dep)),
            priority: draft.priority,
            exec_mode: draft.exec_mode,
          })),
        },
        useMock,
      );
      onEnqueued(created);
      onNotify?.(`已批量入池 ${created.length} 项子任务`);
      setBrief('');
      setResult(null);
      setSelectedIds(new Set());
      onClose();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setEnqueuing(false);
    }
  };

  return (
    <div
      className="overlay"
      onClick={(e) => {
        if (e.target === e.currentTarget && !loading && !enqueuing) onClose();
      }}
    >
      <section className="modal wide" role="dialog" aria-modal="true" aria-label="批量需求温热拆解">
        <div className="row spread modalhead">
          <div className="row">
            <Icon name="WandSparkles" size={19} className="blue" />
            <h2>批量需求温热拆解</h2>
          </div>
          <button
            type="button"
            className="icon"
            aria-label="关闭"
            disabled={loading || enqueuing}
            onClick={onClose}
          >
            <Icon name="X" size={17} />
          </button>
        </div>

        <div className="guide" style={{ marginBottom: 14, padding: '12px 15px' }}>
          <h3 style={{ fontSize: 14, marginBottom: 3 }}>复用温热主会话 · 后端 0-Token 校验</h3>
          <p style={{ margin: 0, fontSize: 12.5 }}>
            由主会话一次性产出结构化子任务草案，后端纯代码执行 Schema 校验与依赖环检测；信息不足项自动标为「待澄清」，由你勾选后再批量入池。
          </p>
        </div>

        <label className="field" style={{ marginTop: 0 }}>
          需求描述（支持粘贴整段 PRD、多行清单或 Issue 摘要）
          <textarea
            rows={4}
            value={brief}
            onChange={(e) => setBrief(e.target.value)}
            placeholder="例如：为订单系统补充退款全流程支持，包括订单列表展示退款状态、详情页退款进度时间轴、导出 CSV 增加退款列，并兼容历史订单缺失字段……"
            disabled={loading || enqueuing}
          />
        </label>

        <div className="row spread wrap" style={{ marginTop: 10, marginBottom: 14 }}>
          <span className="small">
            {sessionId ? `复用会话 #${sessionId.slice(0, 8)}` : '自动选择当前项目温热上下文'}
          </span>
          <button
            type="button"
            className="btn primary"
            disabled={loading || enqueuing || !brief.trim()}
            onClick={() => void handleDecompose()}
          >
            {loading ? (
              <Icon name="LoaderCircle" size={14} className="spin" />
            ) : (
              <Icon name="WandSparkles" size={14} />
            )}
            {loading ? '正在拆解并校验依赖…' : result ? '重新拆解预览' : '生成拆解预览'}
          </button>
        </div>

        {errorMsg && (
          <div className="card err" style={{ marginTop: 0, marginBottom: 12, padding: '10px 12px' }}>
            <div className="row" style={{ gap: 7 }}>
              <Icon name="CircleAlert" size={15} className="red" />
              <span style={{ fontSize: 12.5, color: 'var(--red)' }}>{errorMsg}</span>
            </div>
          </div>
        )}

        {result && (
          <div style={{ marginTop: 6 }}>
            {selectedHasCycle ? (
              <div
                className="card err"
                style={{ marginTop: 0, marginBottom: 12, padding: '11px 14px' }}
              >
                <div className="row" style={{ gap: 8, marginBottom: 3 }}>
                  <Icon name="OctagonAlert" size={16} className="red" />
                  <strong style={{ fontSize: 13, color: 'var(--red)' }}>
                    检测到依赖环告警（Cycle Detected）
                  </strong>
                </div>
                <p style={{ margin: 0, fontSize: 12.5, color: '#7a353b' }}>
                  当前已勾选的子任务中存在循环前置依赖，请取消勾选冲突节点或调整需求描述后重新拆解，防止调度死锁。
                </p>
              </div>
            ) : result.hasCycle && selectedDrafts.length > 0 ? (
              <div
                className="card ok"
                style={{ marginTop: 0, marginBottom: 12, padding: '10px 14px' }}
              >
                <div className="row" style={{ gap: 8 }}>
                  <Icon name="CircleCheck" size={15} className="green" />
                  <span style={{ fontSize: 12.5 }}>
                    已取消勾选冲突节点，当前选中的 {selectedDrafts.length} 项子任务无循环依赖，可安全入池。
                  </span>
                </div>
              </div>
            ) : null}

            {result.clarificationsCreated > 0 && (
              <div
                className="card warn"
                style={{ marginTop: 0, marginBottom: 12, padding: '10px 14px' }}
              >
                <div className="row" style={{ gap: 8 }}>
                  <Icon name="MessageCircleQuestion" size={15} className="orange" />
                  <span style={{ fontSize: 12.5, color: '#7d4d0e' }}>
                    发现 {result.clarificationsCreated} 项信息不足的子任务，已标记「待澄清」并可同步推送至待我处理。
                  </span>
                </div>
              </div>
            )}

            <div className="row spread" style={{ marginBottom: 8 }}>
              <strong style={{ fontSize: 13.5 }}>
                拆解草案（共 {result.drafts.length} 项 · 已选 {selectedDrafts.length} 项）
              </strong>
              <button type="button" className="textbtn" onClick={toggleAll}>
                {selectedIds.size === result.drafts.length ? '取消全选' : '全选所有子任务'}
              </button>
            </div>

            <div
              className="stack"
              style={{ gap: 8, maxHeight: '36vh', overflow: 'auto', paddingRight: 2 }}
            >
              {result.drafts.map((draft) => {
                const checked = selectedIds.has(draft.tempId);
                const prio = PRIORITY_LABEL[draft.priority] ?? PRIORITY_LABEL[2];
                return (
                  <label
                    key={draft.tempId}
                    className="box"
                    style={{
                      display: 'flex',
                      alignItems: 'flex-start',
                      gap: 11,
                      padding: '12px 14px',
                      cursor: 'pointer',
                      borderColor: checked ? '#bab1fa' : 'var(--line)',
                      background: checked ? '#faf9ff' : 'white',
                    }}
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() => toggleSelect(draft.tempId)}
                      style={{ marginTop: 3 }}
                    />
                    <div className="grow">
                      <div className="row wrap" style={{ gap: 7, marginBottom: 4 }}>
                        <code style={{ fontWeight: 600 }}>{draft.tempId}</code>
                        <strong style={{ fontSize: 13.5 }}>{draft.title}</strong>
                        <span className={`tag ${prio.tagClass}`}>{prio.text}</span>
                        <span className="tag">
                          {draft.exec_mode === 'worktree' ? '独立 Worktree' : 'Subagent'}
                        </span>
                        {draft.needsClarification && (
                          <span className="tag orange">
                            <Icon name="MessageCircleQuestion" size={11} />
                            待澄清
                          </span>
                        )}
                      </div>

                      <div className="small" style={{ color: '#67655d', marginBottom: 5 }}>
                        {draft.description}
                      </div>

                      {draft.dependsOnTempIds.length > 0 && (
                        <div className="row wrap small" style={{ gap: 5, marginBottom: 5 }}>
                          <Icon name="GitFork" size={12} className="muted" />
                          <span>前置依赖：</span>
                          {draft.dependsOnTempIds.map((dep) => (
                            <code key={dep}>{dep}</code>
                          ))}
                        </div>
                      )}

                      {draft.needsClarification && draft.clarificationQuestion && (
                        <div
                          className="small"
                          style={{
                            padding: '6px 9px',
                            borderRadius: 7,
                            background: '#fff7e6',
                            color: '#8f5209',
                            border: '1px solid #f4dfb6',
                            marginBottom: 5,
                          }}
                        >
                          待澄清问题：{draft.clarificationQuestion}
                        </div>
                      )}

                      {draft.acceptance.length > 0 && (
                        <div className="row wrap small" style={{ gap: 6 }}>
                          <Icon name="ListChecks" size={12} className="green" />
                          <span>验收：{draft.acceptance.join(' · ')}</span>
                        </div>
                      )}
                    </div>
                  </label>
                );
              })}
            </div>
          </div>
        )}

        <div className="actions">
          <button
            type="button"
            className="btn"
            disabled={loading || enqueuing}
            onClick={onClose}
          >
            取消
          </button>
          <button
            type="button"
            className="btn primary"
            disabled={
              loading ||
              enqueuing ||
              !result ||
              selectedDrafts.length === 0 ||
              selectedHasCycle
            }
            onClick={() => void handleEnqueue()}
          >
            {enqueuing ? (
              <Icon name="LoaderCircle" size={14} className="spin" />
            ) : (
              <Icon name="ListPlus" size={14} />
            )}
            {enqueuing
              ? '正在批量入池…'
              : `一键批量入池（${selectedDrafts.length} 项）`}
          </button>
        </div>
      </section>
    </div>
  );
}
