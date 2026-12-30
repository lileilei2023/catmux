import { useEffect, useMemo, useState, type FormEvent, type MouseEvent } from 'react';
import type {
  Artifact,
  ArtifactKind,
  DiffFile,
  GateCheckId,
  GateCheckResult,
  GateEventPayload,
  GateReport,
  Session,
  SessionDiffResponse,
  SessionEvent,
} from '@relay/shared';
import { FileTypeBadge, Icon } from './Icon';
import type { IconName } from './icons';
import { ContextMenu, useContextMenu, type ContextMenuEntry } from './ContextMenu';
import { useRelay } from '../store/RelayContext';
import { FilesPanel } from './FilesPanel';
import { HistoryPanel } from './HistoryPanel';
import {
  basename,
  copyToClipboard,
  dirname,
  formatClockTime,
  highlightCodeLine,
} from '../utils/format';

interface InspectorProps {
  session: Session;
  diff: SessionDiffResponse | undefined;
  artifacts: Artifact[];
  events: SessionEvent[];
  gateReport?: GateReport | null;
  /** Worktree the chat is currently building in, if any. */
  worktree?: string | null;
}

const CANONICAL_GATES: Array<{
  checkId: GateCheckId;
  title: string;
  desc: string;
}> = [
  {
    checkId: 'scope',
    title: '变更范围',
    desc: '验证修改文件均在工作区内，无凭据文件或异常大文件误提交',
  },
  {
    checkId: 'static_anti_gaming',
    title: '静态与反作弊',
    desc: '拦截 test.skip / xfail / 删断言与过程废话注释，并执行 Lint',
  },
  {
    checkId: 'typecheck',
    title: '类型检查',
    desc: '执行项目配置的静态类型校验命令（如 tsc --noEmit）',
  },
  {
    checkId: 'test',
    title: '单元测试',
    desc: '执行项目配置的单元测试与构建校验命令',
  },
];

