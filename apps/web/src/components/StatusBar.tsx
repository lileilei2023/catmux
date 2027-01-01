import { useState } from 'react';
import { cacheHitRates, computeCacheWarmth, formatHitRate, type CacheHitRates, type Session } from '@relay/shared';
import { DeviceChip } from './DeviceChip';
import { Icon } from './Icon';
import { AGENT_META } from './ModelEffortPicker';
import { useRelay } from '../store/RelayContext';
import { errorText } from '../api/request';
import type { GitState } from '@relay/shared';
import { formatCountdown, formatWan, formatWhen } from '../utils/format';
import { contextUse, limitsOf } from '../utils/limits';
import { useNow } from '../utils/useNow';
import { QuotaPair } from './Quota';

interface StatusBarProps {
  session: Session;
  /** Known from the changes when the server cannot tell more. */
  branch?: string;
}

function gitDetail(git: GitState): string {
  return [
    git.error ? `读取失败：${git.error}` : git.detached ? `没有在分支上，停在 ${git.sha?.slice(0, 7) ?? '未知提交'}` : `分支 ${git.branch ?? '未知'}`,
    git.upstream ? `和 ${git.upstream} 比：领先 ${git.ahead}，落后 ${git.behind}` : '没有对应的远端分支',
    `没提交的：改了 ${git.changed} 个，新文件 ${git.untracked} 个${git.conflicted ? `，冲突 ${git.conflicted} 个` : ''}`,
    git.lane_worktree ? '在 lane 自己的工作树里' : null, git.path, `${formatWhen(git.checked_at)} 读取，点击刷新`,
  ].filter(Boolean).join('\n');
}

/** Where the chat works and what is not committed or pushed there. */
function GitChip({ session, branch }: { session: Session; branch?: string }) {
  const { gitBySession, refreshGit, showToast } = useRelay();
  const [busy, setBusy] = useState(false);
  const git = gitBySession[session.id];
  if (!git && !branch) return null;
  const dirty = git ? git.changed + git.untracked : 0;
  const name = git ? (git.detached ? git.sha?.slice(0, 7) ?? '分离' : git.branch) ?? branch : branch;
  const detail = git ? gitDetail(git) : `分支 ${branch}`;
  return <button type="button" className="git-chip" title={detail} aria-label={detail.replace(/\n/g, '，')} disabled={busy} onClick={async () => {
    setBusy(true);
    try { await refreshGit('sessions', session.id); } catch (err) { showToast(`读取分支失败：${errorText(err)}`); } finally { setBusy(false); }
  }}>
    <Icon name={busy ? 'LoaderCircle' : 'GitBranch'} size={13} className={busy ? 'spin' : git?.error || git?.conflicted ? 'red' : ''} />
    <span className="branch">{name}</span>
    {git?.lane_worktree && <span className="git-tag">lane</span>}
    {git?.detached && <span className="git-tag orange">分离</span>}
    {git && git.ahead > 0 && <span>↑{git.ahead}</span>}
    {git && git.behind > 0 && <span className="orange">↓{git.behind}</span>}
    {git && git.conflicted > 0 ? <span className="red">冲突 {git.conflicted}</span> : dirty > 0 && <span>未提交 {dirty}</span>}
  </button>;
}

/** One line per part; the lane line only when the chat has lanes. */
export function hitRateLines(rates: CacheHitRates): string[] {
  return [
    `整个对话累计缓存命中 ${formatHitRate(rates.total)}，含所有 lane`,
    rates.main !== null && `主对话 ${formatHitRate(rates.main)}`,
    rates.lane !== null && `lane ${formatHitRate(rates.lane)}`,
    rates.last !== null && `最近一次请求 ${formatHitRate(rates.last)}`,
  ].filter((line): line is string => Boolean(line));
}

