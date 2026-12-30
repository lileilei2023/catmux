import { useState } from 'react';
import type { NeedsYouItem } from '@relay/shared';
import { Icon } from './Icon';

export interface PermissionCardProps {
  item: NeedsYouItem;
  onResolve: (id: string, decision: 'approve' | 'deny') => Promise<void> | void;
  onOpenSession?: (sessionId: string) => void;
  onOpenTerminal?: () => void;
}

type RiskLevel = 'low' | 'medium' | 'high';

function inferRiskLevel(
  toolName: string,
  command: string | null,
  filePath: string | null,
  explicitRisk: unknown,
): { level: RiskLevel; label: string; tagClass: string } {
  if (explicitRisk === 'high' || explicitRisk === 'critical') {
    return { level: 'high', label: '高风险', tagClass: 'red' };
  }
  if (explicitRisk === 'low') {
    return { level: 'low', label: '低风险', tagClass: 'green' };
  }
  if (explicitRisk === 'medium') {
    return { level: 'medium', label: '中风险', tagClass: 'orange' };
  }

  const combined = `${toolName} ${command ?? ''} ${filePath ?? ''}`.toLowerCase();
  if (
    /rm\s+-rf|push\s+--force|reset\s+--hard|\.env|\.ssh|\.github\/workflows|sudo|curl\s+.*\|/i.test(
      combined,
    )
  ) {
    return { level: 'high', label: '高风险', tagClass: 'red' };
  }
  if (/bash|shell|exec|write|edit/i.test(toolName)) {
    return { level: 'medium', label: '中风险', tagClass: 'orange' };
  }
  return { level: 'low', label: '需确认', tagClass: 'orange' };
}