export function DiffBlock({
  file,
  expanded = false,
  onExpand,
  onCopy,
}: {
  file: DiffFile;
  expanded?: boolean;
  onExpand?: () => void;
  onCopy: (msg: string) => void;
}) {
  const lines = useMemo(() => {
    const raw = (file.patch || '').replace(/\r\n/g, '\n').split('\n');
    let oldNo = 1;
    let newNo = 1;
    return raw.map((line, idx) => {
      if (line.startsWith('@@')) {
        const m = line.match(/@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
        if (m) {
          oldNo = Number.parseInt(m[1], 10);
          newNo = Number.parseInt(m[2], 10);
        }
        return { kind: 'hunk' as const, key: idx, text: line, num: '', sign: '' };
      }
      if (
        line.startsWith('+++') ||
        line.startsWith('---') ||
        line.startsWith('diff --git') ||
        line.startsWith('index ')
      ) {
        return { kind: 'meta' as const, key: idx, text: line, num: '', sign: '' };
      }
      if (line.startsWith('+')) {
        const num = String(newNo++);
        return { kind: 'plus' as const, key: idx, text: line.slice(1), num, sign: '+' };
      }
      if (line.startsWith('-')) {
        const num = String(oldNo++);
        return { kind: 'minus' as const, key: idx, text: line.slice(1), num, sign: '−' };
      }
      const num = String(newNo++);
      oldNo++;
      return {
        kind: 'ctx' as const,
        key: idx,
        text: line.startsWith(' ') ? line.slice(1) : line,
        num,
        sign: ' ',
      };
    });
  }, [file.patch]);

  const handleCopyPatch = async () => {
    const ok = await copyToClipboard(file.patch || '');
    onCopy(ok ? `已复制 ${basename(file.path)} Diff` : '复制失败');
  };

  return (
    <div className="differ">
      <div className="diffbar row">
        <FileTypeBadge filename={basename(file.path)} />
        <span className="cut" title={file.path}>
          {basename(file.path)}
        </span>
        <span className="push" />
        <button
          type="button"
          className="icon"
          title="复制 Diff 补丁"
          aria-label="复制 Diff 补丁"
          onClick={() => void handleCopyPatch()}
        >
          <Icon name="Copy" size={14} />
        </button>
        {!expanded && onExpand && (
          <button
            type="button"
            className="icon"
            title="放大查看 Diff"
            aria-label="放大查看 Diff"
            onClick={onExpand}
          >
            <Icon name="Maximize2" size={14} />
          </button>
        )}
      </div>
      <div className="diffbody">
        {lines.map((row) => {
          if (row.kind === 'meta') return null;
          if (row.kind === 'hunk') {
            return (
              <div key={row.key} className="hunk">
                {row.text}
              </div>
            );
          }
          return (
            <div
              key={row.key}
              className={`dline ${
                row.kind === 'plus' ? 'plus' : row.kind === 'minus' ? 'minus' : ''
              }`}
            >
              <span className="num">{row.num}</span>
              <span className="sign">{row.sign}</span>
              <span className="txt">{highlightCodeLine(row.text)}</span>
            </div>
          );
        })}
      </div>
    </div>
  );
}

const ARTIFACT_META: Record<Artifact['kind'], { label: string; icon: IconName }> = {
  plan: { label: '实施计划', icon: 'FileText' },
  file_create: { label: '新建文件', icon: 'FilePenLine' },
  file_edit: { label: '修改文件', icon: 'FileDiff' },
  diff: { label: '变更补丁', icon: 'Diff' },
  gate_report: { label: '门禁报告', icon: 'ClipboardCheck' },
  doc: { label: '文档产物', icon: 'FileText' },
  pr: { label: 'Draft PR', icon: 'GitPullRequest' },
};

const CREATABLE_ART_KINDS: Array<{ value: ArtifactKind; label: string }> = [
  { value: 'doc', label: '文档产物' },
  { value: 'plan', label: '实施计划' },
  { value: 'file_edit', label: '修改文件' },
  { value: 'file_create', label: '新建文件' },
];

function getArtifactCustomGroup(art: Artifact): string {
  const raw = art.meta && typeof art.meta === 'object' ? (art.meta as Record<string, unknown>).group : null;
  return typeof raw === 'string' ? raw.trim() : '';
}

function looksLikeFilePath(ref: string): boolean {
  const trimmed = ref.trim();
  if (!trimmed || /^https?:\/\//i.test(trimmed)) return false;
  if (trimmed.includes('/') || trimmed.includes('\\')) return true;
  return /\.[a-zA-Z0-9]{1,8}$/.test(trimmed);
}

function buildCompactDiagJson(report: GateReport): string {
  if (report.compactFailureJson) return report.compactFailureJson;
  return JSON.stringify(
    {
      passed: report.passed,
      checkedAt: report.checkedAt,
      checks: report.checks.map((c) => ({
        checkId: c.checkId,
        status: c.status,
        durationMs: c.durationMs,
        summary: c.summary,
        ...(c.file ? { file: c.file } : {}),
        ...(c.line !== undefined ? { line: c.line } : {}),
        ...(c.violations && c.violations.length > 0 ? { violations: c.violations } : {}),
        ...(c.tailError ? { tailError: c.tailError.slice(0, 600) } : {}),
      })),
    },
    null,
    2,
  );
}

function ProjectTabs() {
  const { inspectorTab, setInspectorTab } = useRelay();
  return <>
    <button type="button" className={inspectorTab === 'files' ? 'sel' : ''} onClick={() => setInspectorTab('files')}>文件</button>
    <button type="button" className={inspectorTab === 'history' ? 'sel' : ''} onClick={() => setInspectorTab('history')}>历史</button>
  </>;
}

/** The right column before any chat is open: the project's files stay reachable. */
export function ProjectInspector() {
  const { activeProject, inspectorTab, setInspectorHidden } = useRelay();
  if (!activeProject) return null;
  return <aside className="inspect">
    <div className="tabs">
      <ProjectTabs />
      <button type="button" className="icon push" aria-label="收起检视面板" title="收起检视面板" onClick={() => setInspectorHidden(true)}>
        <Icon name="PanelRightClose" size={16} />
      </button>
    </div>
    <div className="insbody">
      {inspectorTab === 'history' ? <HistoryPanel />
        : <FilesPanel scope="projects" id={activeProject.id} title={activeProject.name} workspace={activeProject.cwd} />}
    </div>
  </aside>;
}

export function Inspector({
  session,
  diff,
  artifacts,
  events,
  gateReport: propGateReport,
  worktree,
}: InspectorProps) {
  const {
    inspectorTab,
    setInspectorTab,
    setInspectorHidden,
    refreshDiff,
    refreshArtifacts,
    openFilePreview,
    setExpandedDiff,
    showToast,
    insertIntoComposer,
    openPromptDialog,
    revertSessionFile,
    createArtifact,
    updateArtifact,
    deleteArtifact,
  } = useRelay();

  const { menu, openMenu, openMenuAt, closeMenu } = useContextMenu();

  // Diff state
  const [selectedFilePath, setSelectedFilePath] = useState<string | null>(null);
  const [groupByFolder, setGroupByFolder] = useState(false);
  const [diffQuery, setDiffQuery] = useState('');
  const [collapsedFolders, setCollapsedFolders] = useState<Record<string, boolean>>({});

  // Artifact state
  const [artGrouped, setArtGrouped] = useState(true);
  const [artQuery, setArtQuery] = useState('');
  const [collapsedArtGroups, setCollapsedArtGroups] = useState<Record<string, boolean>>({});
  const [addingArt, setAddingArt] = useState(false);
  const [newArtKind, setNewArtKind] = useState<ArtifactKind>('doc');
  const [newArtRef, setNewArtRef] = useState('');
  const [newArtGroup, setNewArtGroup] = useState('');
  const [newArtSummary, setNewArtSummary] = useState('');
  const [creatingArt, setCreatingArt] = useState(false);

  // Reset session-scoped Inspector UI state whenever active session changes
  useEffect(() => {
    setSelectedFilePath(null);
    setDiffQuery('');
    setArtQuery('');
    setAddingArt(false);
    setNewArtKind('doc');
    setNewArtRef('');
    setNewArtGroup('');
    setNewArtSummary('');
  }, [session.id]);

  const files = diff?.files ?? [];

  const filteredFiles = useMemo(() => {
    const q = diffQuery.trim().toLowerCase();
    if (!q) return files;
    return files.filter((f) => f.path.toLowerCase().includes(q));
  }, [files, diffQuery]);

  const activeFile = useMemo(() => {
    if (selectedFilePath) {
      const exact = filteredFiles.find((f) => f.path === selectedFilePath);
      if (exact) return exact;
    }
    return filteredFiles[0] ?? files[0];
  }, [filteredFiles, files, selectedFilePath]);

  const filesByFolder = useMemo(() => {
    const map = new Map<string, DiffFile[]>();
    for (const f of filteredFiles) {
      const dir = dirname(f.path) || '根目录';
      const list = map.get(dir) ?? [];
      list.push(f);
      map.set(dir, list);
    }
    return Array.from(map.entries()).sort(([a], [b]) => a.localeCompare(b));
  }, [filteredFiles]);

  const existingArtGroups = useMemo(() => {
    const set = new Set<string>();
    for (const art of artifacts) {
      const g = getArtifactCustomGroup(art);
      if (g) set.add(g);
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b, 'zh-CN'));
  }, [artifacts]);

  const filteredArtifacts = useMemo(() => {
    const q = artQuery.trim().toLowerCase();
    if (!q) return artifacts;
    return artifacts.filter((art) => {
      const group = getArtifactCustomGroup(art).toLowerCase();
      const metaLabel = (ARTIFACT_META[art.kind]?.label ?? art.kind).toLowerCase();
      return (
        art.path_or_ref.toLowerCase().includes(q) ||
        (art.summary && art.summary.toLowerCase().includes(q)) ||
        group.includes(q) ||
        metaLabel.includes(q)
      );
    });
  }, [artifacts, artQuery]);

  const artifactsByGroup = useMemo(() => {
    const map = new Map<string, { label: string; isCustom: boolean; items: Artifact[] }>();
    for (const art of filteredArtifacts) {
      const customGroup = getArtifactCustomGroup(art);
      const key = customGroup ? `custom:${customGroup}` : `kind:${art.kind}`;
      const label = customGroup || ARTIFACT_META[art.kind]?.label || art.kind;
      const existing = map.get(key);
      if (existing) {
        existing.items.push(art);
      } else {
        map.set(key, { label, isCustom: Boolean(customGroup), items: [art] });
      }
    }
    return Array.from(map.entries()).sort(([, a], [, b]) => {
      if (a.isCustom !== b.isCustom) return a.isCustom ? -1 : 1;
      return a.label.localeCompare(b.label, 'zh-CN');
    });
  }, [filteredArtifacts]);

  const latestGateReport: GateReport | null = useMemo(() => {
    if (propGateReport) return propGateReport;
    for (let i = events.length - 1; i >= 0; i--) {
      if (events[i].kind === 'gate') {
        const p = events[i].payload as Partial<GateEventPayload>;
        if (p.report) return p.report;
      }
    }
    return null;
  }, [events, propGateReport]);

  const orderedChecks: GateCheckResult[] = useMemo(() => {
    if (!latestGateReport) return [];
    const byId = new Map<GateCheckId, GateCheckResult>(
      latestGateReport.checks.map((c) => [c.checkId, c]),
    );
    const list: GateCheckResult[] = [];
    for (const def of CANONICAL_GATES) {
      const found = byId.get(def.checkId);
      if (found) {
        list.push({
          ...found,
          label: found.label || def.title,
        });
        byId.delete(def.checkId);
      }
    }
    for (const extra of byId.values()) {
      list.push(extra);
    }
    return list;
  }, [latestGateReport]);

  const passedCount = orderedChecks.filter((c) => c.status === 'pass').length;
  const failedCount = orderedChecks.filter((c) => c.status === 'fail').length;
  const totalChecks = orderedChecks.length || 4;
  const skippedCount = orderedChecks.filter((c) => c.status === 'skipped').length;
  const totalDurationMs = orderedChecks.reduce((sum, c) => sum + (c.durationMs || 0), 0);
  const hasGateFail = Boolean(latestGateReport && (!latestGateReport.passed || failedCount > 0));

  const handleCopyDiagnosticJson = async () => {
    if (!latestGateReport) return;
    const text = buildCompactDiagJson(latestGateReport);
    const ok = await copyToClipboard(text);
    showToast(ok ? '已复制压缩诊断 JSON（≤ 2KB 结构化门禁报告）' : '复制失败');
  };

  // ---- Diff Context Menus ----

  const buildDiffFileMenu = (f: DiffFile): ContextMenuEntry[] => [
    {
      id: 'preview',
      label: '预览完整文件',
      icon: 'Eye',
      onSelect: () => openFilePreview(session.id, f.path),
    },
    {
      id: 'expand-diff',
      label: '放大查看 Diff',
      icon: 'Maximize2',
      onSelect: () => setExpandedDiff(f),
    },
    {
      id: 'cite-file',
      label: '在对话中引用',
      icon: 'ArrowUpRight',
      onSelect: () => {
        insertIntoComposer(`@${f.path} `, 'append');
        showToast(`已引用 @${f.path}`);
      },
    },
    {
      id: 'copy-path',
      label: '复制相对路径',
      icon: 'Copy',
      onSelect: async () => {
        const ok = await copyToClipboard(f.path);
        showToast(ok ? `已复制路径：${f.path}` : '复制失败');
      },
    },
    {
      id: 'copy-patch',
      label: '复制 Diff 补丁',
      icon: 'FileDiff',
      onSelect: async () => {
        const ok = await copyToClipboard(f.patch || '');
        showToast(ok ? `已复制 ${basename(f.path)} Diff` : '复制失败');
      },
    },
    { type: 'separator', id: 'sep-diff-1' },
    {
      id: 'revert-file',
      label: '回滚此文件修改',
      icon: 'Undo2',
      danger: true,
      onSelect: () => {
        openPromptDialog({
          mode: 'confirm',
          danger: true,
          title: '回滚文件修改',
          description: `确定要还原 ${f.path} 的未提交修改吗？（将执行 git checkout，未保存改动会丢失）`,
          confirmLabel: '确认回滚',
          onConfirm: async () => {
            await revertSessionFile(session.id, f.path);
          },
        });
      },
    },
  ];

  const openDiffBlankMenu = (e: MouseEvent) => {
    openMenu(e, [
      {
        id: 'refresh-diff',
        label: '刷新 Git Diff',
        icon: 'RotateCcw',
        onSelect: () => refreshDiff(session.id),
      },
      {
        id: 'toggle-folder-group',
        label: '按目录分组',
        icon: 'FolderTree',
        checked: groupByFolder,
        onSelect: () => setGroupByFolder((v) => !v),
      },
      { type: 'separator', id: 'sep-diff-blank' },
      {
        id: 'new-artifact-from-diff',
        label: '新建记录产物',
        icon: 'FilePlus',
        onSelect: () => {
          setInspectorTab('art');
          setAddingArt(true);
        },
      },
    ]);
  };

  // ---- Artifact CRUD & Context Menus ----

  const openArtifactAction = (art: Artifact) => {
    const isFileKind =
      art.kind === 'file_create' ||
      art.kind === 'file_edit' ||
      art.kind === 'doc' ||
      art.kind === 'plan';
    if (isFileKind && looksLikeFilePath(art.path_or_ref)) {
      void openFilePreview(session.id, art.path_or_ref);
    } else if (art.kind === 'gate_report') {
      setInspectorTab('tests');
    } else if (art.kind === 'diff') {
      setInspectorTab('diff');
    } else {
      openPromptDialog({
        mode: 'confirm',
        title: art.path_or_ref,
        description: art.summary || '暂无摘要',
        confirmLabel: '关闭',
        onConfirm: () => {},
      });
    }
  };

  const buildArtifactMenu = (art: Artifact): ContextMenuEntry[] => {
    const currentGroup = getArtifactCustomGroup(art);
    return [
      {
        id: 'open-art',
        label: '预览 / 打开',
        icon: 'Eye',
        onSelect: () => openArtifactAction(art),
      },
      {
        id: 'edit-art-summary',
        label: '编辑摘要说明',
        icon: 'Pencil',
        onSelect: () => {
          openPromptDialog({
            title: '编辑产物摘要',
            description: art.path_or_ref,
            defaultValue: art.summary ?? '',
            placeholder: '输入产物用途或说明…',
            confirmLabel: '保存',
            onConfirm: async (val) => {
              await updateArtifact(art.id, { summary: val.trim() || null });
            },
          });
        },
      },
      {
        id: 'edit-art-ref',
        label: '修改标题 / 路径',
        icon: 'FilePenLine',
        onSelect: () => {
          openPromptDialog({
            title: '修改产物标题 / 路径',
            defaultValue: art.path_or_ref,
            placeholder: '例如：docs/architecture.md 或 发布清单',
            confirmLabel: '保存',
            onConfirm: async (val) => {
              const ref = val.trim();
              if (!ref || ref === art.path_or_ref) return;
              await updateArtifact(art.id, { path_or_ref: ref });
            },
          });
        },
      },
      {
        id: 'group-art',
        label: '移动到分组 / 设置分组',
        icon: 'FolderPlus',
        hint: currentGroup || undefined,
        onSelect: () => {
          openPromptDialog({
            title: '设置产物分组',
            description: '选择已有分组或输入新分组名；留空则按默认类型归类。',
            defaultValue: currentGroup,
            placeholder: '例如：架构设计 / 接口变更 / 交付文档',
            suggestions: existingArtGroups,
            confirmLabel: '应用分组',
            onConfirm: async (val) => {
              const nextGroup = val.trim() || null;
              await updateArtifact(art.id, {
                meta: { ...(art.meta ?? {}), group: nextGroup },
              });
            },
          });
        },
      },
      {
        id: 'cite-art',
        label: '在对话中引用',
        icon: 'ArrowUpRight',
        onSelect: () => {
          insertIntoComposer(`@${art.path_or_ref} `, 'append');
          showToast(`已引用 @${art.path_or_ref}`);
        },
      },
      {
        id: 'copy-art-ref',
        label: '复制路径 / 引用',
        icon: 'Copy',
        onSelect: async () => {
          const ok = await copyToClipboard(art.path_or_ref);
          showToast(ok ? `已复制：${art.path_or_ref}` : '复制失败');
        },
      },
      { type: 'separator', id: 'sep-art' },
      {
        id: 'delete-art',
        label: '删除产物',
        icon: 'Trash2',
        danger: true,
        onSelect: () => {
          openPromptDialog({
            mode: 'confirm',
            danger: true,
            title: '删除产物',
            description: `确定要删除产物记录「${art.path_or_ref}」吗？（不会删除磁盘文件）`,
            confirmLabel: '确认删除',
            onConfirm: async () => {
              await deleteArtifact(session.id, art.id);
            },
          });
        },
      },
    ];
  };

  const openArtifactsBlankMenu = (e: MouseEvent) => {
    openMenu(e, [
      {
        id: 'new-art',
        label: '新建产物',
        icon: 'FilePlus',
        onSelect: () => setAddingArt(true),
      },
      {
        id: 'toggle-art-group',
        label: '分组显示',
        icon: 'FolderTree',
        checked: artGrouped,
        onSelect: () => setArtGrouped((v) => !v),
      },
      {
        id: 'refresh-art',
        label: '刷新产物列表',
        icon: 'RotateCcw',
        onSelect: () => refreshArtifacts(session.id),
      },
    ]);
  };

  const handleCreateArtifactSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const ref = newArtRef.trim();
    if (!ref) {
      showToast('请填写产物标题或文件路径');
      return;
    }
    setCreatingArt(true);
    try {
      await createArtifact(session.id, {
        kind: newArtKind,
        path_or_ref: ref,
        summary: newArtSummary.trim() || null,
        meta: newArtGroup.trim() ? { group: newArtGroup.trim() } : {},
      });
      setNewArtRef('');
      setNewArtGroup('');
      setNewArtSummary('');
      setAddingArt(false);
    } finally {
      setCreatingArt(false);
    }
  };

  // ---- Gate Check Context Menu ----

  const buildGateCheckMenu = (check: GateCheckResult): ContextMenuEntry[] => {
    const entries: ContextMenuEntry[] = [];
    if (check.file) {
      entries.push({
        id: 'open-err-file',
        label: `打开报错文件 (${basename(check.file)})`,
        icon: 'Eye',
        onSelect: () => openFilePreview(session.id, check.file!),
      });
    }
    if (check.tailError) {
      entries.push({
        id: 'copy-tail',
        label: '复制错误输出',
        icon: 'Copy',
        onSelect: async () => {
          const ok = await copyToClipboard(check.tailError ?? '');
          showToast(ok ? `已复制 ${check.label} 错误输出` : '复制失败');
        },
      });
    }
    entries.push(
      {
        id: 'copy-diag-json',
        label: '复制完整诊断 JSON',
        icon: 'Code',
        onSelect: async () => {
          const text = latestGateReport
            ? buildCompactDiagJson(latestGateReport)
            : JSON.stringify(check, null, 2);
          const ok = await copyToClipboard(text);
          showToast(ok ? '已复制门禁诊断 JSON' : '复制失败');
        },
      },
      { type: 'separator', id: 'sep-gate' },
      {
        id: 'send-to-ai',
        label: '发送到对话让 AI 修复',
        icon: 'WandSparkles',
        onSelect: () => {
          const prompt = `请修复门禁检查 [${check.label}] 的失败问题：\n${check.summary}${
            check.tailError ? `\n\`\`\`\n${check.tailError.slice(0, 800)}\n\`\`\`` : ''
          }`;
          insertIntoComposer(prompt, 'replace');
          showToast('已将修复指令填入输入框');
        },
      },
    );
    return entries;
  };

  const renderDiffFileRow = (f: DiffFile) => {
    const isSel = activeFile?.path === f.path;
    return (
      <div
        key={f.path}
        className={`file-row ${isSel ? 'sel' : ''}`}
        onContextMenu={(e) => {
          e.stopPropagation();
          openMenu(e, buildDiffFileMenu(f));
        }}
      >
        <button
          type="button"
          className={`file ${isSel ? 'sel' : ''}`}
          title={`${f.path}（右键可引用/预览/回滚）`}
          onClick={() => setSelectedFilePath(f.path)}
        >
          <FileTypeBadge filename={basename(f.path)} />
          <span className="cut">{basename(f.path)}</span>
          {!groupByFolder && dirname(f.path) && (
            <span className="path cut">{dirname(f.path)}/</span>
          )}
          <span className="push stat">
            <span className="green">+{f.additions}</span>
            <span className="red">−{f.deletions}</span>
          </span>
        </button>
        <button
          type="button"
          className="icon file-more-btn"
          aria-label="文件操作"
          title="文件操作"
          onClick={(e) => {
            e.stopPropagation();
            const rect = e.currentTarget.getBoundingClientRect();
            openMenuAt(rect.right - 4, rect.bottom + 4, buildDiffFileMenu(f));
          }}
        >
          <Icon name="MoreHorizontal" size={14} />
        </button>
      </div>
    );
  };

  const renderArtifactCard = (art: Artifact) => {
    const meta = ARTIFACT_META[art.kind] ?? {
      label: art.kind,
      icon: 'Files' as IconName,
    };
    const isReadableFile =
      (art.kind === 'file_create' ||
        art.kind === 'file_edit' ||
        art.kind === 'doc' ||
        art.kind === 'plan') &&
      looksLikeFilePath(art.path_or_ref);
    const customGroup = getArtifactCustomGroup(art);

    return (
      <div
        key={art.id}
        className="art-row"
        onContextMenu={(e) => {
          e.stopPropagation();
          openMenu(e, buildArtifactMenu(art));
        }}
      >
        <button
          type="button"
          className="art box"
          onClick={() => openArtifactAction(art)}
          title={`${art.path_or_ref}（右键编辑/分组/删除）`}
        >
          <Icon name={meta.icon} size={18} className="blue" />
          <span className="cut grow">
            <span className="row" style={{ gap: 6 }}>
              <b className="cut">
                {isReadableFile ? basename(art.path_or_ref) : art.path_or_ref || meta.label}
              </b>
              {!artGrouped && customGroup && (
                <span className="art-group-pill">{customGroup}</span>
              )}
            </span>
            <small className="cut">{art.summary || art.path_or_ref}</small>
          </span>
        </button>
        <button
          type="button"
          className="icon file-more-btn art-more-btn"
          aria-label="产物操作"
          title="产物操作"
          onClick={(e) => {
            e.stopPropagation();
            const rect = e.currentTarget.getBoundingClientRect();
            openMenuAt(rect.right - 4, rect.bottom + 4, buildArtifactMenu(art));
          }}
        >
          <Icon name="MoreHorizontal" size={14} />
        </button>
      </div>
    );
  };

  return (
    <aside className="inspect">
      <div className="tabs">
        <ProjectTabs />
        <button
          type="button"
          className={inspectorTab === 'diff' ? 'sel' : ''}
          onClick={() => setInspectorTab('diff')}
        >
          变更
          <span className="num">{files.length}</span>
        </button>

        <button
          type="button"
          className={inspectorTab === 'tests' ? 'sel' : ''}
          onClick={() => setInspectorTab('tests')}
        >
          验证
          {hasGateFail ? (
            <span className="dot red" />
          ) : latestGateReport?.passed ? (
            <span className="dot green" />
          ) : null}
        </button>

        <button
          type="button"
          className={inspectorTab === 'art' ? 'sel' : ''}
          onClick={() => setInspectorTab('art')}
        >
          产物
          {artifacts.length > 0 && <span className="num">{artifacts.length}</span>}
        </button>

        <button
          type="button"
          className="icon push"
          aria-label="收起检视面板"
          title="收起检视面板"
          onClick={() => setInspectorHidden(true)}
        >
          <Icon name="PanelRightClose" size={16} />
        </button>
      </div>

      <div
        className="insbody"
        onContextMenu={(e) => {
          if (inspectorTab === 'diff') openDiffBlankMenu(e);
          else if (inspectorTab === 'art') openArtifactsBlankMenu(e);
        }}
      >
        {inspectorTab === 'files' && <FilesPanel scope="sessions" id={session.id}
          title={basename((worktree ?? session.cwd).replace(/\/+$/, '')) + (worktree ? '（工作树）' : '')}
          workspace={worktree ?? session.cwd} changed={files.map(f => f.path)} />}
        {inspectorTab === 'history' && <HistoryPanel />}
        {inspectorTab === 'diff' && (
          <>
            {files.length > 0 ? (
              <>
                <div className="row summary ins-toolbar">
                  <b>文件变更</b>
                  <span className="stat">
                    <span className="green">+{diff?.totalAdditions ?? 0}</span>
                    <span className="red">−{diff?.totalDeletions ?? 0}</span>
                  </span>
                  <span className="push" />
                  <button
                    type="button"
                    className={`btn tiny ${groupByFolder ? 'tint' : ''}`}
                    title="按目录分组显示变更文件"
                    onClick={() => setGroupByFolder((v) => !v)}
                  >
                    <Icon name="FolderTree" size={12} />
                    按目录
                  </button>
                  <button
                    type="button"
                    className="icon"
                    title="刷新 Git Diff"
                    onClick={() => void refreshDiff(session.id)}
                  >
                    <Icon name="RotateCcw" size={14} />
                  </button>
                </div>

                {files.length > 3 && (
                  <div className="ins-search">
                    <Icon name="Search" size={13} className="dim" />
                    <input
                      type="text"
                      value={diffQuery}
                      onChange={(e) => setDiffQuery(e.target.value)}
                      placeholder="按路径筛选变更文件…"
                    />
                    {diffQuery && (
                      <button
                        type="button"
                        className="icon"
                        style={{ width: 20, height: 20 }}
                        aria-label="清除筛选"
                        onClick={() => setDiffQuery('')}
                      >
                        <Icon name="X" size={12} />
                      </button>
                    )}
                  </div>
                )}

                <div className="filelist">
                  {filteredFiles.length === 0 ? (
                    <div className="small" style={{ padding: '8px 6px' }}>
                      未匹配到文件
                    </div>
                  ) : groupByFolder ? (
                    filesByFolder.map(([dir, dirFiles]) => {
                      const collapsed = Boolean(collapsedFolders[dir]);
                      return (
                        <div key={dir} className="ins-group">
                          <button
                            type="button"
                            className="ins-group-head"
                            onClick={() =>
                              setCollapsedFolders((prev) => ({ ...prev, [dir]: !prev[dir] }))
                            }
                          >
                            <Icon
                              name={collapsed ? 'ChevronRight' : 'ChevronDown'}
                              size={12}
                              className="dim"
                            />
                            <Icon
                              name={collapsed ? 'Folder' : 'FolderOpen'}
                              size={13}
                              className="muted"
                            />
                            <span className="mono cut grow">{dir}</span>
                            <span className="side-group-count">{dirFiles.length}</span>
                          </button>
                          {!collapsed && (
                            <div className="ins-group-items">
                              {dirFiles.map(renderDiffFileRow)}
                            </div>
                          )}
                        </div>
                      );
                    })
                  ) : (
                    filteredFiles.map(renderDiffFileRow)
                  )}
                </div>

                {activeFile && (
                  <DiffBlock
                    file={activeFile}
                    onExpand={() => setExpandedDiff(activeFile)}
                    onCopy={showToast}
                  />
                )}
              </>
            ) : (
              <div className="box">
                <div className="row spread">
                  <h3>暂时没有变更</h3>
                  <button
                    type="button"
                    className="btn tiny"
                    onClick={() => void refreshDiff(session.id)}
                  >
                    <Icon name="RotateCcw" size={13} />
                    刷新
                  </button>
                </div>
                <p>智能体修改工作区文件后，这里会实时展示修改文件清单与逐行彩色 Diff。右键可刷新或新建记录产物。</p>
              </div>
            )}
          </>
        )}

        {inspectorTab === 'tests' && (
          <>
            {latestGateReport ? (
              <>
                <div className="box">
                  <div className="row spread">
                    <h3>
                      <Icon
                        name={latestGateReport.passed ? 'CircleCheck' : 'CircleX'}
                        size={17}
                        className={latestGateReport.passed ? 'green' : 'red'}
                      />
                      {latestGateReport.passed ? (skippedCount ? '已配置的检查通过' : '全部通过') : '验证未通过'}
                    </h3>
                    <span className={`tag ${latestGateReport.passed ? 'green' : 'red'}`}>
                      {passedCount} / {totalChecks}
                    </span>
                  </div>

                  <div className="bar">
                    <i
                      style={{
                        width: `${Math.round((passedCount / Math.max(1, totalChecks)) * 100)}%`,
                        background: latestGateReport.passed ? 'var(--green)' : 'var(--red)',
                      }}
                    />
                  </div>

                  <div className="row spread wrap" style={{ gap: 8 }}>
                    <small>
                      0-Token 门禁 · 总耗时 {totalDurationMs}ms
                      {latestGateReport.checkedAt
                        ? ` · ${formatClockTime(latestGateReport.checkedAt)}`
                        : ''}
                    </small>
                    <button
                      type="button"
                      className="btn tiny"
                      title="复制结构化压缩诊断 JSON，便于排查或喂给同会话修复"
                      onClick={() => void handleCopyDiagnosticJson()}
                    >
                      <Icon name="Copy" size={12} />
                      复制诊断 JSON
                    </button>
                  </div>
                </div>

                <div className="stack" style={{ gap: 10 }}>
                  {orderedChecks.map((check) => (
                    <GateCheckCard
                      key={check.checkId}
                      check={check}
                      onOpenFile={(filePath) => void openFilePreview(session.id, filePath)}
                      onCopyError={async (txt) => {
                        const ok = await copyToClipboard(txt);
                        showToast(ok ? `已复制 ${check.label} 错误输出` : '复制失败');
                      }}
                      onContextMenu={(e) => {
                        e.stopPropagation();
                        openMenu(e, buildGateCheckMenu(check));
                      }}
                    />
                  ))}
                </div>
              </>
            ) : (
              <div className="box">
                <div className="row spread">
                  <h3>0-Token 确定性验证门禁</h3>
                  <span className="tag blue">4 项必测</span>
                </div>
                <p>
                  当前会话暂无门禁报告。执行候选提交验证时，工作台将以 0 Token 纯代码运行以下 4 项确定性门禁并输出结构化诊断。
                </p>
                {CANONICAL_GATES.map((def) => (
                  <div key={def.checkId} className="gate">
                    <div className="row">
                      <Icon name="CircleDashed" size={15} className="dim" />
                      <b>{def.title}</b>
                      <code className="gate-id">{def.checkId}</code>
                      <span className="push small">待执行</span>
                    </div>
                    <small style={{ display: 'block', marginTop: 4, paddingLeft: 24 }}>
                      {def.desc}
                    </small>
                  </div>
                ))}
              </div>
            )}
          </>
        )}

        {inspectorTab === 'art' && (
          <>
            <div className="row ins-toolbar">
              <button
                type="button"
                className={`btn tiny ${addingArt ? 'tint' : 'primary'}`}
                onClick={() => setAddingArt((v) => !v)}
              >
                <Icon name={addingArt ? 'X' : 'FilePlus'} size={12} />
                {addingArt ? '取消' : '新建产物'}
              </button>
              <button
                type="button"
                className={`btn tiny ${artGrouped ? 'tint' : ''}`}
                title="按自定义分组或产物类型折叠展示"
                onClick={() => setArtGrouped((v) => !v)}
              >
                <Icon name="FolderTree" size={12} />
                分组视图
              </button>
              <button
                type="button"
                className="icon push"
                title="刷新产物列表"
                onClick={() => void refreshArtifacts(session.id)}
              >
                <Icon name="RotateCcw" size={14} />
              </button>
            </div>

            {addingArt && (
              <form
                className="box ins-add-form"
                onSubmit={(e) => void handleCreateArtifactSubmit(e)}
              >
                <div className="row spread" style={{ marginBottom: 8 }}>
                  <b style={{ fontSize: 13 }}>新建产物记录</b>
                  <select
                    value={newArtKind}
                    onChange={(e) => setNewArtKind(e.target.value as ArtifactKind)}
                    style={{ width: 'auto', padding: '4px 8px', fontSize: 12 }}
                  >
                    {CREATABLE_ART_KINDS.map((k) => (
                      <option key={k.value} value={k.value}>
                        {k.label}
                      </option>
                    ))}
                  </select>
                </div>

                <input
                  type="text"
                  value={newArtRef}
                  onChange={(e) => setNewArtRef(e.target.value)}
                  placeholder="标题或相对路径（如 docs/plan.md）"
                  autoFocus
                />

                <input
                  type="text"
                  value={newArtGroup}
                  onChange={(e) => setNewArtGroup(e.target.value)}
                  placeholder="自定义分组（可选，如 架构设计 / 交付文档）"
                />

                {existingArtGroups.length > 0 && (
                  <div className="prompt-suggestions" style={{ marginTop: 2 }}>
                    {existingArtGroups.map((g) => (
                      <button
                        key={g}
                        type="button"
                        className={`prompt-chip ${newArtGroup === g ? 'active' : ''}`}
                        onClick={() => setNewArtGroup(g)}
                      >
                        {g}
                      </button>
                    ))}
                  </div>
                )}

                <input
                  type="text"
                  value={newArtSummary}
                  onChange={(e) => setNewArtSummary(e.target.value)}
                  placeholder="简要说明 / 摘要（可选）"
                />

                <div className="row" style={{ justifyContent: 'flex-end', gap: 6, marginTop: 4 }}>
                  <button
                    type="button"
                    className="btn tiny"
                    onClick={() => setAddingArt(false)}
                  >
                    取消
                  </button>
                  <button
                    type="submit"
                    className="btn primary tiny"
                    disabled={creatingArt || !newArtRef.trim()}
                  >
                    {creatingArt ? '保存中…' : '添加产物'}
                  </button>
                </div>
              </form>
            )}

            {artifacts.length > 2 && (
              <div className="ins-search">
                <Icon name="Search" size={13} className="dim" />
                <input
                  type="text"
                  value={artQuery}
                  onChange={(e) => setArtQuery(e.target.value)}
                  placeholder="搜索产物标题、路径或分组…"
                />
                {artQuery && (
                  <button
                    type="button"
                    className="icon"
                    style={{ width: 20, height: 20 }}
                    aria-label="清除搜索"
                    onClick={() => setArtQuery('')}
                  >
                    <Icon name="X" size={12} />
                  </button>
                )}
              </div>
            )}

            {filteredArtifacts.length > 0 ? (
              artGrouped ? (
                <div className="stack" style={{ gap: 10 }}>
                  {artifactsByGroup.map(([groupKey, group]) => {
                    const collapsed = Boolean(collapsedArtGroups[groupKey]);
                    return (
                      <div key={groupKey} className="ins-group">
                        <button
                          type="button"
                          className="ins-group-head"
                          onClick={() =>
                            setCollapsedArtGroups((prev) => ({
                              ...prev,
                              [groupKey]: !prev[groupKey],
                            }))
                          }
                        >
                          <Icon
                            name={collapsed ? 'ChevronRight' : 'ChevronDown'}
                            size={12}
                            className="dim"
                          />
                          <Icon
                            name={group.isCustom ? (collapsed ? 'Folder' : 'FolderOpen') : 'Files'}
                            size={13}
                            className={group.isCustom ? 'blue' : 'muted'}
                          />
                          <span className="cut grow">{group.label}</span>
                          <span className="side-group-count">{group.items.length}</span>
                        </button>
                        {!collapsed && (
                          <div className="stack ins-group-items" style={{ gap: 8 }}>
                            {group.items.map(renderArtifactCard)}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              ) : (
                <div className="stack" style={{ gap: 8 }}>
                  {filteredArtifacts.map(renderArtifactCard)}
                </div>
              )
            ) : (
              <div className="box">
                <h3>{artQuery ? '未匹配到产物' : '暂无产物'}</h3>
                <p>
                  {artQuery
                    ? '请调整搜索关键词，或清空搜索框查看全部产物。'
                    : '文件创建/编辑（0 Token 自动提取）、计划与文档将实时归档于此。你也可以点击「新建产物」手动添加并分组管理。'}
                </p>
              </div>
            )}
          </>
        )}
      </div>

      <div className="row insfoot">
        <Icon
          name={
            latestGateReport?.passed
              ? 'CircleCheck'
              : hasGateFail
                ? 'CircleAlert'
                : 'ShieldCheck'
          }
          size={16}
          className={latestGateReport?.passed ? 'green' : hasGateFail ? 'red' : 'dim'}
        />
        <span className={`cut ${latestGateReport?.passed ? 'green' : hasGateFail ? 'red' : ''}`}>
          {latestGateReport?.passed
            ? `${passedCount} 项通过${skippedCount ? ` · ${skippedCount} 项未配置，已跳过` : ''}`
            : hasGateFail
              ? `门禁存在 ${failedCount} 项失败`
              : session.runner_mode === 'native'
                ? '订阅安全 · 只读 JSONL 观察'
                : 'API Key · 隔离工作区'}
        </span>
        <button
          type="button"
          className="btn tiny"
          onClick={() => void refreshDiff(session.id)}
        >
          <Icon name="RotateCcw" size={12} />
          同步
        </button>
      </div>

      <ContextMenu menu={menu} onClose={closeMenu} />
    </aside>
  );
}

function GateCheckCard({
  check,
  onOpenFile,
  onCopyError,
  onContextMenu,
}: {
  check: GateCheckResult;
  onOpenFile: (path: string) => void;
  onCopyError: (text: string) => void;
  onContextMenu?: (e: MouseEvent<HTMLDivElement>) => void;
}) {
  const statusIcon: IconName =
    check.status === 'pass'
      ? 'CircleCheck'
      : check.status === 'fail'
        ? 'CircleX'
        : 'CircleDashed';
  const statusTone =
    check.status === 'pass' ? 'green' : check.status === 'fail' ? 'red' : 'dim';
  const badgeText =
    check.status === 'pass' ? '通过' : check.status === 'fail' ? '失败' : '跳过';
  const badgeCls =
    check.status === 'pass' ? 'green' : check.status === 'fail' ? 'red' : '';

  const locationText = check.file
    ? `${check.file}${check.line !== undefined ? `:${check.line}` : ''}`
    : null;

  return (
    <div
      className={`box gate-card ${check.status === 'fail' ? 'is-fail' : ''}`}
      onContextMenu={onContextMenu}
      title="右键可复制诊断或发送给 AI 修复"
    >
      <div className="row gate-head">
        <Icon name={statusIcon} size={16} className={statusTone} />
        <b className="cut">{check.label}</b>
        <code className="gate-id">{check.checkId}</code>
        <span className="push" />
        <span className="small mono">{check.durationMs}ms</span>
        <span className={`tag ${badgeCls}`}>{badgeText}</span>
      </div>

      {check.summary && <p className="gate-summary">{check.summary}</p>}

      {locationText && check.file && (
        <div className="row" style={{ marginTop: 6 }}>
          <button
            type="button"
            className="gate-loc mono"
            title={`点击预览 ${check.file}`}
            onClick={() => onOpenFile(check.file!)}
          >
            <Icon name="FileText" size={12} />
            <span className="cut">{locationText}</span>
          </button>
        </div>
      )}

      {check.violations && check.violations.length > 0 && (
        <ul className="gate-violations">
          {check.violations.map((v, idx) => (
            <li key={idx}>
              <Icon name="CircleAlert" size={12} className="red" />
              <span>{v}</span>
            </li>
          ))}
        </ul>
      )}

      {check.tailError && (
        <details className="gate-tail" open={check.status === 'fail'}>
          <summary>
            <Icon name="Terminal" size={13} className="dim" />
            <span>错误输出详情 (tailError)</span>
            <span className="push" />
            <button
              type="button"
              className="icon"
              title="复制错误输出"
              aria-label="复制错误输出"
              onClick={(e) => {
                e.preventDefault();
                e.stopPropagation();
                onCopyError(check.tailError ?? '');
              }}
            >
              <Icon name="Copy" size={12} />
            </button>
            <Icon name="ChevronRight" size={13} className="chev dim" />
          </summary>
          <pre>{check.tailError}</pre>
        </details>
      )}
    </div>
  );
}
