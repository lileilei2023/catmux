import { useMemo, type MouseEvent } from 'react';
import type { GateCheckId, GateCheckResult, GateReport } from '@relay/shared';
import { useRelay } from '../store/RelayContext';
import { basename, copyToClipboard, formatDuration, formatWhen } from '../utils/format';
import { ContextMenu, useContextMenu, type ContextMenuEntry } from './ContextMenu';
import { Icon } from './Icon';
import type { IconName } from './icons';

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

/** The usual checks first, in their usual order. */
function inOrder(report: GateReport): GateCheckResult[] {
  const known = CANONICAL_GATES.flatMap((def) => {
    const found = report.checks.find((c) => c.checkId === def.checkId);
    return found ? [{ ...found, label: found.label || def.title }] : [];
  });
  return [...known, ...report.checks.filter((c) => !known.some((k) => k.checkId === c.checkId && k.label === c.label))];
}

/** One run of the checks: every check with its result, and what a failed one printed. */
export function GateReportView({ report, sessionId }: { report: GateReport; sessionId: string }) {
  const { openFilePreview, insertIntoComposer, showToast } = useRelay();
  const { menu, openMenu, closeMenu } = useContextMenu();
  const checks = useMemo(() => inOrder(report), [report]);
  const passedCount = checks.filter((c) => c.status === 'pass').length;
  const skippedCount = checks.filter((c) => c.status === 'skipped').length;
  const totalChecks = checks.length || 4;
  const totalDurationMs = checks.reduce((sum, c) => sum + (c.durationMs || 0), 0);

  const copyResult = async () => {
    const ok = await copyToClipboard(buildCompactDiagJson(report));
    showToast(ok ? '已复制检查结果' : '复制失败');
  };

  const checkMenu = (check: GateCheckResult): ContextMenuEntry[] => {
    const entries: ContextMenuEntry[] = [];
    if (check.file) {
      entries.push({
        id: 'open-err-file',
        label: `打开报错文件 (${basename(check.file)})`,
        icon: 'Eye',
        onSelect: () => openFilePreview(sessionId, check.file!),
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
        label: '复制检查结果',
        icon: 'Code',
        onSelect: async () => {
          const text = buildCompactDiagJson(report);
          const ok = await copyToClipboard(text);
          showToast(ok ? '已复制检查结果' : '复制失败');
        },
      },
      { type: 'separator', id: 'sep-gate' },
      {
        id: 'send-to-ai',
        label: '发送到对话让 AI 修复',
        icon: 'WandSparkles',
        onSelect: () => {
          const prompt = `请修复没通过的检查「${check.label}」：\n${check.summary}${
            check.tailError ? `\n\`\`\`\n${check.tailError.slice(0, 800)}\n\`\`\`` : ''
          }`;
          insertIntoComposer(prompt, 'replace');
          showToast('已将修复指令填入输入框');
        },
      },
    );
    return entries;
  };

  return (
    <>
      <div className="box">
        <div className="row spread">
          <h3>
            <Icon
              name={report.passed ? 'CircleCheck' : 'CircleX'}
              size={17}
              className={report.passed ? 'green' : 'red'}
            />
            {report.passed ? (skippedCount ? '已配置的检查通过' : '全部通过') : '验证未通过'}
          </h3>
          <span className={`tag ${report.passed ? 'green' : 'red'}`}>
            {passedCount} / {totalChecks}
          </span>
        </div>

        <div className="bar">
          <i
            style={{
              width: `${Math.round((passedCount / Math.max(1, totalChecks)) * 100)}%`,
              background: report.passed ? 'var(--green)' : 'var(--red)',
            }}
          />
        </div>

        <div className="row spread wrap" style={{ gap: 8 }}>
          <small>
            共用时 {formatDuration(totalDurationMs)}
            {report.checkedAt
              ? ` · ${formatWhen(report.checkedAt)}`
              : ''}
          </small>
          <button
            type="button"
            className="btn tiny"
            title="复制检查结果，方便发给别人看"
            onClick={() => void copyResult()}
          >
            <Icon name="Copy" size={12} />
            复制结果
          </button>
        </div>
      </div>

      <div className="stack" style={{ gap: 10 }}>
        {checks.map((check) => (
          <GateCheckCard
            key={check.checkId + check.label}
            check={check}
            onOpenFile={(filePath) => void openFilePreview(sessionId, filePath)}
            onCopyError={async (txt) => {
              const ok = await copyToClipboard(txt);
              showToast(ok ? `已复制 ${check.label} 错误输出` : '复制失败');
            }}
            onContextMenu={(e) => {
              e.stopPropagation();
              openMenu(e, checkMenu(check));
            }}
          />
        ))}
      </div>
      <ContextMenu menu={menu} onClose={closeMenu} />
    </>
  );
}

export function NoGateReport() {
  return (
    <div className="box">
      <h3>还没有检查</h3>
      <p>做完后会自动跑下面几项，不花 token。</p>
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
  );
}

export function GateCheckCard({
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
            <span>错误输出</span>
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