export function PermissionCard({
  item,
  onResolve,
  onOpenSession,
  onOpenTerminal,
}: PermissionCardProps) {
  const [busyDecision, setBusyDecision] = useState<'approve' | 'deny' | null>(null);
  const [showDetails, setShowDetails] = useState(false);

  const payload = (item.payload ?? {}) as Record<string, unknown>;
  const toolName =
    typeof payload.tool_name === 'string'
      ? payload.tool_name
      : typeof payload.toolName === 'string'
        ? payload.toolName
        : typeof payload.tool === 'string'
          ? payload.tool
          : 'Bash';

  const rawToolInput = payload.toolInput ?? payload.tool_input ?? payload.input;
  const toolInput = (
    rawToolInput && typeof rawToolInput === 'object' && !Array.isArray(rawToolInput)
      ? rawToolInput
      : {}
  ) as Record<string, unknown>;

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
        : typeof toolInput.pattern === 'string' && toolInput.pattern
          ? toolInput.pattern
          : typeof toolInput.url === 'string' && toolInput.url
            ? toolInput.url
            : null;

  const cwd =
    typeof payload.cwd === 'string' && payload.cwd
      ? payload.cwd
      : typeof payload.worktree_path === 'string' && payload.worktree_path
        ? payload.worktree_path
        : typeof payload.worktreePath === 'string' && payload.worktreePath
          ? payload.worktreePath
          : typeof toolInput.cwd === 'string' && toolInput.cwd
            ? toolInput.cwd
            : null;

  const reason =
    typeof payload.reason === 'string' && payload.reason
      ? payload.reason
      : typeof payload.message === 'string' && payload.message
        ? payload.message
        : typeof payload.detail === 'string' && payload.detail
          ? payload.detail
          : '需要在当前隔离工作区执行受限操作。该授权仅对本次调用有效。';

  const risk = inferRiskLevel(
    toolName,
    command ?? target,
    filePath,
    payload.risk ?? payload.riskLevel ?? payload.risk_level,
  );

  const isPending = item.status === 'pending';
  const resolvedDecision =
    item.resolution && typeof item.resolution.decision === 'string'
      ? item.resolution.decision
      : null;

  const handleDecision = async (decision: 'approve' | 'deny') => {
    setBusyDecision(decision);
    try {
      await onResolve(item.id, decision);
    } finally {
      setBusyDecision(null);
    }
  };

  if (!isPending) {
    const approved = resolvedDecision === 'approve';
    return (
      <div
        className={`card ${approved ? 'ok' : 'err'}`}
        style={{ padding: '12px 15px', marginTop: 12 }}
      >
        <div className="row spread wrap" style={{ gap: 8 }}>
          <div className="row" style={{ gap: 8 }}>
            <Icon
              name={approved ? 'CircleCheck' : 'ShieldX'}
              size={16}
              className={approved ? 'green' : 'red'}
            />
            <span style={{ fontSize: 13, fontWeight: 550 }}>
              {approved
                ? `已允许本次 ${toolName} 操作，仅此一次`
                : `已拒绝本次 ${toolName} 操作`}
            </span>
          </div>
          {onOpenSession && item.session_id && (
            <button
              type="button"
              className="btn tiny"
              onClick={() => onOpenSession(item.session_id)}
            >
              <Icon name="ArrowUpRight" size={12} />
              查看会话
            </button>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="card warn" role="region" aria-label={item.title || '权限审批'}>
      <div className="row spread wrap" style={{ gap: 8, marginBottom: 4 }}>
        <h3 style={{ fontSize: 15, color: 'var(--ink)' }}>
          <Icon name="ShieldAlert" size={17} className="orange" />
          <span>{item.title || '允许执行这条命令吗？'}</span>
        </h3>
        <div className="row" style={{ gap: 6 }}>
          <span className="tag" style={{ background: 'white', border: '1px solid #eadcc1' }}>
            <Icon name="Terminal" size={12} className="muted" />
            <span className="mono">{toolName}</span>
          </span>
          <span className={`tag ${risk.tagClass}`}>
            <span className="dot" />
            {risk.label}
          </span>
        </div>
      </div>

      <p style={{ margin: '6px 0 12px', color: '#5c5548', fontSize: 13 }}>{reason}</p>

      {(command || filePath || target || cwd) && (
        <pre
          style={{
            background: '#ffffffcc',
            border: '1px solid #ede2cb',
            borderRadius: 8,
            padding: '10px 12px',
            marginBottom: 13,
            fontSize: 12.5,
            lineHeight: 1.65,
            color: '#373633',
          }}
        >
          {command && <div>$ {command}</div>}
          {filePath && <div>path: {filePath}</div>}
          {target && target !== command && target !== filePath && <div>target: {target}</div>}
          {cwd && <div style={{ color: '#8c897f', marginTop: 2 }}>{cwd}</div>}
        </pre>
      )}

      {showDetails && (
        <pre
          style={{
            background: '#faf8f2',
            border: '1px dashed #e2d5b8',
            borderRadius: 8,
            padding: '9px 11px',
            marginBottom: 13,
            fontSize: 11.5,
            color: '#6b6961',
            maxHeight: 180,
            overflow: 'auto',
          }}
        >
          {JSON.stringify(Object.keys(toolInput).length > 0 ? toolInput : payload, null, 2)}
        </pre>
      )}

      <div className="row spread wrap" style={{ gap: 8 }}>
        <div className="row wrap" style={{ gap: 8 }}>
          <button
            type="button"
            className="btn primary"
            disabled={busyDecision !== null}
            onClick={() => void handleDecision('approve')}
          >
            {busyDecision === 'approve' ? (
              <Icon name="LoaderCircle" size={14} className="spin" />
            ) : (
              <Icon name="Check" size={14} />
            )}
            {busyDecision === 'approve' ? '放行中…' : '允许一次'}
          </button>

          <button
            type="button"
            className="btn"
            disabled={busyDecision !== null}
            onClick={() => void handleDecision('deny')}
          >
            {busyDecision === 'deny' ? (
              <Icon name="LoaderCircle" size={14} className="spin" />
            ) : null}
            {busyDecision === 'deny' ? '处理中…' : '拒绝'}
          </button>

          {onOpenTerminal && (
            <button
              type="button"
              className="btn tint"
              onClick={onOpenTerminal}
            >
              <Icon name="Terminal" size={14} />
              打开原生终端
            </button>
          )}

          <button
            type="button"
            className="btn"
            onClick={() => setShowDetails((v) => !v)}
          >
            {showDetails ? '收起详情' : '权限详情'}
          </button>
        </div>

        {onOpenSession && item.session_id && (
          <button
            type="button"
            className="btn tint tiny"
            onClick={() => onOpenSession(item.session_id)}
          >
            <Icon name="ArrowUpRight" size={13} />
            定位会话
          </button>
        )}
      </div>
    </div>
  );
}
