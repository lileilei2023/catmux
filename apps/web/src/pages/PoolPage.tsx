import { requestJson } from '../api/request';
import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import type {
  Project,
  RunnerMode,
  Task,
  TaskStatus,
  Train,
  WorkflowTemplate,
} from '@relay/shared';
import { DEFAULT_TASK_BUDGET_USD } from '@relay/shared';
import {
  batchCreateTasks,
  boardTrain,
  cleanTask,
  createTask,
  createTaskPr,
  createTrain,
  deleteTask,
  fixTrainPr,
  importIssues,
  listTasks,
  listTrains,
  publishTrainPr,
  startTask,
  syncTrainPr,
  updateProjectTemplate,
  updateTask,
  verifyTask,
} from '../api/wave23Api';
import { DecomposeModal } from '../components/DecomposeModal';
import { FrozenCard } from '../components/FrozenCard';
import { Icon } from '../components/Icon';
import type { IconName } from '../components/icons';
import { PrModal } from '../components/PrModal';
import { TrainBanner } from '../components/TrainBanner';
import { ContextMenu, useContextMenu, type ContextMenuEntry } from '../components/ContextMenu';
import { useRelay } from '../store/RelayContext';
import { formatShortId } from '../utils/format';

export interface PoolPageProps {
  project: Project | null;
  projects: Project[];
  useMock: boolean;
  onProjectUpdated?: (project: Project) => void;
  onOpenSession?: (sessionId: string) => void;
  onNotify?: (message: string) => void;
}

type PoolFilter = '全部' | '待办' | '运行中' | '已上车' | '已冻结' | '已完成';

const POOL_FILTERS: PoolFilter[] = ['全部', '待办', '运行中', '已上车', '已冻结', '已完成'];

const TEMPLATE_OPTIONS: Array<{
  value: WorkflowTemplate;
  label: string;
  desc: string;
  icon: IconName;
}> = [
  {
    value: 'train',
    label: '发布班车 (推荐)',
    desc: '独立 Worktree 过门禁后试合上车，汇总提 1 个主 Draft PR',
    icon: 'GitMerge',
  },
  {
    value: 'direct_pr',
    label: '单任务独立 PR',
    desc: '每个任务从主干拉独立 Worktree 并各自创建 Draft PR',
    icon: 'GitPullRequestDraft',
  },
  {
    value: 'custom',
    label: '无模板自由',
    desc: '不强加班车或固定 PR 管道，自由控制分支与目录',
    icon: 'SlidersHorizontal',
  },
];

const TASK_STATUS_META: Record<
  TaskStatus,
  { label: string; tagClass: string; icon: IconName; group: PoolFilter }
> = {
  backlog: { label: '待整理', tagClass: '', icon: 'CircleDashed', group: '待办' },
  ready: { label: '排队中', tagClass: '', icon: 'Clock3', group: '待办' },
  blocked_by_dep: { label: '依赖暂停', tagClass: 'red', icon: 'Ban', group: '待办' },
  running: { label: '执行中', tagClass: 'blue', icon: 'LoaderCircle', group: '运行中' },
  verifying: { label: '门禁验证中', tagClass: 'blue', icon: 'ShieldCheck', group: '运行中' },
  repairing: { label: 'Strike-1 修复中', tagClass: 'orange', icon: 'Wrench', group: '运行中' },
  needs_you: { label: '待处理', tagClass: 'orange', icon: 'ShieldAlert', group: '运行中' },
  interrupted: { label: '已中断', tagClass: 'orange', icon: 'CirclePause', group: '运行中' },
  boarded: { label: '已上车', tagClass: 'green', icon: 'CheckCheck', group: '已上车' },
  frozen: { label: '已冻结', tagClass: 'red', icon: 'CircleAlert', group: '已冻结' },
  pr_ready: { label: '待交付', tagClass: 'green', icon: 'GitPullRequestDraft', group: '已完成' },
  done: { label: '已验收', tagClass: 'green', icon: 'CircleCheck', group: '已完成' },
};

const PRIORITY_META: Record<1 | 2 | 3, { label: string; cls: string }> = {
  1: { label: '高', cls: 'red' },
  2: { label: '中', cls: 'muted' },
  3: { label: '低', cls: 'dim' },
};

type PrModalState = {
  open: boolean;
  mode: 'task_pr' | 'train_pr' | 'clean';
  title: string;
  branchName: string;
  targetBranch: string;
  summaryLines: string[];
  prUrl?: string | null;
  targetId: string;
};

