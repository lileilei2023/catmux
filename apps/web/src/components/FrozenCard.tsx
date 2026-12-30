import { useState } from 'react';
import type { GateCheckResult, GateReport, NeedsYouItem, Task } from '@relay/shared';
import { Icon } from './Icon';

export interface FrozenCardProps {
  item?: NeedsYouItem | null;
  task?: Task | null;
  gateReport?: GateReport | null;
  onRetry?: () => Promise<void> | void;
  onOpenInspectorVerify?: () => void;
  onOpenTerminal?: () => void;
}

const DEFAULT_CHECK_LABELS: Record<string, string> = {
  scope: '变更范围',
  static_anti_gaming: '静态检查 & 反作弊',
  typecheck: '类型检查',
  test: '单元测试',
};

function extractGateReport(
  gateReport?: GateReport | null,
  task?: Task | null,
  item?: NeedsYouItem | null,
): GateReport | null {
  if (gateReport) return gateReport;
  if (task?.gate_report) return task.gate_report;
  const payload = item?.payload as Record<string, unknown> | undefined;
  if (payload?.gateReport && typeof payload.gateReport === 'object') {
    return payload.gateReport as GateReport;
  }
  if (payload?.gate_report && typeof payload.gate_report === 'object') {
    return payload.gate_report as GateReport;
  }
  return null;
}

function renderCheckStatusTag(check: GateCheckResult) {
  if (check.status === 'pass') {
    return <span className="tag green">通过</span>;
  }
  if (check.status === 'fail') {
    return <span className="tag red">未通过</span>;
  }
  return <span className="tag">已跳过</span>;
}

