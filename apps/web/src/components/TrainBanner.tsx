import { useState } from 'react';
import type { Task, Train, TrainCiStatus, TrainStatus } from '@relay/shared';
import { MAX_PR_FIX_ATTEMPTS } from '@relay/shared';
import { Icon } from './Icon';
import type { IconName } from './icons';

export interface TrainBannerProps {
  train: Train | null;
  trains?: Train[];
  tasks: Task[];
  baseBranch?: string;
  onSelectTrain?: (trainId: string) => void;
  onCreateTrain: () => Promise<void> | void;
  onPublishPr: (trainId: string) => Promise<void> | void;
  onSyncPr: (trainId: string) => Promise<void> | void;
  onFixPr?: (trainId: string) => Promise<void> | void;
}

const TRAIN_STATUS_META: Record<
  TrainStatus,
  { label: string; tagClass: string; icon: IconName }
> = {
  open: { label: '装载中', tagClass: 'blue', icon: 'GitBranch' },
  verifying: { label: '验证中', tagClass: 'orange', icon: 'LoaderCircle' },
  pr_open: { label: 'Draft PR 已开', tagClass: 'green', icon: 'GitPullRequestDraft' },
  merged: { label: '已合并主干', tagClass: 'green', icon: 'CircleCheck' },
  aborted: { label: '已终止', tagClass: 'red', icon: 'Ban' },
};

const CI_STATUS_META: Record<
  TrainCiStatus,
  { label: string; tagClass: string; icon: IconName }
> = {
  pass: { label: 'CI 全绿', tagClass: 'green', icon: 'CircleCheck' },
  pending: { label: 'CI 运行中', tagClass: 'orange', icon: 'Clock3' },
  fail: { label: 'CI 失败', tagClass: 'red', icon: 'CircleX' },
  unknown: { label: 'CI 未同步', tagClass: '', icon: 'CircleDashed' },
};

