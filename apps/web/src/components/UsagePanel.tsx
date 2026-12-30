import { useRelay } from '../store/RelayContext';
import { formatTokens } from '../utils/format';

/** What this project used today. */
export function UsagePanel() {
  const { insights: data, setBudgetModalOpen, activeProject } = useRelay();
  if (!data) return <div className="empty-state"><h3>还没有用量</h3><p>开始对话后，这里会显示今天的花费。</p></div>;

  const spent = Math.min(100, Math.round((data.estimatedCostUsd / Math.max(0.01, data.dailyBudgetUsd)) * 100));
  const hit = Math.round(data.cacheHitRate > 1 ? data.cacheHitRate : data.cacheHitRate * 100);
  const { mainSessionTokens, subagentTokens, repairTokens } = data.breakdown;
  const total = Math.max(1, mainSessionTokens + subagentTokens + repairTokens);
  const parts: Array<[string, number]> = [['对话', mainSessionTokens], ['子任务', subagentTokens], ['自动修复', repairTokens]];

  return <div className="stack usage">
    <p className="small">{activeProject ? `「${activeProject.name}」` : ''}今天（{data.date}），按官方单价折算。</p>
    <div className="grid three">
      <div className="box"><span className="small">折算花费</span><div className="metric">${data.estimatedCostUsd.toFixed(2)}</div>
        <small>{data.sessionCount} 个对话</small></div>
      <div className="box"><span className="small">缓存命中</span><div className="metric">{hit}%</div>
        <small>读缓存 {formatTokens(data.cacheReadTokens)}，新写 {formatTokens(data.cacheCreateTokens)}</small></div>
      <div className="box"><span className="small">Token</span><div className="metric">{formatTokens(data.totalTokens)}</div>
        <small>输入 {formatTokens(data.inputTokens)}，输出 {formatTokens(data.outputTokens)}</small></div>
    </div>
    <div className="box">
      <div className="row spread"><b>花在哪里</b></div>
      {parts.map(([label, tokens]) => <div key={label} className="usage-part">
        <span>{label}</span><div className="bar"><i style={{ width: `${tokens ? Math.max(1, (tokens / total) * 100) : 0}%` }} /></div>
        <span className="mono">{formatTokens(tokens)}</span></div>)}
      <small>调度、检查、合并和追踪不调用模型，不花 token。</small>
    </div>
    <div className="box">
      <div className="row spread wrap"><b>每天最多 ${data.dailyBudgetUsd.toFixed(2)}，已用 {spent}%</b>
        <button type="button" className="btn tiny" onClick={() => setBudgetModalOpen(true)}>修改上限</button></div>
      <div className="bar"><i style={{ width: `${spent}%`, background: spent >= 90 ? 'var(--red)' : undefined }} /></div>
      <small>到了上限，自动化不再开始新任务；你自己的对话不受影响。</small>
    </div>
  </div>;
}