export function StatusBar({ session, branch }: StatusBarProps) {
  const { openSettings, limits: quotas, projects, sidebarFolded, terminalOpen, setTerminalOpen } = useRelay();

  const agentCli = session.agent_cli ?? 'claude';
  const isClaude = agentCli === 'claude';

  const nowMs = useNow(isClaude ? 1000 : 60_000);
  const limits = limitsOf(quotas, agentCli, session.remote_host_id ?? null);

  const warmth = computeCacheWarmth(
    session.last_active_at,
    session.cache_ttl_sec,
    session.last_cache_hit_rate,
    nowMs,
  );

  const rates = cacheHitRates(session);
  const context = contextUse(session);
  const totalTokens =
    session.total_input_tokens +
    session.total_output_tokens +
    session.total_cache_read +
    session.total_cache_create;

  const warmthClass =
    warmth.tier === '1h' ? 'warm-1h' : warmth.tier === '5m' ? 'warm-5m' : 'cold';
  const warmthLabel =
    warmth.tier === '1h'
      ? `缓存 ${formatCountdown(warmth.remainingSec)}`
      : warmth.tier === '5m'
        ? `缓存 ${formatCountdown(warmth.remainingSec)}`
        : '缓存已过期';

  return (
    <div className="row meta">
      <DeviceChip hostId={session.remote_host_id} project={projects.find(p => p.id === session.project_id)?.name} cwd={session.cwd} />
      <GitChip session={session} branch={branch} />
      {session.runner_mode === 'native' && !session.archived && <button type="button" className={`git-chip ${terminalOpen ? 'is-on' : ''}`} aria-expanded={terminalOpen}
        title={`${terminalOpen ? '收起' : '打开'}这个对话自己的终端`} onClick={() => setTerminalOpen(v => !v)}><Icon name="Terminal" size={13} /><span>终端</span></button>}

      {isClaude && session.last_active_at && (
        <span
          className={`cache-lamp ${warmthClass}`}
          title={[
            warmth.isWarm ? '主对话在这段时间内继续，上下文按缓存价算' : '主对话缓存过期了，下一次回复要重新读入上下文，会多花 token',
            ...(rates ? hitRateLines(rates) : []),
          ].join('\n')}
        >
          <span className={`dot ${warmth.isWarm ? 'live' : ''}`} />
          <span>{warmthLabel}</span>
          {rates ? <span className="cache-hit-total">· {formatHitRate(rates.total)}</span> : <span className="cache-hit-unknown">· 命中未上报</span>}
        </span>
      )}
      {(!isClaude || !session.last_active_at) && (
        <span className="cache-lamp cache-usage" title={rates ? hitRateLines(rates).join('\n') : `${AGENT_META[agentCli].label} 尚未上报可用于计算缓存命中率的用量`}>
          {rates ? <span className="cache-hit-total">缓存命中 {formatHitRate(rates.total)}</span> : <span className="cache-hit-unknown">缓存命中未上报</span>}
        </span>
      )}

      <span className="push" />

      {/* The side bar has them, as long as it is there. */}
      {limits && sidebarFolded && <span className="quota-pair"><QuotaPair limits={limits} now={nowMs} /></span>}

      {context && (
        <button
          type="button"
          className={context.pct !== null && context.pct >= 80 ? 'orange' : ''}
          title={`这段对话现在有 ${context.tokens.toLocaleString()} token 的上下文${context.window ? `，到约 ${formatWan(context.window)} 时会自动压缩` : ''}，每次请求都要读一遍`}
          onClick={() => openSettings('usage')}
        >
          <span>{formatWan(context.tokens)}{context.window ? ` 上下文 · ${context.pct}%` : ' 上下文'}</span>
        </button>
      )}

      {totalTokens > 0 && (
        <button
          type="button"
          className="compacthide"
          title={`这段对话一共用了 ${formatWan(totalTokens)} token${session.total_cost_usd > 0 ? `，折算约 $${session.total_cost_usd.toFixed(2)}` : ''}`}
          onClick={() => openSettings('usage')}
        >
          <span>{session.total_cost_usd > 0 ? `$${session.total_cost_usd.toFixed(2)}` : formatWan(totalTokens)}</span>
        </button>
      )}
    </div>
  );
}
