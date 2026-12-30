import { listTasks } from '../api/wave23Api';
import type { Task } from '@relay/shared';
import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import type {
  MissedPolicy,
  Project,
  RunnerInfo,
  Schedule,
  ScheduleDryRunResult,
} from '@relay/shared';
import {
  createSchedule,
  deleteSchedule,
  dryRunSchedule,
  listSchedules,
  runScheduleNow,
  updateSchedule,
} from '../api/wave23Api';
import { Icon } from '../components/Icon';
import { useRelay } from '../store/RelayContext';
import { formatClockTime } from '../utils/format';

export interface AutomationPageProps {
  project: Project | null;
  runners: RunnerInfo[];
  dailyBudgetUsd: number;
  dailySpentUsd: number;
  useMock: boolean;
  onOpenBudgetModal?: () => void;
  onNotify?: (message: string) => void;
}

const CRON_PRESETS: Array<{ label: string; expr: string }> = [
  { label: '工作日 09:30', expr: '30 9 * * 1-5' },
  { label: '每晚 22:00', expr: '0 22 * * *' },
  { label: '每周五 18:00', expr: '0 18 * * 5' },
  { label: '每 2 小时', expr: '0 */2 * * *' },
];

function describeCron(expr: string): string {
  const match = CRON_PRESETS.find((p) => p.expr === expr.trim());
  return match ? match.label : expr;
}

