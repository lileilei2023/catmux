import { Icon } from '../components/Icon';
import { useRelay } from '../store/RelayContext';
import { formatTokens } from '../utils/format';

export function InsightsPage() {
  const { insights, setBudgetModalOpen, useMock } = useRelay();

  const data = insights ?? {
    date: new Date().toISOString().slice(0, 10),
    estimatedCostUsd: 0,
    dailyBudgetUsd: 12,
    totalTokens: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheCreateTokens: 0,
    cacheHitRate: 0,
    sessionCount: 0,
    activeSubagents: 0,
    breakdown: {
      mainSessionTokens: 0,
      subagentTokens: 0,
      repairTokens: 0,
      workbenchDispatchTokens: 0 as const,
    },
  };

  const budgetPct = Math.min(
    100,
    Math.round((data.estimatedCostUsd / Math.max(0.01, data.dailyBudgetUsd)) * 100),
  );
  const hitPct = Math.round(
    data.cacheHitRate > 1 ? data.cacheHitRate : data.cacheHitRate * 100,
  );

  const breakdownSum = Math.max(
    1,
    data.breakdown.mainSessionTokens +
      data.breakdown.subagentTokens +
      data.breakdown.repairTokens,
  );

  const rows = [
    {
      label: '主会话',
      tokens: data.breakdown.mainSessionTokens,
      pct: Math.round((data.breakdown.mainSessionTokens / breakdownSum) * 100),
    },
    {
      label: '子代理调研与执行',
      tokens: data.breakdown.subagentTokens,
      pct: Math.round((data.breakdown.subagentTokens / breakdownSum) * 100),
    },
    {
      label: '自动修复与复审',
      tokens: data.breakdown.repairTokens,
      pct: Math.round((data.breakdown.repairTokens / breakdownSum) * 100),
    },
  ];

  return (
    <section className="page">
      <div className="pageinner">
        <div className="row pagehead spread wrap">
          <div>
            <h2>用量统计</h2>
            <p>
              今日 ({data.date}) ·{' '}
              {useMock
                ? '以下为 Mock 演示数值，切回实时模式后由本地 SQLite 精确汇总。'
                : '由本地 SQLite 实时聚合各会话 JSONL 与 SDK 用量记录。'}
            </p>
          </div>
          <button
            type="button"
            className="btn"
            onClick={() => setBudgetModalOpen(true)}
          >
            <Icon name="SlidersHorizontal" size={15} />
            设置预算
          </button>
        </div>

        <div className="grid three">
          <div className="box">
            <div className="row spread">
              <b className="muted">今日估算费用</b>
              <Icon name="Wallet" size={18} className="blue" />
            </div>
            <div className="metric">${data.estimatedCostUsd.toFixed(2)}</div>
            <small>每日上限 ${data.dailyBudgetUsd.toFixed(2)}</small>
          </div>

          <div className="box">
            <div className="row spread">
              <b className="muted">总 Token 用量</b>
              <Icon name="Zap" size={18} className="blue" />
            </div>
            <div className="metric">{formatTokens(data.totalTokens)}</div>
            <small>
              输入 {formatTokens(data.inputTokens)} · 输出 {formatTokens(data.outputTokens)} ·{' '}
              {data.sessionCount} 个会话
            </small>
          </div>

          <div className="box">
            <div className="row spread">
              <b className="muted">缓存读取命中率</b>
              <Icon name="ChartPie" size={18} className="green" />
            </div>
            <div className="metric">{hitPct}%</div>
            <small>
              缓存命中 {formatTokens(data.cacheReadTokens)} · 新建{' '}
              {formatTokens(data.cacheCreateTokens)}
            </small>
          </div>
        </div>

        <h3 className="paneltitle">每日预算进度</h3>
        <div className="box">
          <div className="row spread">
            <b>已使用 {budgetPct}%</b>
            <small>
              ${data.estimatedCostUsd.toFixed(2)} / ${data.dailyBudgetUsd.toFixed(2)} · 每日 00:00 重置
            </small>
          </div>
          <div className="bar">
            <i
              style={{
                width: `${budgetPct}%`,
                background: budgetPct >= 90 ? '#df685c' : 'var(--accent)',
              }}
            />
          </div>
          <p>
            达到每日上限将熔断无人值守新任务派发；现有工作区修改和事件日志完整保留。
          </p>
        </div>

        <h3 className="paneltitle">今日用量分布</h3>
        <div className="box">
          {rows.map((r) => (
            <div key={r.label} className="gate">
              <div className="row spread">
                <b>{r.label}</b>
                <span className="mono">{formatTokens(r.tokens)} tokens</span>
              </div>
              <div className="bar">
                <i style={{ width: `${r.tokens > 0 ? Math.max(2, r.pct) : 0}%` }} />
              </div>
            </div>
          ))}

          <div className="zero-token-row">
            <div className="row spread">
              <div className="row" style={{ gap: 8 }}>
                <Icon name="ShieldCheck" size={16} className="green" />
                <b>工作台调度</b>
                <span className="tag green" style={{ fontSize: 11, padding: '1px 7px' }}>
                  工程红线 · 零隐藏调用
                </span>
              </div>
              <span className="mono green" style={{ fontWeight: 650 }}>
                0 tokens
              </span>
            </div>
            <div className="bar" style={{ marginBottom: 4 }}>
              <i style={{ width: '0%', background: 'var(--green)' }} />
            </div>
            <small>
              队列调度、依赖判定、会话标题截断、产物提取、0-Token 静态门禁与状态汇总全部由纯代码确定性完成，绝不产生任何隐藏 LLM 调用。
            </small>
          </div>
        </div>
      </div>
    </section>
  );
}