export function TrainBanner({
  train,
  trains = [],
  tasks,
  baseBranch = 'main',
  onSelectTrain,
  onCreateTrain,
  onPublishPr,
  onSyncPr,
  onFixPr,
}: TrainBannerProps) {
  const [busyAction, setBusyAction] = useState<string | null>(null);

  const runAction = async (key: string, fn: () => Promise<void> | void) => {
    setBusyAction(key);
    try {
      await fn();
    } finally {
      setBusyAction(null);
    }
  };

  if (!train) {
    return (
      <div
        className="box"
        style={{
          marginBottom: 18,
          background: 'linear-gradient(135deg, #faeee8 0%, #ffffff 70%)',
          borderColor: '#f0d5c8',
        }}
      >
        <div className="row spread wrap" style={{ gap: 14 }}>
          <div style={{ minWidth: 240, flex: 1 }}>
            <div className="row" style={{ gap: 8, marginBottom: 5 }}>
              <Icon name="GitMerge" size={17} className="blue" />
              <h3 style={{ fontSize: 15 }}>发布班车</h3>

            </div>
            <p className="small" style={{ margin: 0, lineHeight: 1.65 }}>
              启动首个班车任务时自动建分支。每项需求独立开发，验收通过后汇总为一个草稿 PR。
              <br />项目基线为 <code>{baseBranch}</code>，若没有 main 则检查仓库默认分支。
            </p>
          </div>
          <button
            type="button"
            className="btn primary"
            disabled={busyAction !== null}
            onClick={() => void runAction('create', onCreateTrain)}
          >
            {busyAction === 'create' ? (
              <Icon name="LoaderCircle" size={14} className="spin" />
            ) : (
              <Icon name="Plus" size={14} />
            )}
            新建班车
          </button>
        </div>
      </div>
    );
  }

  const trainTasks = tasks.filter((t) => t.train_id === train.id);
  const boardedCount = trainTasks.filter((t) => t.status === 'boarded').length;
  const ejectedCount = trainTasks.filter((t) => t.status === 'frozen').length;
  const readyToBoardCount = trainTasks.filter((t) => t.status === 'pr_ready').length;
  const statusMeta = TRAIN_STATUS_META[train.status] ?? TRAIN_STATUS_META.open;
  const ciMeta = CI_STATUS_META[train.ci_status] ?? CI_STATUS_META.unknown;
  const fixReachedLimit = train.fix_attempts >= MAX_PR_FIX_ATTEMPTS;

  return (
    <div
      className="box"
      style={{
        marginBottom: 18,
        padding: '16px 18px',
        background: 'linear-gradient(135deg, #faeee8 0%, #ffffff 58%)',
        borderColor: '#f0d5c8',
      }}
    >
      <div className="row spread wrap" style={{ gap: 12, marginBottom: 12 }}>
        <div className="row wrap" style={{ gap: 8 }}>
          <Icon name="GitMerge" size={17} className="blue" />
          <strong style={{ fontSize: 15 }}>{train.name}</strong>

          {trains.length > 1 && onSelectTrain && (
            <select
              aria-label="切换班车"
              value={train.id}
              onChange={(e) => onSelectTrain(e.target.value)}
              style={{
                width: 'auto',
                padding: '3px 8px',
                fontSize: 12,
                borderRadius: 7,
                height: 28,
              }}
            >
              {trains.map((tr) => (
                <option key={tr.id} value={tr.id}>
                  {tr.name} ({tr.branch_name})
                </option>
              ))}
            </select>
          )}

          <code
            style={{
              background: 'white',
              border: '1px solid #f0d5c8',
              color: '#c6613f',
              padding: '2px 7px',
              borderRadius: 6,
            }}
          >
            {train.branch_name} → {train.base_branch}
          </code>

          <span className={`tag ${statusMeta.tagClass}`}>
            <Icon
              name={statusMeta.icon}
              size={12}
              className={train.status === 'verifying' ? 'spin' : ''}
            />
            {statusMeta.label}
          </span>
        </div>

        <div className="row wrap" style={{ gap: 7 }}>
          <span className="tag green" title="已试合并通过 4 项 0-Token 门禁上车的任务数">
            <Icon name="CheckCheck" size={12} />
            已上车 {boardedCount}
          </span>

          {readyToBoardCount > 0 && (
            <span className="tag blue" title="已完成验证等待试合上车的任务数">
              待上车 {readyToBoardCount}
            </span>
          )}

          <span
            className={`tag ${ejectedCount > 0 ? 'red' : ''}`}
            title="两次验证未通过被自动甩挂冻结的任务，绝不拖累整趟班车"
          >
            <Icon name="CirclePause" size={12} />
            甩挂冻结 {ejectedCount}
          </span>

          <span className={`tag ${ciMeta.tagClass}`}>
            <Icon name={ciMeta.icon} size={12} />
            {ciMeta.label}
          </span>

          <span
            className={`tag ${fixReachedLimit ? 'orange' : ''}`}
            title="自动修复 PR CI 失败 / 可信 Reviewer 评论次数上限为 2 次"
          >
            <Icon name="Wrench" size={12} />
            自动修 PR {train.fix_attempts}/{MAX_PR_FIX_ATTEMPTS}
          </span>
        </div>
      </div>

      <div className="row spread wrap" style={{ gap: 10 }}>
        <div className="row wrap" style={{ gap: 8 }}>
          <button
            type="button"
            className="btn tiny"
            disabled={busyAction !== null}
            onClick={() => void runAction('create', onCreateTrain)}
          >
            {busyAction === 'create' ? (
              <Icon name="LoaderCircle" size={13} className="spin" />
            ) : (
              <Icon name="Plus" size={13} />
            )}
            新建班车
          </button>

          <button
            type="button"
            className="btn primary tiny"
            disabled={busyAction !== null || (boardedCount === 0 && !train.pr_url)}
            title={
              boardedCount === 0 && !train.pr_url
                ? '请先至少有 1 节车厢试合上车后再汇总发车'
                : '将已上车车厢汇总创建唯一 Draft PR 到主干'
            }
            onClick={() => void runAction('publish', () => onPublishPr(train.id))}
          >
            {busyAction === 'publish' ? (
              <Icon name="LoaderCircle" size={13} className="spin" />
            ) : (
              <Icon name="GitPullRequestDraft" size={13} />
            )}
            {train.pr_url ? '更新汇总 Draft PR' : '汇总发车（创建主 Draft PR）'}
          </button>

          <button
            type="button"
            className="btn tiny"
            disabled={busyAction !== null}
            title="拉取 GitHub Actions CI 状态与白名单可信 Reviewer 评论（忽略陌生人评论防注入）"
            onClick={() => void runAction('sync', () => onSyncPr(train.id))}
          >
            {busyAction === 'sync' ? (
              <Icon name="LoaderCircle" size={13} className="spin" />
            ) : (
              <Icon name="RotateCcw" size={13} />
            )}
            同步 CI & 可信评审
          </button>

          <button
            type="button"
            className="btn tint tiny"
            disabled={!onFixPr || busyAction !== null || fixReachedLimit || !train.pr_url}
            title={
              !onFixPr ? 'SSH 项目请手动处理评审意见' : !train.pr_url
                ? '创建主 Draft PR 后可触发有上限 Auto-Fix'
                : fixReachedLimit
                  ? `已达到 ${MAX_PR_FIX_ATTEMPTS} 次自动修复上限，请人工接管`
                  : '针对 CI 失败日志与可信 Reviewer 意见定向修复（上限 2 次）'
            }
            onClick={() => void runAction('fix', () => onFixPr?.(train.id))}
          >
            {busyAction === 'fix' ? (
              <Icon name="LoaderCircle" size={13} className="spin" />
            ) : (
              <Icon name="Wrench" size={13} />
            )}
            Auto-Fix PR（上限 {MAX_PR_FIX_ATTEMPTS} 次）
          </button>
        </div>

        {train.pr_url && (
          <a
            href={train.pr_url}
            target="_blank"
            rel="noopener noreferrer"
            className="tag green"
            style={{
              textDecoration: 'none',
              padding: '4px 10px',
              border: '1px solid #bce4d3',
              fontWeight: 600,
            }}
          >
            <Icon name="GitPullRequest" size={13} />
            <span className="mono">{train.pr_url.replace(/^https?:\/\/github\.com\//, '')}</span>
            <Icon name="ArrowUpRight" size={13} />
          </a>
        )}
      </div>
    </div>
  );
}