export function FrozenCard({
  item,
  task,
  gateReport,
  onRetry,
  onOpenInspectorVerify,
  onOpenTerminal,
}: FrozenCardProps) {
  const [retrying, setRetrying] = useState(false);
  const [showAllChecks, setShowAllChecks] = useState(true);

  const report = extractGateReport(gateReport, task, item);
  const checks = report?.checks ?? [];
  const failedChecks = checks.filter((c) => c.status === 'fail');
  const passedCount = checks.filter((c) => c.status === 'pass').length;

  const payload = (item?.payload ?? {}) as Record<string, unknown>;
  const headline =
    item?.title ||
    (task?.retry_count && task.retry_count >= 1
      ? '两次验证未通过 · 已冻结现场'
      : '两次验证未通过');

  const summaryText =
    typeof payload.summary === 'string'
      ? payload.summary
      : '修复次数已用完。保留当前工作区与两个候选版本，下游依赖任务已暂停，绝不粗暴回滚。';

  const primaryError =
    failedChecks[0]?.tailError ||
    failedChecks[0]?.summary ||
    (typeof payload.tailError === 'string' ? payload.tailError : null) ||
    (typeof payload.error === 'string' ? payload.error : null);

  const handleRetry = async () => {
    if (!onRetry) return;
    setRetrying(true);
    try {
      await onRetry();
    } finally {
      setRetrying(false);
    }
  };

  return (
    <div className="card err" role="region" aria-label={headline}>
      <div className="row spread wrap" style={{ gap: 8, marginBottom: 4 }}>
        <h3 style={{ fontSize: 15, color: '#9c2c34' }}>
          <Icon name="CircleAlert" size={17} className="red" />
          <span>{headline}</span>
        </h3>
        <div className="row" style={{ gap: 6 }}>
          {checks.length > 0 && (
            <span className="tag red">
              门禁 {passedCount}/{checks.length}
            </span>
          )}
          <span className="tag" style={{ background: 'white', border: '1px solid #f2c9cc' }}>
            <Icon name="CirclePause" size={12} className="red" />
            现场已冻结
          </span>
        </div>
      </div>

      <p style={{ margin: '6px 0 11px', color: '#644a4d', fontSize: 13 }}>{summaryText}</p>

      {(task?.branch_name || task?.candidate_sha || task?.worktree_path) && (
        <div
          className="row wrap small"
          style={{
            gap: 10,
            marginBottom: 11,
            padding: '7px 10px',
            background: '#ffffffbd',
            border: '1px solid #f3dada',
            borderRadius: 8,
          }}
        >
          {task.branch_name && (
            <span className="row" style={{ gap: 4 }}>
              <Icon name="GitBranch" size={13} className="muted" />
              <span className="mono">{task.branch_name}</span>
            </span>
          )}
          {task.candidate_sha && (
            <span className="mono">
              候选 {task.candidate_sha.slice(0, 7)}
              {task.base_sha ? ` · 基线 ${task.base_sha.slice(0, 7)}` : ''}
            </span>
          )}
          {task.worktree_path && (
            <span className="mono cut" title={task.worktree_path}>
              Worktree: {task.worktree_path}
            </span>
          )}
        </div>
      )}

      {primaryError && (
        <pre
          style={{
            background: '#ffffffdf',
            border: '1px solid #f2d2d5',
            borderRadius: 8,
            padding: '10px 12px',
            marginBottom: 12,
            color: '#48282c',
            fontSize: 12,
            lineHeight: 1.65,
          }}
        >
          {primaryError}
        </pre>
      )}

      {checks.length > 0 && (
        <div
          style={{
            background: 'white',
            border: '1px solid #f1d9db',
            borderRadius: 9,
            padding: '8px 12px',
            marginBottom: 13,
          }}
        >
          <div className="row spread" style={{ marginBottom: showAllChecks ? 4 : 0 }}>
            <span className="small" style={{ fontWeight: 600, color: '#5c4b4e' }}>
              0-Token 4 项门禁详情
            </span>
            <button
              type="button"
              className="textbtn"
              onClick={() => setShowAllChecks((v) => !v)}
            >
              {showAllChecks ? '收起' : '展开'}
            </button>
          </div>

          {showAllChecks &&
            checks.map((c) => (
              <details
                key={c.checkId}
                className="gate"
                open={c.status === 'fail'}
                style={{ padding: '8px 0' }}
              >
                <summary>
                  <Icon
                    name={
                      c.status === 'pass'
                        ? 'CircleCheck'
                        : c.status === 'fail'
                          ? 'CircleX'
                          : 'CircleDashed'
                    }
                    size={15}
                    className={
                      c.status === 'pass' ? 'green' : c.status === 'fail' ? 'red' : 'muted'
                    }
                  />
                  <span style={{ fontWeight: 550 }}>
                    {c.label || DEFAULT_CHECK_LABELS[c.checkId] || c.checkId}
                  </span>
                  <span className="small mono dim">{c.durationMs}ms</span>
                  <span className="push">{renderCheckStatusTag(c)}</span>
                </summary>
                <div style={{ marginLeft: 24, marginTop: 6, fontSize: 12, color: 'var(--muted)' }}>
                  <div>{c.summary}</div>
                  {c.file && (
                    <div className="mono" style={{ marginTop: 3 }}>
                      位置：{c.file}
                      {c.line ? `:${c.line}` : ''}
                    </div>
                  )}
                  {c.violations && c.violations.length > 0 && (
                    <ul style={{ margin: '5px 0 0', paddingLeft: 16, color: 'var(--red)' }}>
                      {c.violations.map((v, idx) => (
                        <li key={idx}>{v}</li>
                      ))}
                    </ul>
                  )}
                  {c.tailError && (
                    <pre
                      style={{
                        marginTop: 6,
                        marginBottom: 0,
                        background: '#fff6f6',
                        borderColor: '#f3d4d6',
                      }}
                    >
                      {c.tailError}
                    </pre>
                  )}
                </div>
              </details>
            ))}
        </div>
      )}

      <div className="row wrap" style={{ gap: 8 }}>
        {onOpenInspectorVerify && (
          <button type="button" className="btn primary" onClick={onOpenInspectorVerify}>
            <Icon name="ArrowRight" size={14} />
            查看失败证据
          </button>
        )}

        {onRetry && (
          <button
            type="button"
            className="btn"
            disabled={retrying}
            onClick={() => void handleRetry()}
          >
            {retrying ? (
              <Icon name="LoaderCircle" size={14} className="spin" />
            ) : (
              <Icon name="RotateCcw" size={14} />
            )}
            {retrying ? '重试中…' : '人工重试'}
          </button>
        )}

        {onOpenTerminal && (
          <button type="button" className="btn" onClick={onOpenTerminal}>
            <Icon name="Terminal" size={14} />
            打开终端接管
          </button>
        )}
      </div>
    </div>
  );
}