export function PoolPage({
  project,
  projects,
  useMock,
  onProjectUpdated,
  onOpenSession,
  onNotify,
}: PoolPageProps) {
  const activeProject = project ?? projects[0] ?? null;
  const {
    openPromptDialog, refreshAll, setActivePage, sessions, selectProject, activeSession, health,
    lastTaskSse,
    lastTrainSse,
    setInspectorHidden,
    setInspectorTab,
    setTerminalOpen,
  } = useRelay();
  const alternate = activeSession && activeSession.remote_host_id !== activeProject?.remote_host_id
    ? projects.find(p => p.remote_host_id === activeSession.remote_host_id && p.cwd === activeSession.cwd)
    : undefined;
  const { menu, openMenu, openMenuAt, closeMenu } = useContextMenu();

  const [allTasks, setTasks] = useState<Task[]>([]);
  const tasks = useMemo(() => {
    const groups = new Set(allTasks.filter(t => t.context?.issueNumbers).map(t => t.id));
    return allTasks.filter(t => !t.parent_task_id || !groups.has(t.parent_task_id));
  }, [allTasks]);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [grouping, setGrouping] = useState(false);
  useEffect(() => { setSelectedIds([]); }, [activeProject?.id]);
  async function groupIssues() {
    if (grouping || !activeProject || !selectedIds.length) return;
    setGrouping(true);
    try {
      const group = await requestJson<Task>('/api/tasks/group-issues', {
        method: 'POST', body: JSON.stringify({project_id: activeProject.id, ids: selectedIds}),
      });
      setSelectedIds([]);
      setFilter('全部');
      await reloadData();
      await handleStartTask(group);
    } catch (err) { onNotify?.(String(err)); }
    finally { setGrouping(false); }
  }

  const [trains, setTrains] = useState<Train[]>([]);
  const [selectedTrainId, setSelectedTrainId] = useState<string | null>(null);
  const [workflowTemplate, setWorkflowTemplate] = useState<WorkflowTemplate>(
    activeProject?.workflow_template ?? 'train',
  );
  const [filter, setFilter] = useState<PoolFilter>('全部');
  const [loading, setLoading] = useState(false);
  const [busyTaskIds, setBusyTaskIds] = useState<Record<string, string>>({});
  const [expandedFrozenIds, setExpandedFrozenIds] = useState<Set<string>>(new Set());

  // Modals
  const [createModalOpen, setCreateModalOpen] = useState(false);
  const [editingTask, setEditingTask] = useState<Task | null>(null);
  const [batchModalOpen, setBatchModalOpen] = useState(false);
  const [importModalOpen, setImportModalOpen] = useState(false);
  const [decomposeModalOpen, setDecomposeModalOpen] = useState(false);
  const [prModal, setPrModal] = useState<PrModalState | null>(null);
  const [prModalLoading, setPrModalLoading] = useState(false);

  useEffect(() => {
    if (activeProject) {
      setWorkflowTemplate(activeProject.workflow_template);
    }
  }, [activeProject]);

  const reloadData = useCallback(async () => {
    if (!activeProject) {
      setTasks([]);
      setTrains([]);
      return;
    }
    setLoading(true);
    try {
      const [taskList, trainList] = await Promise.all([
        listTasks(activeProject.id, useMock),
        listTrains(activeProject.id, useMock),
      ]);
      setTasks(taskList);
      setTrains(trainList);
      setSelectedTrainId((prev) => {
        if (prev && trainList.some((t) => t.id === prev)) return prev;
        const openTrain = trainList.find((t) => t.status !== 'merged' && t.status !== 'aborted');
        return openTrain?.id ?? trainList[0]?.id ?? null;
      });
    } catch (err) {
      onNotify?.(`加载需求池失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setLoading(false);
    }
  }, [activeProject, useMock, onNotify]);

  useEffect(() => {
    void reloadData();
  }, [reloadData]);

  // Live SSE updates for tasks (Cron runs, Strike-1/2 transitions, deletions)
  useEffect(() => {
    if (!lastTaskSse || !activeProject) return;
    if (lastTaskSse.kind === 'task_deleted') {
      setTasks((prev) => prev.filter((t) => t.id !== lastTaskSse.id));
      return;
    }
    const incoming = lastTaskSse.task;
    if (incoming.project_id !== activeProject.id) return;
    setTasks((prev) => {
      const exists = prev.some((t) => t.id === incoming.id);
      return exists ? prev.map((t) => (t.id === incoming.id ? incoming : t)) : [incoming, ...prev];
    });
  }, [lastTaskSse, activeProject]);

  // Live SSE updates for release trains
  useEffect(() => {
    if (!lastTrainSse || !activeProject) return;
    const incoming = lastTrainSse.train;
    if (incoming.project_id !== activeProject.id) return;
    setTrains((prev) => {
      const exists = prev.some((tr) => tr.id === incoming.id);
      return exists
        ? prev.map((tr) => (tr.id === incoming.id ? incoming : tr))
        : [incoming, ...prev];
    });
  }, [lastTrainSse, activeProject]);

  const activeTrain = useMemo(
    () => trains.find((tr) => tr.id === selectedTrainId) ?? trains[0] ?? null,
    [trains, selectedTrainId],
  );

  const taskMap = useMemo(() => new Map(tasks.map((t) => [t.id, t])), [tasks]);

  const filteredTasks = useMemo(() => {
    const sorted = [...tasks].sort((a, b) => {
      if (a.priority !== b.priority) return a.priority - b.priority;
      return b.updated_at - a.updated_at;
    });
    if (filter === '全部') return sorted;
    return sorted.filter((t) => TASK_STATUS_META[t.status]?.group === filter);
  }, [tasks, filter]);

  const countsByFilter = useMemo(() => {
    const counts: Record<PoolFilter, number> = {
      全部: tasks.length,
      待办: 0,
      运行中: 0,
      已上车: 0,
      已冻结: 0,
      已完成: 0,
    };
    for (const t of tasks) {
      const grp = TASK_STATUS_META[t.status]?.group;
      if (grp) counts[grp] += 1;
    }
    return counts;
  }, [tasks]);

  const setTaskBusy = (taskId: string, action: string | null) => {
    setBusyTaskIds((prev) => {
      const next = { ...prev };
      if (action === null) delete next[taskId];
      else next[taskId] = action;
      return next;
    });
  };

  const replaceTask = (updated: Task) => {
    setTasks((prev) => {
      const exists = prev.some((t) => t.id === updated.id);
      return exists ? prev.map((t) => (t.id === updated.id ? updated : t)) : [updated, ...prev];
    });
  };

  const replaceTrain = (updated: Train) => {
    setTrains((prev) => {
      const exists = prev.some((tr) => tr.id === updated.id);
      return exists
        ? prev.map((tr) => (tr.id === updated.id ? updated : tr))
        : [updated, ...prev];
    });
  };

  const handleSwitchTemplate = async (nextTpl: WorkflowTemplate) => {
    if (!activeProject || nextTpl === workflowTemplate) return;
    setWorkflowTemplate(nextTpl);
    try {
      const updated = await updateProjectTemplate(activeProject.id, nextTpl, useMock);
      onProjectUpdated?.({ ...activeProject, ...updated, workflow_template: nextTpl });
      const label = TEMPLATE_OPTIONS.find((o) => o.value === nextTpl)?.label ?? nextTpl;
      onNotify?.(`已切换工作流模板为：${label}`);
    } catch (err) {
      setWorkflowTemplate(activeProject.workflow_template);
      onNotify?.(`切换模板失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  // ---- Train Banner Actions ----

  const handleCreateTrain = async () => {
    if (!activeProject) return;
    try {
      const created = await createTrain(
        {
          project_id: activeProject.id,
        },
        useMock,
      );
      replaceTrain(created);
      setSelectedTrainId(created.id);
      onNotify?.(`已创建发布班车 ${created.name}（${created.branch_name}）`);
    } catch (err) {
      onNotify?.(`新建班车失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleOpenPublishTrainModal = (trainId: string) => {
    const tr = trains.find((x) => x.id === trainId);
    if (!tr) return;
    const boarded = tasks.filter((t) => t.train_id === tr.id && t.status === 'boarded');
    const ejected = tasks.filter((t) => t.train_id === tr.id && t.status === 'frozen');
    const lines = boarded.map(
      (t) =>
        `${t.context?.issueNumbers?.map(n => 'Closes #' + n).join(' · ') ?? ''} ${t.github_issue_num ? `Closes #${t.github_issue_num} · ` : ''}${t.title}（${t.candidate_sha?.slice(0, 7) ?? 'verified'}）`,
    );
    if (ejected.length > 0) {
      lines.push(`已甩挂冻结 ${ejected.length} 项任务（不包含在本次主 Draft PR 中）`);
    }
    setPrModal({
      open: true,
      mode: 'train_pr',
      title: `${tr.name} · 汇总 ${boarded.length} 节已上车车厢`,
      branchName: tr.branch_name,
      targetBranch: tr.base_branch,
      summaryLines: lines.length > 0 ? lines : ['包含当前班车分支全部已验证提交。'],
      prUrl: tr.pr_url,
      targetId: tr.id,
    });
  };

  const handleSyncTrainPr = async (trainId: string) => {
    try {
      const res = await syncTrainPr(trainId, useMock);
      replaceTrain(res.train);
      const commentInfo =
        res.trustedComments.length > 0
          ? `收到 ${res.trustedComments.length} 条可信评审`
          : '暂无新可信评审';
      const ignoredInfo =
        res.ignoredUntrustedCount > 0
          ? `（已忽略 ${res.ignoredUntrustedCount} 条非白名单评论）`
          : '';
      onNotify?.(`CI 状态：${res.ciStatus} · ${commentInfo}${ignoredInfo}`);
    } catch (err) {
      onNotify?.(`同步 CI 失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleFixTrainPr = async (trainId: string) => {
    try {
      const res = await fixTrainPr(trainId, useMock);
      replaceTrain(res.train);
      if (!res.triggered) {
        const warnMsg =
          res.reason === 'no_actionable_signals'
            ? '暂无需要自动修复的 CI 失败或白名单评论'
            : res.reason === 'pr_fix_attempts_exceeded'
              ? '已达自动修复上限（2 次），请人工介入'
              : res.reason === 'daily_budget_exceeded'
                ? '今日预算已达上限，无法触发自动修复'
                : res.message || res.reason || '未触发自动修复';
        onNotify?.(warnMsg);
        return;
      }
      onNotify?.(res.message ?? '已触发 Auto-Fix PR 定向修复');
      if (res.session?.id && onOpenSession) {
        onOpenSession(res.session.id);
      }
    } catch (err) {
      onNotify?.(`Auto-Fix PR 失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  // ---- Task Actions ----

  const handleStartTask = async (task: Task) => {
    setTaskBusy(task.id, 'start');
    try {
      const res = await startTask(
        task.id,
        {
          runner_mode: task.runner_mode,
          train_id: (task.context?.template ?? workflowTemplate) === 'train' ? task.train_id ?? activeTrain?.id : null,
        },
        useMock,
      );
      replaceTask(res.task);
      await refreshAll();
      if (res.sessionId) onOpenSession?.(res.sessionId);
      onNotify?.(`已启动任务「${task.title}」`);
    } catch (err) {
      onNotify?.(`启动任务失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setTaskBusy(task.id, null);
    }
  };

  const handleVerifyTask = async (task: Task) => {
    setTaskBusy(task.id, 'verify');
    try {
      const res = await verifyTask(task.id, useMock);
      replaceTask(res.task);
      onNotify?.(
        res.gateReport.passed
          ? `${res.task.status === 'boarded' ? '已上车' : '验收完成'} · ${res.gateReport.checks.filter(c => c.status === 'pass').length} 项通过，${res.gateReport.checks.filter(c => c.status === 'skipped').length} 项跳过`
          : `任务「${task.title}」门禁存在失败项，请查看详情`,
      );
      if (useMock) {
        // Reload so unblocked dependent tasks refresh immediately in mock mode
        const refreshed = await listTasks(activeProject?.id, useMock);
        setTasks(refreshed);
      }
    } catch (err) {
      onNotify?.(`门禁验证失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setTaskBusy(task.id, null);
    }
  };

  const handleBoardTask = async (task: Task) => {
    const trainId = task.train_id ?? activeTrain?.id;
    if (!trainId) {
      onNotify?.('请先在上方点击「新建班车」后再执行试合上车');
      return;
    }
    setTaskBusy(task.id, 'board');
    try {
      const res = await boardTrain(trainId, task.id, useMock);
      replaceTask(res.task);
      replaceTrain(res.train);
      if (res.ejected) {
        setExpandedFrozenIds((prev) => new Set(prev).add(task.id));
        onNotify?.(res.reason ?? `任务「${task.title}」试合失败，已自动甩挂冻结`);
      } else {
        onNotify?.(res.reason ?? `任务「${task.title}」已试合上车并自动清理 Worktree`);
      }
    } catch (err) {
      onNotify?.(`试合上车失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setTaskBusy(task.id, null);
    }
  };

  const handleOpenTaskPrModal = (task: Task) => {
    const summaryLines: string[] = [];
    if (task.github_issue_num) summaryLines.push(`自动关联并关闭 GitHub Issue #${task.github_issue_num}`);
    if (task.gate_report) {
      const passCnt = task.gate_report.checks.filter((c) => c.status === 'pass').length;
      summaryLines.push(`0-Token 确定性门禁：${passCnt}/${task.gate_report.checks.length} 项通过`);
    }
    if (task.candidate_sha) {
      summaryLines.push(`候选提交：${task.candidate_sha.slice(0, 7)}`);
    }
    if (task.acceptance.length > 0) {
      summaryLines.push(`验收标准：${task.acceptance.join('；')}`);
    }
    setPrModal({
      open: true,
      mode: 'task_pr',
      title: task.title,
      branchName: task.branch_name || `relay/${task.id}`,
      targetBranch: activeProject?.pr_target_branch || 'main',
      summaryLines,
      prUrl: task.pr_url,
      targetId: task.id,
    });
  };

  const handleOpenCleanModal = (task: Task) => {
    setPrModal({
      open: true,
      mode: 'clean',
      title: task.title,
      branchName: task.branch_name || `relay/${task.id}`,
      targetBranch:
        workflowTemplate === 'train' && activeTrain
          ? activeTrain.branch_name
          : activeProject?.default_base_branch || 'main',
      summaryLines: [
        `隔离目录：${task.worktree_path || '（已清理或无独立 Worktree）'}`,
        '清理前先执行离线 git merge-tree 校验提交内容已并入目标分支',
        '保留历史事件、产物记录与门禁报告供随时审计',
      ],
      prUrl: task.pr_url,
      targetId: task.id,
    });
  };

  const handleConfirmPrModal = async () => {
    if (!prModal) return;
    setPrModalLoading(true);
    try {
      if (prModal.mode === 'train_pr') {
        const res = await publishTrainPr(prModal.targetId, useMock);
        replaceTrain(res.train);
        setPrModal((prev) => (prev ? { ...prev, prUrl: res.prUrl } : null));
        onNotify?.(
          res.alreadyExisted
            ? `已同步已有班车 Draft PR：${res.prUrl}`
            : `班车汇总 Draft PR 已创建：${res.prUrl}`,
        );
      } else if (prModal.mode === 'task_pr') {
        const res = await createTaskPr(prModal.targetId, { draft: true }, useMock);
        replaceTask(res.task);
        setPrModal((prev) => (prev ? { ...prev, prUrl: res.prUrl } : null));
        onNotify?.(`任务 Draft PR 已创建：${res.prUrl}`);
      } else {
        const res = await cleanTask(prModal.targetId, useMock);
        replaceTask(res.task);
        onNotify?.(res.message ?? '已完成安全清理');
        setPrModal(null);
      }
    } catch (err) {
      onNotify?.('操作失败。' + String(err));
    } finally {
      setPrModalLoading(false);
    }
  };

  const toggleFrozenExpand = (taskId: string) => {
    setExpandedFrozenIds((prev) => {
      const next = new Set(prev);
      if (next.has(taskId)) next.delete(taskId);
      else next.add(taskId);
      return next;
    });
  };

  const handleSetTaskPriority = async (task: Task, priority: 1 | 2 | 3) => {
    if (task.priority === priority) return;
    setTaskBusy(task.id, 'priority');
    try {
      const updated = await updateTask(task.id, { priority }, useMock);
      replaceTask(updated);
      onNotify?.(`任务「${task.title}」优先级已切换为 P${priority} ${PRIORITY_META[priority].label}`);
    } catch (err) {
      onNotify?.(`修改优先级失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setTaskBusy(task.id, null);
    }
  };

  const handleDeleteTask = (task: Task) => {
    openPromptDialog({
      mode: 'confirm',
      danger: true,
      title: '删除需求任务',
      description: `确定要从需求池删除任务「${task.title}」吗？此操作不可撤销。`,
      confirmLabel: '确认删除',
      onConfirm: async () => {
        try {
          await deleteTask(task.id, useMock);
          setTasks((prev) => prev.filter((t) => t.id !== task.id));
          onNotify?.(`已删除任务「${task.title}」`);
        } catch (err) {
          onNotify?.(`删除任务失败：${err instanceof Error ? err.message : String(err)}`);
        }
      },
    });
  };

  const buildTaskMenu = (
    task: Task,
    opts: {
      canStart: boolean;
      canVerify: boolean;
      canCreatePr: boolean;
      canClean: boolean;
      busy: boolean;
    },
  ): ContextMenuEntry[] => {
    const entries: ContextMenuEntry[] = [
      {
        id: 'edit-task',
        label: '编辑任务',
        icon: 'Pencil',
        disabled: opts.busy,
        onSelect: () => setEditingTask(task),
      },
      {
        id: 'start-task',
        label: '启动执行',
        icon: 'Play',
        disabled: !opts.canStart || opts.busy,
        onSelect: () => handleStartTask(task),
      },
      {
        id: 'verify-task',
        label: '运行 0-Token 门禁',
        icon: 'ShieldCheck',
        disabled: !opts.canVerify || opts.busy,
        onSelect: () => handleVerifyTask(task),
      },
      { type: 'separator', id: 'sep-prio' },
      { type: 'label', id: 'lbl-prio', label: '切换优先级' },
      {
        id: 'prio-1',
        label: 'P1 高优先级',
        icon: 'Flag',
        checked: task.priority === 1,
        disabled: opts.busy,
        onSelect: () => handleSetTaskPriority(task, 1),
      },
      {
        id: 'prio-2',
        label: 'P2 中优先级',
        icon: 'Flag',
        checked: task.priority === 2,
        disabled: opts.busy,
        onSelect: () => handleSetTaskPriority(task, 2),
      },
      {
        id: 'prio-3',
        label: 'P3 低优先级',
        icon: 'Flag',
        checked: task.priority === 3,
        disabled: opts.busy,
        onSelect: () => handleSetTaskPriority(task, 3),
      },
      { type: 'separator', id: 'sep-ops' },
    ];

    if (task.session_id && onOpenSession) {
      entries.push({
        id: 'open-session',
        label: '打开关联会话',
        icon: 'ExternalLink',
        onSelect: () => onOpenSession(task.session_id!),
      });
    }

    if (opts.canCreatePr) {
      entries.push({
        id: 'create-pr',
        label: task.pr_url ? '查看 / 更新 Draft PR' : '创建 Draft PR',
        icon: 'GitPullRequestDraft',
        disabled: opts.busy,
        onSelect: () => handleOpenTaskPrModal(task),
      });
    }

    if (opts.canClean) {
      entries.push({
        id: 'clean-worktree',
        label: '清理 Worktree',
        icon: 'Archive',
        disabled: opts.busy,
        onSelect: () => handleOpenCleanModal(task),
      });
    }

    entries.push(
      { type: 'separator', id: 'sep-del' },
      {
        id: 'delete-task',
        label: '删除任务',
        icon: 'Trash2',
        danger: true,
        disabled: opts.busy,
        onSelect: () => handleDeleteTask(task),
      },
    );

    return entries;
  };

  if (!activeProject) {
    return (
      <section className="page">
        <div className="pageinner">
          <div className="box empty-state">
            <h3>尚未选择本地项目</h3>
            <p className="small">请先在左侧栏新建或切换一个本地 Git 仓库项目，再管理需求池与发布班车。</p>
          </div>
        </div>
      </section>
    );
  }

  return (
    <section className="page">
      <div className="pageinner">
        {alternate && <div className="row wrap flow-panel">
          当前需求池属于「{activeProject.name}」，最近的对话使用「{alternate.name}」仓库。
          <button className="btn tiny" onClick={() => selectProject(alternate.id)}>切到 {alternate.name} 导入 Issue</button>
        </div>}
        {/* Page Header */}
        <div className="row pagehead spread wrap" style={{ gap: 14 }}>
          <div>
            <h2>需求池</h2>
            <p>在对话里直接说需求会自动登记到这里；也可以导入 Issue → 勾选需求 → 在工作台开发 → 验收上车 → 创建班车 PR。</p>
          </div>

          <div className="row wrap" style={{ gap: 8 }}>
            <button
              type="button"
              className="btn tint"
              onClick={() => setDecomposeModalOpen(true)}
            >
              <Icon name="WandSparkles" size={14} />
              批量拆解需求
            </button>
            <button
              type="button"
              className="btn"
              onClick={() => setImportModalOpen(true)}
            >
              <Icon name="Download" size={14} />
              从 GitHub Issue 导入
            </button>
            <button
              type="button"
              className="btn"
              onClick={() => setBatchModalOpen(true)}
            >
              <Icon name="ListPlus" size={14} />
              批量录入
            </button>
            <button
              type="button"
              className="btn primary"
              onClick={() => setCreateModalOpen(true)}
            >
              <Icon name="Plus" size={14} />
              新建任务
            </button>
          </div>
        </div>

        <div className="row wrap flow-panel">
          <span title={activeProject.cwd}>{activeProject.name} · {activeProject.remote_host_id ? 'SSH · 由你启动开发和验收' : '本机 · 可由自动化领取就绪的 API 任务'}</span>
          <button className="btn tiny" onClick={() => setActivePage('schedule')}>查看自动化 →</button>
          <span className="push" />
          {selectedIds.length > 0 && <>
            <button className="btn tiny" disabled={grouping} onClick={() => setSelectedIds([])}>取消选择</button>
            <button className="btn primary" disabled={grouping} onClick={() => void groupIssues()}>
              {grouping ? '创建中…' : '用 ' + selectedIds.length + ' 个 Issue 新建班车对话'}
            </button>
          </>}
        </div>
        {/* Workflow Template Switcher */}
        <div
          className="box"
          style={{ padding: '12px 14px', marginBottom: 16, background: 'white' }}
        >
          <div className="row spread wrap" style={{ gap: 10 }}>
            <div className="row" style={{ gap: 7 }}>
              <Icon name="Workflow" size={15} className="muted" />
              <span style={{ fontSize: 13, fontWeight: 600 }}>项目默认模板</span>
              <span className="small dim">({activeProject.name})</span>
            </div>

            <div className="row wrap" style={{ gap: 6 }}>
              {TEMPLATE_OPTIONS.map((opt) => {
                const selected = workflowTemplate === opt.value;
                return (
                  <button
                    key={opt.value}
                    type="button"
                    className={`btn tiny ${selected ? 'tint' : ''}`}
                    title={opt.desc}
                    style={{
                      borderColor: selected ? '#f0d5c8' : undefined,
                      fontWeight: selected ? 600 : 500,
                    }}
                    onClick={() => void handleSwitchTemplate(opt.value)}
                  >
                    <Icon name={opt.icon} size={13} />
                    {opt.label}
                  </button>
                );
              })}
            </div>
          </div>
        </div>

        {/* Release Train Banner (only in train template) */}
        {(workflowTemplate === 'train' || trains.length > 0) && (
          <TrainBanner
            train={activeTrain}
            trains={trains}
            tasks={tasks}
            baseBranch={activeProject.default_base_branch}
            onSelectTrain={setSelectedTrainId}
            onCreateTrain={handleCreateTrain}
            onPublishPr={handleOpenPublishTrainModal}
            onSyncPr={handleSyncTrainPr}
            onFixPr={activeProject.remote_host_id ? undefined : handleFixTrainPr}
          />
        )}

        {/* Filter Bar */}
        <div className="row spread wrap" style={{ marginBottom: 12, gap: 10 }}>
          <div className="filters" style={{ margin: 0 }}>
            {POOL_FILTERS.map((f) => (
              <button
                key={f}
                type="button"
                className={filter === f ? 'sel' : ''}
                onClick={() => setFilter(f)}
              >
                {f}
                {countsByFilter[f] > 0 && (
                  <span className="small" style={{ marginLeft: 3 }}>
                    ({countsByFilter[f]})
                  </span>
                )}
              </button>
            ))}
          </div>

          <button
            type="button"
            className="btn tiny"
            disabled={loading}
            onClick={() => void reloadData()}
          >
            <Icon name="RotateCcw" size={12} className={loading ? 'spin' : ''} />
            刷新队列
          </button>
        </div>

        {/* Task List */}
        {filteredTasks.length > 0 ? (
          <div className="box" style={{ padding: 0, overflow: 'hidden' }}>
            {filteredTasks.map((task, idx) => {
              const statusMeta = TASK_STATUS_META[task.status] ?? TASK_STATUS_META.ready;
              const prioMeta = PRIORITY_META[task.priority] ?? PRIORITY_META[2];
              const busyAction = busyTaskIds[task.id];
              const isFrozen = task.status === 'frozen';
              const frozenExpanded = expandedFrozenIds.has(task.id);

              const gateSummary = task.gate_report
                ? (() => {
                    const total = task.gate_report.checks.length;
                    const pass = task.gate_report.checks.filter((c) => c.status === 'pass').length;
                    return {
                      passed: task.gate_report.passed,
                      text: task.gate_report.passed
                        ? `门禁 ${pass}/${total} 通过`
                        : `门禁 ${pass}/${total} 未通过`,
                    };
                  })()
                : null;

              const canStart =
                task.status === 'backlog' ||
                task.status === 'ready' ||
                task.status === 'interrupted';
              const canVerify =
                task.status === 'running' ||
                task.status === 'repairing' ||
                task.status === 'needs_you' ||
                task.status === 'frozen' ||
                task.status === 'pr_ready';
              const taskTemplate = task.context?.template ?? workflowTemplate;
              const canBoard =
                taskTemplate === 'train' &&
                (task.status === 'pr_ready' ||
                  (task.gate_report?.passed &&
                    task.status !== 'boarded' &&
                    task.status !== 'done'));
              const canCreatePr =
                (taskTemplate !== 'train' &&
                  (task.status === 'pr_ready' || Boolean(task.gate_report?.passed))) ||
                (taskTemplate === 'train' && task.status === 'pr_ready');
              const canClean =
                Boolean(task.worktree_path) &&
                (task.status === 'pr_ready' ||
                  task.status === 'boarded' ||
                  task.status === 'done');

              return (
                <div
                  key={task.id}
                  onContextMenu={(e) =>
                    openMenu(
                      e,
                      buildTaskMenu(task, {
                        canStart,
                        canVerify,
                        canCreatePr,
                        canClean,
                        busy: Boolean(busyAction),
                      }),
                    )
                  }
                  style={{
                    padding: '15px 18px',
                    borderBottom: idx < filteredTasks.length - 1 ? '1px solid #f5f4ed' : 0,
                    background: isFrozen ? '#fffcfc' : 'white',
                  }}
                >
                  <div className="row spread wrap" style={{ gap: 12, alignItems: 'flex-start' }}>
                    {/* Left: Title & Metadata */}
                    <div className="grow" style={{ minWidth: 260 }}>
                      <div className="row wrap" style={{ gap: 8, marginBottom: 5 }}>
                        <span className="mono small dim">
                          {task.github_issue_num ? `#${task.github_issue_num}` : `#${formatShortId(task.id)}`}
                        </span>
                        {!!task.github_issue_num && canStart && !task.session_id && !useMock && (
                          <input type="checkbox" aria-label={'选择 Issue #' + task.github_issue_num}
                            checked={selectedIds.includes(task.id)} disabled={grouping}
                            onChange={e => setSelectedIds(e.target.checked ? [...selectedIds, task.id] : selectedIds.filter(id => id !== task.id))} />
                        )}
                        <strong style={{ fontSize: 14.5 }}>{task.title}</strong>
                        {task.context?.template && <span className="small">{taskTemplate === 'train' ? '发布班车' : '独立 PR'}</span>}
                        {task.context?.sourceSessionId && sessions.some(x => x.id === task.context?.sourceSessionId) &&
                          <button className="btn tiny" onClick={() => onOpenSession?.(task.context!.sourceSessionId!)}>来源对话</button>}

                        <span className={`tag ${statusMeta.tagClass}`}>
                          <Icon
                            name={statusMeta.icon}
                            size={12}
                            className={task.status === 'running' || task.status === 'verifying' ? 'spin' : ''}
                          />
                          {statusMeta.label}
                        </span>

                        <span
                          className="tag"
                          style={{ background: '#f5f4ed' }}
                          title="任务优先级"
                        >
                          <Icon name="Flag" size={11} className={prioMeta.cls} />
                          <span className={prioMeta.cls}>P{task.priority} {prioMeta.label}</span>
                        </span>

                        <span
                          className={`compliance-badge ${task.runner_mode}`}
                          style={{ padding: '1px 7px', fontSize: 11.5 }}
                        >
                          {task.runner_mode === 'api_sdk' ? 'API SDK 无人值守' : '原生订阅伴侣'}
                        </span>

                        {gateSummary && (
                          <span className={`tag ${gateSummary.passed ? 'green' : 'red'}`}>
                            <Icon
                              name={gateSummary.passed ? 'ShieldCheck' : 'ShieldX'}
                              size={12}
                            />
                            {gateSummary.text}
                          </span>
                        )}
                      </div>

                      {task.description && (
                        <div
                          className="small"
                          style={{
                            color: '#6d6b63',
                            marginBottom: 7,
                            lineHeight: 1.55,
                            // Copying from here must keep the line breaks.
                            whiteSpace: 'pre-wrap',
                            maxHeight: 180,
                            overflow: 'auto',
                          }}
                        >
                          {task.description}
                        </div>
                      )}

                      <div className="row wrap small" style={{ gap: 10 }}>
                        {task.depends_on.length > 0 && (
                          <span className="row wrap" style={{ gap: 5 }}>
                            <Icon name="GitFork" size={12} className="muted" />
                            <span>依赖：</span>
                            {task.depends_on.map((depId) => {
                              const dep = taskMap.get(depId);
                              return (
                                <code key={depId}>
                                  {dep ? dep.title.slice(0, 14) : formatShortId(depId)}
                                </code>
                              );
                            })}
                          </span>
                        )}

                        {task.branch_name && (
                          <span className="row" style={{ gap: 4 }}>
                            <Icon name="GitBranch" size={12} className="muted" />
                            <span className="mono">{task.branch_name}</span>
                          </span>
                        )}

                        {task.pr_url && (
                          <a
                            href={task.pr_url}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="row blue"
                            style={{ gap: 4, textDecoration: 'none', fontWeight: 550 }}
                          >
                            <Icon name="GitPullRequest" size={12} />
                            <span className="mono">Draft PR</span>
                            <Icon name="ArrowUpRight" size={11} />
                          </a>
                        )}

                        <span className="dim mono">
                          上限 ${task.budget_usd.toFixed(2)} · {task.max_turns} 轮
                        </span>
                      </div>
                    </div>

                    {/* Right: Actions */}
                    <div className="row wrap" style={{ gap: 6, flexShrink: 0 }}>
                      {canStart && !activeProject.remote_host_id && task.runner_mode === 'native' && (!task.context || task.context.agent === 'claude') &&
                        <button className="btn tiny" onClick={async () => {
                          if (!useMock && !health?.runners.some(r => r.mode === 'api_sdk' && r.available)) {
                            onNotify?.('尚未配置 API 执行器，请先在执行器页面完成配置');
                            return;
                          }
                          if (!window.confirm('允许已启用的自动化使用 API 额度领取这项需求？')) return;
                          try {
                            replaceTask(await updateTask(task.id, { runner_mode: 'api_sdk', status: 'ready' }, useMock));
                            setActivePage('schedule');
                          } catch (err) { onNotify?.(String(err)); }
                        }}>加入自动化</button>}
                      {canStart && (
                        <button
                          type="button"
                          className="btn tint tiny"
                          disabled={Boolean(busyAction)}
                          onClick={() => void handleStartTask(task)}
                        >
                          {busyAction === 'start' ? (
                            <Icon name="LoaderCircle" size={12} className="spin" />
                          ) : (
                            <Icon name="Play" size={12} />
                          )}
                          启动
                        </button>
                      )}

                      {canVerify && (
                        <button
                          type="button"
                          className="btn tiny"
                          disabled={Boolean(busyAction)}
                          onClick={() => void handleVerifyTask(task)}
                        >
                          {busyAction === 'verify' ? (
                            <Icon name="LoaderCircle" size={12} className="spin" />
                          ) : (
                            <Icon name="ShieldCheck" size={12} />
                          )}
                          {taskTemplate === 'train' ? '验收并上车' : '验收'}
                        </button>
                      )}

                      {canBoard && (
                        <button
                          type="button"
                          className="btn primary tiny"
                          disabled={Boolean(busyAction)}
                          onClick={() => void handleBoardTask(task)}
                        >
                          {busyAction === 'board' ? (
                            <Icon name="LoaderCircle" size={12} className="spin" />
                          ) : (
                            <Icon name="GitMerge" size={12} />
                          )}
                          试合上车
                        </button>
                      )}

                      {canCreatePr && (
                        <button
                          type="button"
                          className="btn tiny"
                          disabled={Boolean(busyAction)}
                          onClick={() => handleOpenTaskPrModal(task)}
                        >
                          <Icon name="GitPullRequestDraft" size={12} />
                          {task.pr_url ? '查看/更新 PR' : 'Draft PR'}
                        </button>
                      )}

                      {canClean && (
                        <button
                          type="button"
                          className="btn tiny"
                          disabled={Boolean(busyAction)}
                          onClick={() => handleOpenCleanModal(task)}
                        >
                          <Icon name="Archive" size={12} />
                          清理
                        </button>
                      )}

                      {isFrozen && (
                        <button
                          type="button"
                          className="btn danger tiny"
                          onClick={() => toggleFrozenExpand(task.id)}
                        >
                          <Icon name="CircleAlert" size={12} />
                          {frozenExpanded ? '收起冻结现场' : '展开冻结现场'}
                        </button>
                      )}

                      <button
                        type="button"
                        className="btn tiny"
                        disabled={Boolean(busyAction)}
                        onClick={() => setEditingTask(task)}
                      >
                        <Icon name="Pencil" size={12} />
                        编辑
                      </button>

                      {task.session_id && onOpenSession && (
                        <button
                          type="button"
                          className="btn tiny"
                          onClick={() => onOpenSession(task.session_id!)}
                        >
                          <Icon name="ArrowUpRight" size={12} />
                          打开会话
                        </button>
                      )}

                      <button
                        type="button"
                        className="icon"
                        style={{ width: 28, height: 28 }}
                        aria-label="更多任务操作"
                        title="更多操作（右键同样可打开）"
                        onClick={(e) => {
                          e.stopPropagation();
                          const rect = e.currentTarget.getBoundingClientRect();
                          openMenuAt(
                            rect.right - 4,
                            rect.bottom + 4,
                            buildTaskMenu(task, {
                              canStart,
                              canVerify,
                              canCreatePr,
                              canClean,
                              busy: Boolean(busyAction),
                            }),
                          );
                        }}
                      >
                        <Icon name="MoreHorizontal" size={15} />
                      </button>
                    </div>
                  </div>

                  {/* Expandable FrozenCard for frozen tasks */}
                  {isFrozen && frozenExpanded && (
                    <div style={{ marginTop: 10 }}>
                      <FrozenCard
                        task={task}
                        gateReport={task.gate_report}
                        onRetry={() => handleStartTask(task)}
                        onOpenInspectorVerify={
                          task.session_id && onOpenSession
                            ? () => {
                                setInspectorHidden(false);
                                setInspectorTab('tests');
                                onOpenSession(task.session_id!);
                              }
                            : undefined
                        }
                        onOpenTerminal={
                          task.session_id && onOpenSession
                            ? () => {
                                setTerminalOpen(true);
                                onOpenSession(task.session_id!);
                              }
                            : undefined
                        }
                      />
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        ) : (
          <div className="box empty-state">
            <h3>当前筛选下暂无任务</h3>
            <p className="small">
              点击上方「批量录入」「从 GitHub Issue 导入」或「批量拆解需求」快速填充需求池。
            </p>
          </div>
        )}

        {/* Footer Queue Info Bar */}
        <div
          className="row spread wrap small"
          style={{ marginTop: 14, padding: '0 4px', gap: 10 }}
        >
          <span>
            本地队列 · 单写者串行 · {countsByFilter['待办']} 项排队 ·{' '}
            {countsByFilter['运行中']} 项运行中 · {countsByFilter['已上车']} 项已上车 ·{' '}
            {countsByFilter['已冻结']} 项冻结
          </span>
          <span className="mono dim">
            {activeTrain ? '班车基线 ' + activeTrain.base_branch : '项目配置 ' + activeProject.default_base_branch + ' · 启动时检查仓库默认分支'}
          </span>
        </div>
      </div>

      {/* Single Task Create Modal */}
      {createModalOpen && (
        <CreateTaskModal
          projectId={activeProject.id}
          trainId={workflowTemplate === 'train' ? activeTrain?.id ?? null : null}
          existingTasks={tasks}
          useMock={useMock}
          onCreated={(created) => {
            replaceTask(created);
            onNotify?.(`已创建任务「${created.title}」`);
            setCreateModalOpen(false);
          }}
          onClose={() => setCreateModalOpen(false)}
        />
      )}

      {/* Edit Task Modal */}
      {editingTask && (
        <EditTaskModal
          task={editingTask}
          useMock={useMock}
          onSaved={(updated) => {
            replaceTask(updated);
            onNotify?.(`已更新任务「${updated.title}」`);
            setEditingTask(null);
          }}
          onClose={() => setEditingTask(null)}
        />
      )}

      {/* Batch Multi-line Paste Modal */}
      {batchModalOpen && (
        <BatchPasteModal
          projectId={activeProject.id}
          trainId={workflowTemplate === 'train' ? activeTrain?.id ?? null : null}
          useMock={useMock}
          onCreated={(created) => {
            setTasks((prev) => [...created, ...prev]);
            onNotify?.(`已批量录入 ${created.length} 项任务`);
            setBatchModalOpen(false);
          }}
          onClose={() => setBatchModalOpen(false)}
        />
      )}

      {/* GitHub Issue Import Modal */}
      {importModalOpen && (
        <ImportIssuesModal
          projectId={activeProject.id}
          trainId={workflowTemplate === 'train' ? activeTrain?.id ?? null : null}
          useMock={useMock}
          onImported={(res) => {
            if (res.imported.length > 0) {
              setFilter('全部');
              void reloadData();
            }
            onNotify?.(
              res.imported.length > 0
                ? `已从 GitHub 导入 ${res.imported.length} 个 Issue${
                    res.skippedCount > 0 ? `（跳过 ${res.skippedCount} 个已存在项）` : ''
                  }`
                : res.skippedCount ? '已存在 ' + res.skippedCount + ' 条 Issue，可直接勾选' : '查询成功，没有符合条件的开放 Issue',
            );
            setImportModalOpen(false);
          }}
          onClose={() => setImportModalOpen(false)}
        />
      )}

      {/* Warm Decompose Modal */}
      <DecomposeModal
        open={decomposeModalOpen}
        projectId={activeProject.id}
        trainId={workflowTemplate === 'train' ? activeTrain?.id ?? null : null}
        useMock={useMock}
        onEnqueued={(created) => {
          setTasks((prev) => [...created, ...prev]);
        }}
        onClose={() => setDecomposeModalOpen(false)}
        onNotify={onNotify}
      />

      {/* Draft PR / Clean Safety Modal */}
      {prModal && (
        <PrModal
          open={prModal.open}
          mode={prModal.mode}
          title={prModal.title}
          branchName={prModal.branchName}
          targetBranch={prModal.targetBranch}
          summaryLines={prModal.summaryLines}
          prUrl={prModal.prUrl}
          loading={prModalLoading}
          onConfirm={handleConfirmPrModal}
          onClose={() => setPrModal(null)}
        />
      )}

      <ContextMenu menu={menu} onClose={closeMenu} />
    </section>
  );
}

// ============================================================================
// Sub-Modals for PoolPage
// ============================================================================

function CreateTaskModal({
  projectId,
  trainId,
  existingTasks,
  useMock,
  onCreated,
  onClose,
}: {
  projectId: string;
  trainId: string | null;
  existingTasks: Task[];
  useMock: boolean;
  onCreated: (task: Task) => void;
  onClose: () => void;
}) {
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [priority, setPriority] = useState<1 | 2 | 3>(2);
  const [runnerMode, setRunnerMode] = useState<RunnerMode>('native');
  const [acceptanceText, setAcceptanceText] = useState('');
  const [dependsOn, setDependsOn] = useState<string>('');
  const [budgetUsd, setBudgetUsd] = useState(String(DEFAULT_TASK_BUDGET_USD));
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!title.trim()) {
      setErrorMsg('请填写任务标题');
      return;
    }
    setErrorMsg(null);
    setSubmitting(true);
    try {
      const acceptance = acceptanceText
        .split(/\n+/)
        .map((s) => s.trim())
        .filter(Boolean);
      const parsedBudget = Number.parseFloat(budgetUsd);
      const created = await createTask(
        {
          project_id: projectId,
          train_id: trainId,
          title: title.trim(),
          description: description.trim(),
          priority,
          runner_mode: runnerMode,
          acceptance,
          depends_on: dependsOn ? [dependsOn] : [],
          budget_usd: Number.isFinite(parsedBudget) && parsedBudget > 0 ? parsedBudget : 1.5,
        },
        useMock,
      );
      onCreated(created);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="overlay"
      onClick={(e) => {
        if (e.target === e.currentTarget && !submitting) onClose();
      }}
    >
      <section className="modal" role="dialog" aria-modal="true" aria-label="新建需求任务">
        <div className="row spread modalhead">
          <h2>新建需求任务</h2>
          <button type="button" className="icon" aria-label="关闭" onClick={onClose}>
            <Icon name="X" size={17} />
          </button>
        </div>

        <form onSubmit={(e) => void handleSubmit(e)}>
          <label className="field" style={{ marginTop: 0 }}>
            任务标题
            <input
              type="text"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="例如：订单详情页展示退款进度时间轴"
              autoFocus
            />
          </label>

          <label className="field">
            需求说明
            <textarea
              rows={3}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="明确改动范围、兼容要求或涉及模块…"
            />
          </label>

          <div className="grid">
            <label className="field">
              优先级
              <select
                value={priority}
                onChange={(e) => setPriority(Number(e.target.value) as 1 | 2 | 3)}
              >
                <option value={1}>P1 高优先级</option>
                <option value={2}>P2 中优先级</option>
                <option value={3}>P3 低优先级</option>
              </select>
            </label>

            <label className="field">
              执行引擎
              <select
                value={runnerMode}
                onChange={(e) => setRunnerMode(e.target.value as RunnerMode)}
              >
                <option value="native">原生订阅伴侣 (Engine A)</option>
                <option value="api_sdk">API Key 无人值守 (Engine B)</option>
              </select>
            </label>
          </div>

          <div className="grid">
            <label className="field">
              前置依赖任务（可选）
              <select value={dependsOn} onChange={(e) => setDependsOn(e.target.value)}>
                <option value="">无前置依赖</option>
                {existingTasks.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.title} ({t.status})
                  </option>
                ))}
              </select>
            </label>

            <label className="field">
              单任务预算上限 (USD)
              <input
                type="number"
                min="0.2"
                step="0.1"
                value={budgetUsd}
                onChange={(e) => setBudgetUsd(e.target.value)}
              />
            </label>
          </div>

          <label className="field">
            验收标准（每行一条，可选）
            <textarea
              rows={2}
              value={acceptanceText}
              onChange={(e) => setAcceptanceText(e.target.value)}
              placeholder="老订单缺失字段不报错&#10;补齐单元测试且全部通过"
            />
          </label>

          {errorMsg && (
            <div className="small red" style={{ marginTop: 10 }}>
              {errorMsg}
            </div>
          )}

          <div className="actions">
            <button type="button" className="btn" disabled={submitting} onClick={onClose}>
              取消
            </button>
            <button type="submit" className="btn primary" disabled={submitting}>
              <Icon name="Plus" size={14} />
              {submitting ? '入池中…' : '加入需求池'}
            </button>
          </div>
        </form>
      </section>
    </div>
  );
}

function EditTaskModal({
  task,
  useMock,
  onSaved,
  onClose,
}: {
  task: Task;
  useMock: boolean;
  onSaved: (task: Task) => void;
  onClose: () => void;
}) {
  const [title, setTitle] = useState(task.title);
  const [description, setDescription] = useState(task.description ?? '');
  const [acceptanceText, setAcceptanceText] = useState((task.acceptance ?? []).join('\n'));
  const [priority, setPriority] = useState<1 | 2 | 3>(task.priority);
  const [status, setStatus] = useState<TaskStatus>(task.status);
  const [runnerMode, setRunnerMode] = useState<RunnerMode>(task.runner_mode);
  const [budgetUsd, setBudgetUsd] = useState(String(task.budget_usd ?? DEFAULT_TASK_BUDGET_USD));
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const canSwitchBasicStatus = task.status === 'backlog' || task.status === 'ready';

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!title.trim()) {
      setErrorMsg('请填写任务标题');
      return;
    }
    setErrorMsg(null);
    setSubmitting(true);
    try {
      const acceptance = acceptanceText
        .split(/\n+/)
        .map((s) => s.trim())
        .filter(Boolean);
      const parsedBudget = Number.parseFloat(budgetUsd);
      const updated = await updateTask(
        task.id,
        {
          title: title.trim(),
          description: description.trim(),
          acceptance,
          priority,
          status,
          runner_mode: runnerMode,
          budget_usd:
            Number.isFinite(parsedBudget) && parsedBudget > 0
              ? parsedBudget
              : task.budget_usd,
        },
        useMock,
      );
      onSaved(updated);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="overlay"
      onClick={(e) => {
        if (e.target === e.currentTarget && !submitting) onClose();
      }}
    >
      <section className="modal" role="dialog" aria-modal="true" aria-label="编辑任务">
        <div className="row spread modalhead">
          <div className="row">
            <Icon name="Pencil" size={17} className="blue" />
            <h2>编辑任务</h2>
          </div>
          <button type="button" className="icon" aria-label="关闭" onClick={onClose}>
            <Icon name="X" size={17} />
          </button>
        </div>

        <form onSubmit={(e) => void handleSubmit(e)}>
          <label className="field" style={{ marginTop: 0 }}>
            任务标题
            <input
              type="text"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="输入任务标题"
              autoFocus
            />
          </label>

          <label className="field">
            需求说明
            <textarea
              rows={3}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="明确改动范围、兼容要求或涉及模块…"
            />
          </label>

          <div className="grid">
            <label className="field">
              优先级
              <select
                value={priority}
                onChange={(e) => setPriority(Number(e.target.value) as 1 | 2 | 3)}
              >
                <option value={1}>P1 高优先级</option>
                <option value={2}>P2 中优先级</option>
                <option value={3}>P3 低优先级</option>
              </select>
            </label>

            <label className="field">
              任务状态
              <select
                value={status}
                onChange={(e) => setStatus(e.target.value as TaskStatus)}
              >
                {!canSwitchBasicStatus && (
                  <option value={task.status}>
                    当前：{TASK_STATUS_META[task.status]?.label ?? task.status}
                  </option>
                )}
                <option value="backlog">待整理 (backlog)</option>
                <option value="ready">排队中 (ready)</option>
              </select>
            </label>
          </div>

          <div className="grid">
            <label className="field">
              执行引擎
              <select
                value={runnerMode}
                onChange={(e) => setRunnerMode(e.target.value as RunnerMode)}
              >
                <option value="native">原生订阅伴侣 (Engine A)</option>
                <option value="api_sdk">API Key 无人值守 (Engine B)</option>
              </select>
            </label>

            <label className="field">
              单任务预算上限 (USD)
              <input
                type="number"
                min="0.2"
                step="0.1"
                value={budgetUsd}
                onChange={(e) => setBudgetUsd(e.target.value)}
              />
            </label>
          </div>

          <label className="field">
            验收标准（每行一条）
            <textarea
              rows={3}
              value={acceptanceText}
              onChange={(e) => setAcceptanceText(e.target.value)}
              placeholder="老订单缺失字段不报错&#10;补齐单元测试且全部通过"
            />
          </label>

          {errorMsg && (
            <div className="small red" style={{ marginTop: 10 }}>
              {errorMsg}
            </div>
          )}

          <div className="actions">
            <button type="button" className="btn" disabled={submitting} onClick={onClose}>
              取消
            </button>
            <button type="submit" className="btn primary" disabled={submitting}>
              {submitting ? '保存中…' : '保存修改'}
            </button>
          </div>
        </form>
      </section>
    </div>
  );
}

function BatchPasteModal({
  projectId,
  trainId,
  useMock,
  onCreated,
  onClose,
}: {
  projectId: string;
  trainId: string | null;
  useMock: boolean;
  onCreated: (tasks: Task[]) => void;
  onClose: () => void;
}) {
  const [text, setText] = useState('');
  const [priority, setPriority] = useState<1 | 2 | 3>(2);
  const [runnerMode, setRunnerMode] = useState<RunnerMode>('native');
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const parsedLines = useMemo(
    () =>
      text
        .split(/\r?\n/)
        .map((line) => line.replace(/^[-*•\d.)\s]+/, '').trim())
        .filter(Boolean),
    [text],
  );

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (parsedLines.length === 0) {
      setErrorMsg('请至少粘贴一行任务标题');
      return;
    }
    setErrorMsg(null);
    setSubmitting(true);
    try {
      const created = await batchCreateTasks(
        {
          project_id: projectId,
          train_id: trainId,
          tasks: parsedLines.map((line) => {
            const [rawTitle, ...rest] = line.split(/[：:]/);
            const hasDesc = rest.length > 0 && rawTitle.trim().length >= 3;
            return {
              title: hasDesc ? rawTitle.trim() : line,
              description: hasDesc ? rest.join('：').trim() : '',
              priority,
              runner_mode: runnerMode,
            };
          }),
        },
        useMock,
      );
      onCreated(created);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="overlay"
      onClick={(e) => {
        if (e.target === e.currentTarget && !submitting) onClose();
      }}
    >
      <section className="modal" role="dialog" aria-modal="true" aria-label="批量录入需求">
        <div className="row spread modalhead">
          <div className="row">
            <Icon name="ListPlus" size={18} className="blue" />
            <h2>批量录入需求</h2>
          </div>
          <button type="button" className="icon" aria-label="关闭" onClick={onClose}>
            <Icon name="X" size={17} />
          </button>
        </div>

        <form onSubmit={(e) => void handleSubmit(e)}>
          <label className="field" style={{ marginTop: 0 }}>
            每行一条任务（支持「标题：说明」格式，纯代码解析 0 Token）
            <textarea
              rows={6}
              value={text}
              onChange={(e) => setText(e.target.value)}
              placeholder={
                '修复订单分页跳转闪烁：切页时保留上一页骨架屏\n补充退款失败重试按钮：限制 3 秒防抖\n更新接口错误码文档'
              }
              autoFocus
            />
          </label>

          <div className="grid">
            <label className="field">
              默认优先级
              <select
                value={priority}
                onChange={(e) => setPriority(Number(e.target.value) as 1 | 2 | 3)}
              >
                <option value={1}>P1 高</option>
                <option value={2}>P2 中</option>
                <option value={3}>P3 低</option>
              </select>
            </label>

            <label className="field">
              默认执行引擎
              <select
                value={runnerMode}
                onChange={(e) => setRunnerMode(e.target.value as RunnerMode)}
              >
                <option value="native">原生订阅伴侣</option>
                <option value="api_sdk">API Key 无人值守</option>
              </select>
            </label>
          </div>

          {errorMsg && (
            <div className="small red" style={{ marginTop: 10 }}>
              {errorMsg}
            </div>
          )}

          <div className="actions">
            <span className="small push">已识别 {parsedLines.length} 条任务</span>
            <button type="button" className="btn" disabled={submitting} onClick={onClose}>
              取消
            </button>
            <button
              type="submit"
              className="btn primary"
              disabled={submitting || parsedLines.length === 0}
            >
              {submitting ? '入池中…' : `批量入池 (${parsedLines.length})`}
            </button>
          </div>
        </form>
      </section>
    </div>
  );
}

function ImportIssuesModal({
  projectId,
  trainId,
  useMock,
  onImported,
  onClose,
}: {
  projectId: string;
  trainId: string | null;
  useMock: boolean;
  onImported: (res: { imported: Task[]; skippedCount: number }) => void;
  onClose: () => void;
}) {
  const [label, setLabel] = useState('');
  const [limit, setLimit] = useState('10');
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const handleImport = async (e: FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    setSubmitting(true);
    try {
      const parsedLimit = Number.parseInt(limit, 10);
      const res = await importIssues(
        {
          project_id: projectId,
          train_id: trainId,
          label: label.trim() || undefined,
          limit: Number.isFinite(parsedLimit) && parsedLimit > 0 ? parsedLimit : 10,
        },
        useMock,
      );
      onImported(res);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="overlay"
      onClick={(e) => {
        if (e.target === e.currentTarget && !submitting) onClose();
      }}
    >
      <section className="modal" role="dialog" aria-modal="true" aria-label="从 GitHub Issue 导入">
        <div className="row spread modalhead">
          <div className="row">
            <Icon name="Download" size={18} className="blue" />
            <h2>从 GitHub Issue 导入</h2>
          </div>
          <button type="button" className="icon" aria-label="关闭" onClick={onClose}>
            <Icon name="X" size={17} />
          </button>
        </div>

        <form onSubmit={(e) => void handleImport(e)}>
          <p className="small" style={{ marginBottom: 12 }}>
            通过项目执行器已登录的 <code>gh issue list</code> 拉取开放中的 Issue 到当前需求池，提交 Draft PR 时将自动附带 <code>Closes #编号</code>。
          </p>

          <div className="grid">
            <label className="field" style={{ marginTop: 0 }}>
              按标签筛选（可选）
              <input
                type="text"
                value={label}
                onChange={(e) => setLabel(e.target.value)}
                placeholder="例如：relay-ready / bug"
              />
            </label>

            <label className="field" style={{ marginTop: 0 }}>
              单次最多导入条数
              <input
                type="number"
                min="1"
                max="50"
                value={limit}
                onChange={(e) => setLimit(e.target.value)}
              />
            </label>
          </div>

          {errorMsg && (
            <div className="small red" style={{ marginTop: 10 }}>
              {errorMsg}
            </div>
          )}

          <div className="actions">
            <button type="button" className="btn" disabled={submitting} onClick={onClose}>
              取消
            </button>
            <button type="submit" className="btn primary" disabled={submitting}>
              {submitting ? (
                <Icon name="LoaderCircle" size={14} className="spin" />
              ) : (
                <Icon name="Download" size={14} />
              )}
              {submitting ? '正在拉取 Issue…' : '立即导入'}
            </button>
          </div>
        </form>
      </section>
    </div>
  );
}
