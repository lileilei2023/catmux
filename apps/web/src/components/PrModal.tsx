import { useState } from 'react';
import { Icon } from './Icon';
import { copyToClipboard } from '../utils/format';

export interface PrModalProps {
  open: boolean;
  mode: 'task_pr' | 'train_pr' | 'clean';
  title: string;
  branchName: string;
  targetBranch: string;
  summaryLines: string[];
  prUrl?: string | null;
  loading?: boolean;
  onConfirm: () => Promise<void>;
  onClose: () => void;
}

const MODE_COPY = {
  task_pr: {
    heading: '创建 Draft PR',
    confirmLabel: '确认创建 Draft PR',
    loadingLabel: '正在推送并创建 Draft PR…',
    icon: 'GitPullRequestDraft' as const,
    safetyTitle: '永不自动合并主分支 · 仅创建 Draft PR',
    safetyDesc:
      '推送分支前会幂等检查是否已有同名 PR，绝不重复创建；最终审查与合并完全由人工在 GitHub 完成。',
  },
  train_pr: {
    heading: '班车汇总发车 · 创建主 Draft PR',
    confirmLabel: '确认汇总发车（Draft PR）',
    loadingLabel: '正在汇总车厢并创建主 PR…',
    icon: 'GitMerge' as const,
    safetyTitle: '永不自动合并主分支 · 仅创建 Draft PR',
    safetyDesc:
      '仅汇总已通过 0-Token 门禁并安全上车的车厢（自动附带 Closes #Issue 清单），已甩挂冻结的任务不会进入本次发车。',
  },
  clean: {
    heading: '合并后安全清理检查',
    confirmLabel: '确认执行安全清理',
    loadingLabel: '正在校验合并状态并清理…',
    icon: 'Archive' as const,
    safetyTitle: '永不自动合并主分支 · 安全合并后清理',
    safetyDesc:
      '清理前会先执行离线 git merge-tree 合并检测，确认所有提交已并入目标分支后再移除隔离 Worktree 与本地分支，绝不使用 --force。',
  },
};

export function PrModal({
  open,
  mode,
  title,
  branchName,
  targetBranch,
  summaryLines,
  prUrl,
  loading = false,
  onConfirm,
  onClose,
}: PrModalProps) {
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  if (!open) return null;

  const meta = MODE_COPY[mode];
  const busy = loading || submitting;

  const handleConfirm = async () => {
    setErrorMsg(null);
    setSubmitting(true);
    try {
      await onConfirm();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleCopyUrl = async () => {
    if (!prUrl) return;
    const ok = await copyToClipboard(prUrl);
    if (ok) {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    }
  };

  return (
    <div
      className="overlay"
      onClick={(e) => {
        if (e.target === e.currentTarget && !busy) onClose();
      }}
    >
      <section className="modal" role="dialog" aria-modal="true" aria-label={meta.heading}>
        <div className="row spread modalhead">
          <div className="row cut">
            <Icon name={meta.icon} size={19} className={mode === 'clean' ? 'muted' : 'blue'} />
            <h2 className="cut">{meta.heading}</h2>
          </div>
          <button
            type="button"
            className="icon"
            aria-label="关闭"
            disabled={busy}
            onClick={onClose}
          >
            <Icon name="X" size={17} />
          </button>
        </div>

        <div style={{ marginBottom: 14 }}>
          <div style={{ fontWeight: 600, fontSize: 15, marginBottom: 8 }}>{title}</div>
          <div
            className="row wrap"
            style={{
              gap: 8,
              padding: '9px 12px',
              background: '#fafaf8',
              border: '1px solid var(--line)',
              borderRadius: 9,
              fontSize: 12,
            }}
          >
            <Icon name="GitBranch" size={14} className="muted" />
            <code style={{ background: 'white', border: '1px solid #edebe3' }}>
              {branchName || 'HEAD'}
            </code>
            <Icon name="ArrowRight" size={13} className="muted" />
            <code style={{ background: 'white', border: '1px solid #edebe3' }}>
              {targetBranch || 'main'}
            </code>
            {mode !== 'clean' && <span className="tag blue push">Draft PR</span>}
          </div>
        </div>

        <div
          className="card"
          style={{
            marginTop: 0,
            marginBottom: 14,
            padding: '12px 14px',
            background: '#f5fbf8',
            borderColor: '#cde9dc',
          }}
        >
          <div className="row" style={{ gap: 7, marginBottom: 4 }}>
            <Icon name="ShieldCheck" size={15} className="green" />
            <strong style={{ fontSize: 13, color: '#117457' }}>{meta.safetyTitle}</strong>
          </div>
          <p style={{ margin: 0, fontSize: 12.5, color: '#3b6457' }}>{meta.safetyDesc}</p>
        </div>

        {summaryLines.length > 0 && (
          <div
            className="box"
            style={{
              padding: '12px 14px',
              background: '#fdfdfd',
              marginBottom: 14,
            }}
          >
            <div className="small" style={{ fontWeight: 600, marginBottom: 7 }}>
              {mode === 'clean' ? '清理检查清单' : '交付摘要与包含内容'}
            </div>
            <ul
              style={{
                margin: 0,
                paddingLeft: 18,
                fontSize: 13,
                color: '#56544e',
                display: 'flex',
                flexDirection: 'column',
                gap: 5,
              }}
            >
              {summaryLines.map((line, i) => (
                <li key={i}>{line}</li>
              ))}
            </ul>
          </div>
        )}

        {prUrl && (
          <div className="card ok" style={{ marginTop: 0, marginBottom: 14, padding: '12px 14px' }}>
            <div className="row spread wrap" style={{ gap: 8 }}>
              <div className="row cut" style={{ gap: 7 }}>
                <Icon name="CircleCheck" size={15} className="green" />
                <span style={{ fontSize: 13, fontWeight: 600, color: '#117457' }}>
                  已关联 Draft PR
                </span>
              </div>
              <div className="row" style={{ gap: 6 }}>
                <button type="button" className="btn tiny" onClick={() => void handleCopyUrl()}>
                  <Icon name="Copy" size={12} />
                  {copied ? '已复制' : '复制链接'}
                </button>
                <a
                  href={prUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="btn primary tiny"
                  style={{ textDecoration: 'none' }}
                >
                  <Icon name="ArrowUpRight" size={13} />
                  查看草稿
                </a>
              </div>
            </div>
            <div className="mono small cut" style={{ marginTop: 6, color: '#2b6a57' }}>
              {prUrl}
            </div>
          </div>
        )}

        {errorMsg && (
          <div className="card err" style={{ marginTop: 0, marginBottom: 14, padding: '10px 12px' }}>
            <div className="row" style={{ gap: 7 }}>
              <Icon name="CircleAlert" size={15} className="red" />
              <span style={{ fontSize: 12.5, color: 'var(--red)' }}>{errorMsg}</span>
            </div>
          </div>
        )}

        <div className="actions">
          <button type="button" className="btn" disabled={busy} onClick={onClose}>
            取消
          </button>
          <button
            type="button"
            className={`btn ${mode === 'clean' ? 'dark' : 'primary'}`}
            disabled={busy}
            onClick={() => void handleConfirm()}
          >
            {busy ? (
              <Icon name="LoaderCircle" size={14} className="spin" />
            ) : (
              <Icon name={meta.icon} size={14} />
            )}
            {busy ? meta.loadingLabel : prUrl && mode !== 'clean' ? '更新 Draft PR' : meta.confirmLabel}
          </button>
        </div>
      </section>
    </div>
  );
}