function formatDateTime(ts: number | null): string {
  if (!ts) return '尚未触发';
  const d = new Date(ts);
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${mm}-${dd} ${formatClockTime(ts)}`;
}

export function AutomationPage({
  project,
  runners,
  dailyBudgetUsd,
  dailySpentUsd,
  useMock,
  onOpenBudgetModal,
  onNotify,
}: AutomationPageProps) {
  const { openPromptDialog, lastTaskSse, setActivePage, selectSession } = useRelay();
  const [queue, setQueue] = useState<Task[]>([]);
  useEffect(() => {
    let stale = false;
    setQueue([]);
    if (project && !project.remote_host_id) listTasks(project.id, useMock).then(items => {
      if (!stale) setQueue(items.filter(t => t.runner_mode === 'api_sdk' && !t.context?.remoteHostId &&
        (t.session_id || (t.status === 'ready' && t.depends_on.every(id => items.some(dep =>
          dep.id === id && ['done','boarded'].includes(dep.status)))))));
    }).catch(() => { if (!stale) onNotify?.('无法加载自动化队列'); });
    return () => { stale = true; };
  }, [project?.id, lastTaskSse, useMock]);
  const [schedules, setSchedules] = useState<Schedule[]>([]);
  const [loading, setLoading] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);

  const [editorSchedule, setEditorSchedule] = useState<Schedule | 'new' | null>(null);
  const [dryRunResult, setDryRunResult] = useState<{
    scheduleName: string;
    result: ScheduleDryRunResult;
  } | null>(null);

  const apiSdkRunner = useMemo(
    () => runners.find((r) => r.mode === 'api_sdk'),
    [runners],
  );
  const apiSdkAvailable = Boolean(apiSdkRunner?.available);
  const canExecuteUnattended = apiSdkAvailable || useMock;

  const safeBudget = dailyBudgetUsd > 0 ? dailyBudgetUsd : 12;
  const spentPct = Math.min(100, Math.round((dailySpentUsd / safeBudget) * 100));
  const budgetBarColor =
    spentPct >= 100 ? 'var(--red)' : spentPct >= 80 ? 'var(--orange)' : 'var(--accent)';

  const reloadSchedules = useCallback(async () => {
    if (!project) {
      setSchedules([]);
      return;
    }
    setLoading(true);
    try {
      const items = await listSchedules(project.id, useMock);
      setSchedules(items);
    } catch (err) {
      onNotify?.(`加载定时计划失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setLoading(false);
    }
  }, [project, useMock, onNotify]);

  useEffect(() => {
    void reloadSchedules();
  }, [reloadSchedules]);

  const handleToggleEnabled = async (sched: Schedule) => {
    if (!sched.enabled && !canExecuteUnattended) {
      onNotify?.('未配置 ANTHROPIC_API_KEY / 云凭据，按合规红线禁止启用定时无人值守。');
      return;
    }
    setBusyId(sched.id);
    try {
      const updated = await updateSchedule(sched.id, { enabled: !sched.enabled }, useMock);
      setSchedules((prev) => prev.map((s) => (s.id === updated.id ? updated : s)));
      onNotify?.(updated.enabled ? `已启用计划「${updated.name}」` : `已暂停计划「${updated.name}」`);
    } catch (err) {
      onNotify?.(`切换状态失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusyId(null);
    }
  };

  const handleDryRun = async (sched: Schedule) => {
    setBusyId(sched.id);
    try {
      const res = await dryRunSchedule(sched.id, useMock);
      setDryRunResult({ scheduleName: sched.name, result: res });
    } catch (err) {
      onNotify?.(`预演触发失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusyId(null);
    }
  };

  const handleRunNow = async (sched: Schedule) => {
    if (!canExecuteUnattended) {
      onNotify?.('请先配置官方 API Key / Bedrock / Vertex 凭据再触发无人值守任务。');
      return;
    }
    setBusyId(sched.id);
    try {
      const res = await runScheduleNow(sched.id, useMock);
      onNotify?.(
        res.message ??
          (res.startedTaskIds.length > 0
            ? `已立即触发 ${res.startedTaskIds.length} 项任务`
            : '当前没有符合条件的待办任务'),
      );
      void reloadSchedules();
    } catch (err) {
      onNotify?.(`立即触发失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusyId(null);
    }
  };

  const handleDelete = (sched: Schedule) => {
    openPromptDialog({
      mode: 'confirm',
      danger: true,
      title: '删除定时计划',
      description: `确定要删除定时计划「${sched.name}」（${sched.cron_expr}）吗？此操作不可撤销。`,
      confirmLabel: '确认删除',
      onConfirm: async () => {
        setBusyId(sched.id);
        try {
          await deleteSchedule(sched.id, useMock);
          setSchedules((prev) => prev.filter((s) => s.id !== sched.id));
          onNotify?.(`已删除定时计划「${sched.name}」`);
        } catch (err) {
          onNotify?.(`删除计划失败：${err instanceof Error ? err.message : String(err)}`);
        } finally {
          setBusyId(null);
        }
      },
    });
  };

  return (
    <section className="page">
      <div className="pageinner">
        <div className="row wrap flow-panel">
          <button className="btn tiny" onClick={() => setActivePage('pool')}>← 需求池</button>
          {project?.remote_host_id ? 'SSH 项目仅支持手动启动，请在需求池选择任务。' :
            '待领取 ' + queue.filter(t => t.status === 'ready').length + ' 项'}
          {queue.slice(0, 5).map(t => <button key={t.id} className="btn tiny cut"
            onClick={() => t.session_id ? selectSession(t.session_id) : setActivePage('pool')}>
            {t.session_id ? '打开对话 · ' : ''}{t.title}</button>)}
        </div>
        {/* Page Header */}
        <div className="row pagehead spread wrap" style={{ gap: 14 }}>
          <div>
            <h2>自动化</h2>
            <p>
              按计划从需求池领取就绪的 API 任务，每项任务会在工作台新建独立对话。
            </p>
          </div>

          <div className="row wrap" style={{ gap: 8 }}>
            <button
              type="button"
              className="btn"
              disabled={loading}
              onClick={() => void reloadSchedules()}
            >
              <Icon name="RotateCcw" size={14} className={loading ? 'spin' : ''} />
              刷新
            </button>
            <button
              type="button"
              className="btn primary"
              disabled={!project || !!project.remote_host_id}
              onClick={() => setEditorSchedule('new')}
            >
              <Icon name="Plus" size={14} />
              新建计划
            </button>
          </div>
        </div>

        {/* Red Line 1: Hard Compliance Boundary Card */}
        <div
          className={`card ${apiSdkAvailable ? '' : 'warn'}`}
          style={{
            marginTop: 0,
            marginBottom: 16,
            padding: '15px 18px',
            background: apiSdkAvailable ? '#faeee8' : '#fffbf3',
            borderColor: apiSdkAvailable ? '#f0d5c8' : '#f3dfbc',
          }}
        >
          <div className="row spread wrap" style={{ gap: 12 }}>
            <div className="grow" style={{ minWidth: 260 }}>
              <div className="row wrap" style={{ gap: 8, marginBottom: 5 }}>
                <Icon
                  name={apiSdkAvailable ? 'ShieldCheck' : 'ShieldAlert'}
                  size={17}
                  className={apiSdkAvailable ? 'blue' : 'orange'}
                />
                <strong style={{ fontSize: 14.5 }}>
                  合规红线 · 仅 API Key / 云凭据可用 · 严禁消费者订阅 OAuth
                </strong>
                <span className={`tag ${apiSdkAvailable ? 'green' : 'orange'}`}>
                  <span className="dot" />
                  {apiSdkAvailable
                    ? 'Engine B (API SDK) 已就绪'
                    : useMock
                      ? '演示模式（真实运行需 API Key）'
                      : '未配置 API Key · 已锁定'}
                </span>
              </div>
              <p style={{ margin: 0, fontSize: 13 }}>
                {apiSdkAvailable
                  ? `${apiSdkRunner?.complianceLabel ?? 'ANTHROPIC_API_KEY / Bedrock / Vertex 已验证'}。无人值守队列与定时计划仅通过 Engine B 执行，与日常订阅伴侣（Engine A）严格隔离。`
                  : apiSdkRunner?.reason ||
                    '未检测到 ANTHROPIC_API_KEY 或 Bedrock/Vertex 凭据。为守住账号合规红线，消费者订阅（Pro/Max）OAuth 仅允许在工作台交互伴侣模式运行，禁止驱动 Cron 定时与无人值守批处理。'}
              </p>
            </div>

            <div className="row" style={{ gap: 8 }}>
              <span className="compliance-badge api_sdk">
                <Icon name="LockKeyhole" size={13} />
                仅允许 api_sdk
              </span>
            </div>
          </div>
        </div>

        {/* Budget & Safety Guardrails Summary Strip */}
        <div className="box" style={{ marginBottom: 20, padding: '16px 18px' }}>
          <div className="row spread wrap" style={{ gap: 14, marginBottom: 10 }}>
            <div>
              <div className="row wrap" style={{ gap: 8, marginBottom: 3 }}>
                <Icon name="Wallet" size={16} className="blue" />
                <strong style={{ fontSize: 14.5 }}>预算熔断与安全护栏</strong>
                <span className="mono" style={{ fontSize: 13.5, fontWeight: 600 }}>
                  ${dailySpentUsd.toFixed(2)} / ${safeBudget.toFixed(2)}
                </span>
                <span
                  className={`tag ${
                    spentPct >= 100 ? 'red' : spentPct >= 80 ? 'orange' : 'green'
                  }`}
                >
                  已用 {spentPct}%
                </span>
              </div>
              <div className="small">
                累计达到每日上限后自动拒绝派发新任务；正在运行的任务受单任务预算与最大轮次保护。
              </div>
            </div>

            {onOpenBudgetModal && (
              <button type="button" className="btn" onClick={onOpenBudgetModal}>
                <Icon name="Gauge" size={14} />
                预算与限制
              </button>
            )}
          </div>

          <div className="bar" style={{ height: 8, margin: '8px 0 12px' }}>
            <i style={{ width: `${spentPct}%`, background: budgetBarColor }} />
          </div>

          <div className="row wrap" style={{ gap: 8 }}>
            <span className="tag green">
              <Icon name="ShieldCheck" size={12} />
              受限环境 · 仅隔离 Worktree 写入
            </span>
            <span className="tag">
              <Icon name="RotateCcw" size={12} />
              Strike-1 自动修复 1 次 · Strike-2 冻结现场
            </span>
            <span className="tag">
              <Icon name="GitPullRequestDraft" size={12} />
              最高止步 Draft PR · 永不自动合并主分支
            </span>
          </div>
        </div>

        {/* Schedules List */}
        {!project ? (
          <div className="box empty-state">
            <h3>尚未选择本地项目</h3>
            <p className="small">请先在左侧栏选择一个项目后管理定时计划。</p>
          </div>
        ) : schedules.length > 0 ? (
          <div className="stack" style={{ gap: 14 }}>
            {schedules.map((sched) => {
              const isBusy = busyId === sched.id;
              return (
                <div key={sched.id} className="box" style={{ padding: '18px 20px' }}>
                  <div className="row spread wrap" style={{ gap: 10, marginBottom: 8 }}>
                    <div className="row wrap" style={{ gap: 9 }}>
                      <Icon name="CalendarClock" size={17} className="blue" />
                      <strong style={{ fontSize: 15 }}>{sched.name}</strong>
                      <code
                        style={{
                          background: '#f5f4ed',
                          border: '1px solid #f0d5c8',
                          padding: '2px 7px',
                        }}
                      >
                        {sched.cron_expr}
                      </code>
                      <span className="small dim">({describeCron(sched.cron_expr)})</span>
                    </div>

                    <div className="row" style={{ gap: 6 }}>
                      <span className={`tag ${sched.auto_draft_pr ? 'blue' : ''}`}>
                        {sched.auto_draft_pr ? '授权自动 Draft PR' : '仅本地候选'}
                      </span>
                      <span className={`tag ${sched.enabled ? 'green' : ''}`}>
                        {sched.enabled ? '已启用' : '已暂停'}
                      </span>
                    </div>
                  </div>

                  <div
                    className="row wrap small"
                    style={{ gap: 12, marginBottom: 14, color: '#6d6b63' }}
                  >
                    <span>时区：{sched.timezone}</span>
                    <span>/</span>
                    <span>
                      错过窗口：
                      {sched.missed_policy === 'run_once' ? '仅补跑最近一次' : '直接跳过'}
                    </span>
                    <span>/</span>
                    <span>单次上限：最多 {sched.max_tasks_run} 项任务</span>
                    <span>/</span>
                    <span>上次运行：{formatDateTime(sched.last_run_at)}</span>
                    {sched.enabled && sched.next_run_at && (
                      <>
                        <span>/</span>
                        <span>下次预计：{formatDateTime(sched.next_run_at)}</span>
                      </>
                    )}
                  </div>

                  <div className="row spread wrap" style={{ gap: 8 }}>
                    <div className="row wrap" style={{ gap: 8 }}>
                      <button
                        type="button"
                        className="btn tint"
                        disabled={isBusy}
                        onClick={() => void handleDryRun(sched)}
                      >
                        {isBusy ? (
                          <Icon name="LoaderCircle" size={14} className="spin" />
                        ) : (
                          <Icon name="Play" size={14} />
                        )}
                        预演触发 (Dry Run)
                      </button>

                      <button
                        type="button"
                        className="btn"
                        disabled={isBusy || !canExecuteUnattended}
                        title={
                          canExecuteUnattended
                            ? '立即执行一次定时窗口领取'
                            : '未配置 API Key 凭据，禁止触发无人值守'
                        }
                        onClick={() => void handleRunNow(sched)}
                      >
                        <Icon name="Zap" size={14} />
                        立即触发
                      </button>

                      <button
                        type="button"
                        className="btn"
                        disabled={isBusy}
                        onClick={() => setEditorSchedule(sched)}
                      >
                        <Icon name="Pencil" size={13} />
                        编辑
                      </button>

                      <button
                        type="button"
                        className="btn"
                        disabled={isBusy}
                        onClick={() => void handleToggleEnabled(sched)}
                      >
                        <Icon name={sched.enabled ? 'Pause' : 'Play'} size={13} />
                        {sched.enabled ? '暂停' : '启用'}
                      </button>
                    </div>

                    <button
                      type="button"
                      className="btn danger tiny"
                      disabled={isBusy}
                      onClick={() => handleDelete(sched)}
                    >
                      删除
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        ) : (
          <div className="box empty-state">
            <h3>尚未配置定时自动化计划</h3>
            <p className="small">
              点击右上角「新建计划」，设置 Cron 时间表、单次任务上限与错过窗口策略。
            </p>
          </div>
        )}

        {/* Bottom Guardrail Note (Aligned with schedule.png) */}
        <h3 className="paneltitle">无人值守边界</h3>
        <div className="box" style={{ padding: '18px 20px' }}>
          <div className="row" style={{ gap: 8, marginBottom: 6 }}>
            <Icon name="ShieldCheck" size={17} className="green" />
            <strong style={{ fontSize: 15 }}>受限环境 · 仅允许隔离目录写入</strong>
          </div>
          <p style={{ margin: '0 0 12px', color: 'var(--muted)', fontSize: 13 }}>
            高风险越界操作会通过 Agent SDK <code>canUseTool</code> 立即挂起并推入「待我处理」等待人工授权。每项任务最多自动修复 1 次，第 2 次仍失败立刻冻结当前 Worktree 并暂停下游依赖；默认只交付本地候选提交，不会自动合并主分支或部署生产。
          </p>
          {onOpenBudgetModal && (
            <button type="button" className="btn" onClick={onOpenBudgetModal}>
              <Icon name="Gauge" size={14} />
              预算与限制
            </button>
          )}
        </div>
      </div>

      {/* Create / Edit Schedule Modal */}
      {editorSchedule !== null && project && (
        <ScheduleFormModal
          projectId={project.id}
          initial={editorSchedule === 'new' ? null : editorSchedule}
          canEnable={canExecuteUnattended}
          useMock={useMock}
          onSaved={(saved, isNew) => {
            setSchedules((prev) =>
              isNew ? [saved, ...prev] : prev.map((s) => (s.id === saved.id ? saved : s)),
            );
            onNotify?.(isNew ? `已新建定时计划「${saved.name}」` : `已更新计划「${saved.name}」`);
            setEditorSchedule(null);
          }}
          onClose={() => setEditorSchedule(null)}
        />
      )}

      {/* Dry Run Result Modal */}
      {dryRunResult && (
        <div
          className="overlay"
          onClick={(e) => {
            if (e.target === e.currentTarget) setDryRunResult(null);
          }}
        >
          <section className="modal" role="dialog" aria-modal="true" aria-label="预演触发结果">
            <div className="row spread modalhead">
              <div className="row">
                <Icon name="Eye" size={18} className="blue" />
                <h2>预演触发结果（Dry Run）</h2>
              </div>
              <button
                type="button"
                className="icon"
                aria-label="关闭"
                onClick={() => setDryRunResult(null)}
              >
                <Icon name="X" size={17} />
              </button>
            </div>

            <div className="small" style={{ marginBottom: 12 }}>
              计划：<strong>{dryRunResult.scheduleName}</strong> · 模拟校验时间：
              {formatDateTime(dryRunResult.result.checkedAt)}（纯代码推演，消耗 0 Token，不会实际拉起模型）
            </div>

            <div
              className="box"
              style={{
                padding: '12px 14px',
                background: '#faeee8',
                marginBottom: 12,
              }}
            >
              <div className="row spread">
                <span className="small">今日预算余额检查</span>
                <span className="mono" style={{ fontSize: 13, fontWeight: 600 }}>
                  ${(dryRunResult.result.dailySpentUsd ?? 0).toFixed(2)} / $
                  {(dryRunResult.result.dailyBudgetUsd ?? safeBudget).toFixed(2)}
                </span>
              </div>
            </div>

            {dryRunResult.result.blockedReason ? (
              <div className="card warn" style={{ marginTop: 0, padding: '12px 14px' }}>
                <div className="row" style={{ gap: 7, marginBottom: 4 }}>
                  <Icon name="CircleAlert" size={15} className="orange" />
                  <strong style={{ fontSize: 13.5 }}>本次窗口将被跳过 / 阻断</strong>
                </div>
                <p style={{ margin: 0, fontSize: 13 }}>{dryRunResult.result.blockedReason}</p>
              </div>
            ) : (dryRunResult.result.wouldRunTaskIds ?? []).length === 0 ? (
              <div className="card warn" style={{ marginTop: 0, padding: '12px 14px' }}>
                <div className="row" style={{ gap: 7, marginBottom: 4 }}>
                  <Icon name="CircleAlert" size={15} className="orange" />
                  <strong style={{ fontSize: 13.5 }}>暂无可领取的待办任务</strong>
                </div>
                <p style={{ margin: 0, fontSize: 13 }}>
                  当前项目需求池中没有满足依赖条件的待办任务。
                </p>
              </div>
            ) : (
              <div className="card ok" style={{ marginTop: 0, padding: '12px 14px' }}>
                <div className="row" style={{ gap: 7, marginBottom: 6 }}>
                  <Icon name="CircleCheck" size={15} className="green" />
                  <strong style={{ fontSize: 13.5 }}>
                    预计将按优先级依次领取 {dryRunResult.result.wouldRunTaskIds.length} 项任务
                  </strong>
                </div>
                <div className="row wrap" style={{ gap: 6 }}>
                  {dryRunResult.result.wouldRunTaskIds.map((tid) => (
                    <code
                      key={tid}
                      style={{ background: 'white', border: '1px solid #cce9db', padding: '3px 8px' }}
                    >
                      {tid}
                    </code>
                  ))}
                </div>
              </div>
            )}

            <div className="actions">
              <button
                type="button"
                className="btn primary"
                onClick={() => setDryRunResult(null)}
              >
                我知道了
              </button>
            </div>
          </section>
        </div>
      )}
    </section>
  );
}

// ============================================================================
// Create / Edit Schedule Modal
// ============================================================================

function ScheduleFormModal({
  projectId,
  initial,
  canEnable,
  useMock,
  onSaved,
  onClose,
}: {
  projectId: string;
  initial: Schedule | null;
  canEnable: boolean;
  useMock: boolean;
  onSaved: (schedule: Schedule, isNew: boolean) => void;
  onClose: () => void;
}) {
  const isNew = initial === null;
  const [name, setName] = useState(initial?.name ?? '');
  const [cronExpr, setCronExpr] = useState(initial?.cron_expr ?? '30 9 * * 1-5');
  const [timezone, setTimezone] = useState(initial?.timezone ?? 'Asia/Shanghai');
  const [missedPolicy, setMissedPolicy] = useState<MissedPolicy>(
    initial?.missed_policy ?? 'skip',
  );
  const [maxTasksRun, setMaxTasksRun] = useState(String(initial?.max_tasks_run ?? 3));
  const [autoDraftPr, setAutoDraftPr] = useState(initial?.auto_draft_pr ?? false);
  const [enabled, setEnabled] = useState(initial?.enabled ?? canEnable);
  const [saving, setSaving] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!name.trim() || !cronExpr.trim()) {
      setErrorMsg('请填写计划名称与 Cron 表达式');
      return;
    }
    const parsedMax = Number.parseInt(maxTasksRun, 10);
    const safeMax = Number.isFinite(parsedMax) && parsedMax > 0 ? Math.min(20, parsedMax) : 3;

    setErrorMsg(null);
    setSaving(true);
    try {
      if (isNew) {
        const created = await createSchedule(
          {
            project_id: projectId,
            name: name.trim(),
            cron_expr: cronExpr.trim(),
            timezone,
            missed_policy: missedPolicy,
            max_tasks_run: safeMax,
            auto_draft_pr: autoDraftPr,
            enabled: canEnable ? enabled : false,
          },
          useMock,
        );
        onSaved(created, true);
      } else {
        const updated = await updateSchedule(
          initial.id,
          {
            name: name.trim(),
            cron_expr: cronExpr.trim(),
            timezone,
            missed_policy: missedPolicy,
            max_tasks_run: safeMax,
            auto_draft_pr: autoDraftPr,
            enabled: canEnable ? enabled : false,
          },
          useMock,
        );
        onSaved(updated, false);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      className="overlay"
      onClick={(e) => {
        if (e.target === e.currentTarget && !saving) onClose();
      }}
    >
      <section
        className="modal"
        role="dialog"
        aria-modal="true"
        aria-label={isNew ? '新建定时计划' : '编辑定时计划'}
      >
        <div className="row spread modalhead">
          <h2>{isNew ? '新建定时计划' : '编辑定时计划'}</h2>
          <button type="button" className="icon" aria-label="关闭" onClick={onClose}>
            <Icon name="X" size={17} />
          </button>
        </div>

        {!canEnable && (
          <div className="card warn" style={{ marginTop: 0, marginBottom: 12, padding: '10px 12px' }}>
            <div className="row" style={{ gap: 7 }}>
              <Icon name="ShieldAlert" size={15} className="orange" />
              <span style={{ fontSize: 12.5 }}>
                当前未检测到 API Key 凭据，计划将以暂停状态保存或被后端合规锁拒绝。
              </span>
            </div>
          </div>
        )}

        <form onSubmit={(e) => void handleSubmit(e)}>
          <label className="field" style={{ marginTop: 0 }}>
            计划名称
            <input
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="例如：每日订单回归测试"
              autoFocus
            />
          </label>

          <label className="field">
            Cron 表达式（5 段标准格式）
            <input
              type="text"
              className="mono"
              value={cronExpr}
              onChange={(e) => setCronExpr(e.target.value)}
              placeholder="30 9 * * 1-5"
            />
          </label>

          <div className="row wrap" style={{ gap: 6, marginTop: 8 }}>
            {CRON_PRESETS.map((preset) => (
              <button
                key={preset.expr}
                type="button"
                className={`btn tiny ${cronExpr.trim() === preset.expr ? 'tint' : ''}`}
                onClick={() => setCronExpr(preset.expr)}
              >
                {preset.label}
              </button>
            ))}
          </div>

          <div className="grid">
            <label className="field">
              时区
              <select value={timezone} onChange={(e) => setTimezone(e.target.value)}>
                <option value="Asia/Shanghai">Asia/Shanghai (UTC+8)</option>
                <option value="UTC">UTC</option>
                <option value="America/Los_Angeles">America/Los_Angeles</option>
                <option value="America/New_York">America/New_York</option>
              </select>
            </label>

            <label className="field">
              休眠错过策略
              <select
                value={missedPolicy}
                onChange={(e) => setMissedPolicy(e.target.value as MissedPolicy)}
              >
                <option value="skip">错过时跳过 (skip)</option>
                <option value="run_once">仅补跑最近一次 (run_once)</option>
              </select>
            </label>
          </div>

          <label className="field">
            单次定时窗口最多连跑任务数（max_tasks_run）
            <input
              type="number"
              min="1"
              max="20"
              value={maxTasksRun}
              onChange={(e) => setMaxTasksRun(e.target.value)}
            />
          </label>

          <label className="option" style={{ marginTop: 14 }}>
            <input
              type="checkbox"
              checked={autoDraftPr}
              onChange={(e) => setAutoDraftPr(e.target.checked)}
            />
            <div>
              <div style={{ fontWeight: 550 }}>门禁全绿后自动创建 Draft PR</div>
              <small>未勾选时仅保留本地候选提交；即使勾选也绝不自动合并主分支</small>
            </div>
          </label>

          <label className="option">
            <input
              type="checkbox"
              checked={enabled}
              disabled={!canEnable}
              onChange={(e) => setEnabled(e.target.checked)}
            />
            <div>
              <div style={{ fontWeight: 550 }}>立即启用定时调度</div>
              <small>仅绑定 Engine B (API Key / Bedrock / Vertex) 运行</small>
            </div>
          </label>

          {errorMsg && (
            <div className="small red" style={{ marginTop: 10 }}>
              {errorMsg}
            </div>
          )}

          <div className="actions">
            <button type="button" className="btn" disabled={saving} onClick={onClose}>
              取消
            </button>
            <button type="submit" className="btn primary" disabled={saving}>
              {saving ? '保存中…' : isNew ? '创建计划' : '保存修改'}
            </button>
          </div>
        </form>
      </section>
    </div>
  );
}
