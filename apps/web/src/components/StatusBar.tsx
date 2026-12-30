import { useEffect, useState, type CSSProperties } from 'react';
import { computeCacheWarmth, type Session } from '@relay/shared';
import { Icon } from './Icon';
import { AGENT_META, buildResumeCommand } from './ModelEffortPicker';
import { useRelay } from '../store/RelayContext';
import { copyToClipboard, formatCountdown, formatTokens } from '../utils/format';

interface StatusBarProps {
  session: Session;
  branch?: string;
}

export function StatusBar({ session, branch }: StatusBarProps) {
  const { remoteHosts, setActivePage, setProjectModalOpen, showToast } = useRelay();
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const [copied, setCopied] = useState(false);

  const agentCli = session.agent_cli ?? 'claude';
  const isClaude = agentCli === 'claude';

  // Live 1-second tick for Prompt Cache warmth countdown (Claude sessions only)
  useEffect(() => {
    if (!isClaude) return;
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => window.clearInterval(timer);
  }, [isClaude]);

  const warmth = computeCacheWarmth(
    session.last_active_at,
    session.cache_ttl_sec,
    session.last_cache_hit_rate,
    nowMs,
  );

  const hitPct = Math.round(
    (warmth.hitRate > 1 ? warmth.hitRate : warmth.hitRate * 100),
  );
  const clampedContext = Math.max(0, Math.min(100, Math.round(session.context_pct || 0)));
  const totalTokens =
    session.total_input_tokens +
    session.total_output_tokens +
    session.total_cache_read +
    session.total_cache_create;

  const warmthClass =
    warmth.tier === '1h' ? 'warm-1h' : warmth.tier === '5m' ? 'warm-5m' : 'cold';
  const warmthLabel =
    warmth.tier === '1h'
      ? `1h 温热 ${formatCountdown(warmth.remainingSec)}`
      : warmth.tier === '5m'
        ? `5m 温热 ${formatCountdown(warmth.remainingSec)}`
        : '已冷却';

  const remoteHost = session.remote_host_id
    ? remoteHosts.find((h) => h.id === session.remote_host_id) ?? null
    : null;
  const resumeInfo = buildResumeCommand(session.agent_cli, session.claude_session_id);
  const resumeCmd = resumeInfo
    ? remoteHost
      ? `ssh -t${remoteHost.port && remoteHost.port !== 22 ? ` -p ${remoteHost.port}` : ''} ${remoteHost.username}@${remoteHost.host} 'cd ${session.cwd} && ${resumeInfo.cmd}'`
      : resumeInfo.cmd
    : null;

  const handleCopyResume = async () => {
    if (!resumeCmd) {
      showToast('当前会话尚未分配可恢复的会话 ID');
      return;
    }
    const ok = await copyToClipboard(resumeCmd);
    if (ok) {
      setCopied(true);
      showToast(`已复制：${resumeCmd}`);
      window.setTimeout(() => setCopied(false), 1800);
    } else {
      showToast(`复制失败，请手动执行：${resumeCmd}`);
    }
  };

  return (
    <div className="row meta">
      {branch && (
        <button
          type="button"
          title={`当前 Git 分支：${branch} · 工作目录：${session.cwd}`}
          onClick={() => setProjectModalOpen(true)}
        >
          <Icon name="GitBranch" size={14} />
          <span className="branch">{branch}</span>
        </button>
      )}

      {isClaude ? (
        <span
          className={`cache-lamp ${warmthClass}`}
          title={`Prompt Cache 状态：${warmthLabel} · TTL ${Math.round(warmth.ttlSec / 60)} 分钟 · 命中率 ${hitPct}%`}
        >
          <span className={`dot ${warmth.isWarm ? 'live' : ''}`} />
          <span>{warmthLabel}</span>
          {hitPct > 0 && <span style={{ opacity: 0.8 }}>· 命中 {hitPct}%</span>}
        </span>
      ) : (
        <span
          className="cache-lamp warm-1h"
          title={`${AGENT_META[agentCli].label} 交互式原生 PTY 会话`}
        >
          <span className={`dot ${session.status === 'running' ? 'live' : ''}`} />
          <span>{AGENT_META[agentCli].shortLabel} · 交互式 PTY</span>
        </span>
      )}

      <span className="push" />

      {isClaude && (
        <button
          type="button"
          title="查看今日用量与缓存明细"
          onClick={() => setActivePage('insight')}
        >
          <i className="ring" style={{ '--p': `${clampedContext}%` } as CSSProperties} />
          <span>上下文 {clampedContext}%</span>
        </button>
      )}

      {totalTokens > 0 && (
        <button
          type="button"
          className="compacthide"
          title="查看 Token 统计"
          onClick={() => setActivePage('insight')}
        >
          <Icon name="Zap" size={13} />
          <span>{formatTokens(totalTokens)}</span>
        </button>
      )}

      {session.total_cost_usd > 0 && (
        <button
          type="button"
          className="compacthide"
          title={`本会话累计估算费用：$${session.total_cost_usd.toFixed(2)}`}
          onClick={() => setActivePage('insight')}
        >
          <Icon name="Wallet" size={13} />
          <span className="mono">${session.total_cost_usd.toFixed(2)}</span>
        </button>
      )}

      {resumeInfo && resumeCmd && (
        <button
          type="button"
          className="resume-btn"
          title={`一键复制原生终端逃生口命令：${resumeCmd}`}
          onClick={() => void handleCopyResume()}
        >
          <Icon name={copied ? 'Check' : 'Copy'} size={13} className={copied ? 'green' : ''} />
          <span className="compacthide">
            {remoteHost ? `SSH · ${resumeInfo.shortLabel}` : resumeInfo.shortLabel}
          </span>
          <span className="mobile">resume</span>
        </button>
      )}
    </div>
  );
}
