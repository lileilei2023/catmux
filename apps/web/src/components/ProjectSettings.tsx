import { useEffect, useState, type FormEvent } from 'react';
import { DEFAULT_ITEMS_PER_CHAT, DEFAULT_MAX_CHATS, DEFAULT_P1_BATCH, DEFAULT_P2_BATCH, DEFAULT_QUOTA_FIVE_HOUR_PCT, DEFAULT_QUOTA_WEEK_PCT, pipelineIdForTemplate, type PoolState, type LaneModelSettings, type RuleMode, type CommandSuggestions, type Pipeline, type Project } from '@relay/shared';
import { offeredPipelines, pipelineInUse } from '../utils/pipeline-in-use';
import { getPool, getSuggestedCommands, listPipelines } from '../api/flowApi';
import { errorText } from '../api/request';
import { useHereName } from '../store/place';
import { useRelay } from '../store/RelayContext';
import { Icon } from './Icon';
import { LaneModelFields } from './LaneModel';

const COMMANDS: Array<{ key: keyof CommandSuggestions; label: string; hint: string }> = [
  { key: 'setupCmd', label: '安装', hint: '每个新工作树里先跑，例如 npm ci' },
  { key: 'lintCmd', label: '检查：代码规范', hint: '不填就不检查' },
  { key: 'typecheckCmd', label: '检查：类型', hint: '不填就不检查' },
  { key: 'testCmd', label: '检查：测试', hint: '不填就不检查' },
  { key: 'releaseCmd', label: '发布', hint: '合并后运行；不填就只合并' },
];

function commandsOf(project: Project): Record<keyof CommandSuggestions, string> {
  const c = project.config;
  return { setupCmd: c.setupCmd ?? '', lintCmd: c.lintCmd ?? '', typecheckCmd: c.typecheckCmd ?? '', testCmd: c.testCmd ?? '', releaseCmd: c.releaseCmd ?? '' };
}

/** Empty is the usual; 0 switches it off. */
const percent = (text: string, usual: number) => (text.trim() && Number.isFinite(Number(text)) ? Math.min(100, Math.max(0, Math.round(Number(text)))) : usual);

function Form({ project }: { project: Project }) {
  const { remoteHosts, updateProject, openSettings, pipelinesVersion } = useRelay();
  const hereName = useHereName();
  const reviewed = Boolean(project.config.commandsReviewed);
  const [name, setName] = useState(project.name);
  const [hostId, setHostId] = useState(project.remote_host_id ?? '');
  const [base, setBase] = useState(project.default_base_branch);
  const [target, setTarget] = useState(project.pr_target_branch);
  const [pipelineId, setPipelineId] = useState(project.pipeline_id ?? pipelineIdForTemplate(project.workflow_template));
  const [commands, setCommands] = useState(() => commandsOf(project));
  const [lanes, setLanes] = useState(String(project.config.maxLanes ?? 3));
  const [lane, setLane] = useState<LaneModelSettings>({ model: project.config.laneModel, effort: project.config.laneEffort });
  const [five, setFive] = useState(String(project.config.quotaFiveHourPct ?? DEFAULT_QUOTA_FIVE_HOUR_PCT));
  const [week, setWeek] = useState(String(project.config.quotaWeekPct ?? DEFAULT_QUOTA_WEEK_PCT));
  const [prefixes, setPrefixes] = useState((project.config.allowedBashPrefixes ?? []).join(', '));
  const [sync, setSync] = useState(project.config.issueSync ?? false);
  const [minutes, setMinutes] = useState(String(project.config.issueSyncMinutes ?? 10));
  const [authors, setAuthors] = useState((project.config.trustedIssueAuthors ?? []).join(', '));
  const [rules, setRules] = useState<RuleMode>(project.config.rules ?? 'remind');
  const [p1, setP1] = useState(String(project.config.p1Batch ?? DEFAULT_P1_BATCH));
  const [p2, setP2] = useState(String(project.config.p2Batch ?? DEFAULT_P2_BATCH));
  const [chats, setChats] = useState(String(project.config.maxChats ?? DEFAULT_MAX_CHATS));
  const [perChat, setPerChat] = useState(String(project.config.itemsPerChat ?? DEFAULT_ITEMS_PER_CHAT));
  const [pool, setPool] = useState<PoolState | null>(null);
  const [pipelines, setPipelines] = useState<Pipeline[]>([]);
  const usedId = pipelineInUse(pipelines, project)?.id;
  const choices = offeredPipelines(pipelines, usedId);
  const [looked, setLooked] = useState<'looking' | 'found' | 'none' | { error: string }>('looking');
  const [saving, setSaving] = useState(false);

  useEffect(() => { listPipelines(project.id).then(setPipelines, () => {}); }, [project.id, pipelinesVersion]);
  // Changed elsewhere while this page is open: shown here as well, and not written back by a save.
  useEffect(() => { setPipelineId(project.pipeline_id ?? pipelineIdForTemplate(project.workflow_template)); }, [project.pipeline_id, project.workflow_template]);
  useEffect(() => { getPool(project.id).then(setPool, () => {}); }, [project.id]);
  // The first time, commands found in the project are filled in and wait for a look.
  useEffect(() => {
    if (reviewed) return;
    let stale = false;
    getSuggestedCommands(project.id).then(found => {
      if (stale) return;
      setCommands(prev => Object.fromEntries(COMMANDS.map(({ key }) => [key, prev[key] || found[key] || ''])) as typeof prev);
      setLooked(COMMANDS.some(({ key }) => found[key]) ? 'found' : 'none');
    }, err => { if (!stale) setLooked({ error: errorText(err) }); });
    return () => { stale = true; };
  }, [project.id, reviewed]);

  async function save(e: FormEvent) {
    e.preventDefault();
    if (!name.trim() || saving) return;
    setSaving(true);
    await updateProject(project.id, {
      name: name.trim(), remote_host_id: hostId || null, pipeline_id: pipelineId,
      default_base_branch: base.trim() || 'main', pr_target_branch: target.trim() || base.trim() || 'main',
      config: {
        ...project.config,
        ...Object.fromEntries(COMMANDS.map(({ key }) => [key, commands[key].trim()])),
        maxLanes: Math.min(8, Math.max(1, Math.round(Number(lanes)) || 3)),
        laneModel: lane.model, laneEffort: lane.effort,
        quotaFiveHourPct: percent(five, DEFAULT_QUOTA_FIVE_HOUR_PCT), quotaWeekPct: percent(week, DEFAULT_QUOTA_WEEK_PCT),
        allowedBashPrefixes: prefixes.split(/[\n,，]/).map(x => x.trim()).filter(Boolean),
        rules, p1Batch: Math.min(50, Math.max(1, Math.round(Number(p1)) || DEFAULT_P1_BATCH)), p2Batch: Math.min(100, Math.max(2, Math.round(Number(p2)) || DEFAULT_P2_BATCH)),
        maxChats: Math.min(10, Math.max(1, Math.round(Number(chats)) || DEFAULT_MAX_CHATS)), itemsPerChat: Math.min(30, Math.max(1, Math.round(Number(perChat)) || DEFAULT_ITEMS_PER_CHAT)),
        issueSync: sync, issueSyncMinutes: Math.min(1440, Math.max(1, Math.round(Number(minutes)) || 10)),
        trustedIssueAuthors: authors.split(/[\s,，]+/).map(x => x.replace(/^@/, '')).filter(Boolean),
        commandsReviewed: true,
      },
    });
    setSaving(false);
  }
  const unchecked = !commands.lintCmd.trim() && !commands.typecheckCmd.trim() && !commands.testCmd.trim();

  return <form className="settings-form" onSubmit={e => void save(e)}>
    {!reviewed && <div className="notice">
      {looked === 'looking' ? <span className="row"><Icon name="LoaderCircle" size={14} className="spin" />正在从项目文件里找命令…</span>
        : looked === 'found' ? <><b>请看一眼下面的命令</b><span>是从项目文件里找到的，改好后保存就算确认，以后不再问。</span></>
        : looked === 'none' ? <><b>没找到现成的命令</b><span>填上检查和发布命令再保存；没有就留空保存。</span></>
        : <><b>没能自动找到命令</b><span>{looked.error}。可以自己填。</span></>}
    </div>}
    <section>
      <h3>命令</h3>
      {COMMANDS.map(({ key, label, hint }) => <label key={key} className="field">{label}
        <input type="text" className="mono" spellCheck={false} value={commands[key]} placeholder={hint}
          onChange={e => setCommands(prev => ({ ...prev, [key]: e.target.value }))} /></label>)}
      {unchecked && looked !== 'looking' && <p className="small orange">没有检查命令，改动会标成「未检查」。</p>}
    </section>
    <section>
      <h3>怎么走</h3>
      <label className="field">流水线
        <select value={pipelineId} onChange={e => setPipelineId(e.target.value)}>
          {!choices.some(p => p.id === pipelineId) && <option value={pipelineId}>{pipelines.length ? '（已删除，请重选）' : '读取中…'}</option>}
          {choices.map(p => <option key={p.id} value={p.id}>{p.name}{p.id === usedId ? '（在用）' : ''}{p.description ? `：${p.description}` : ''}</option>)}
        </select></label>
      <button type="button" className="textbtn" onClick={() => openSettings('pipelines')}>查看和修改流水线</button>
      <label className="field">最多同时几条 lane
        <input type="number" min={1} max={8} value={lanes} onChange={e => setLanes(e.target.value)} /></label>
      <LaneModelFields hostId={project.remote_host_id} model={lane.model} effort={lane.effort} onChange={patch => setLane(prev => ({ ...prev, ...patch }))} />
      <p className="small">只管 Claude 对话：需求交给这个模型的子代理写，主对话的模型和缓存不变。没修好会自动换主对话的模型再修一次。流水线的「开发」里单独设了的话，以那里为准。</p>
    </section>
    <section>
      <h3>额度快用完时</h3>
      <dl className="facts">
        <dt>5 小时额度</dt><dd className="row wrap">用到<input type="number" min={0} max={100} className="tiny-number" aria-label="5 小时额度用到百分之几" value={five} onChange={e => setFive(e.target.value)} />% 就先不开新的 AI 步骤，重置后自动继续</dd>
        <dt>周额度</dt><dd className="row wrap">用到<input type="number" min={0} max={100} className="tiny-number" aria-label="周额度用到百分之几" value={week} onChange={e => setWeek(e.target.value)} />% 就停下来问你</dd>
      </dl>
      <p className="small">填 0 就不管。正在做的不会打断，检查和合并照常跑。Antigravity 和 API Key 读不到额度，不会等。</p>
    </section>
    <section>
      <h3>什么时候开始</h3>
      <label className="field">到条件时
        <select value={rules} onChange={e => setRules(e.target.value as RuleMode)}>
          <option value="remind">提醒我，我点一下才开始</option>
          <option value="auto" disabled={Boolean(pool?.auto_blocked) && rules !== 'auto'}>全自动开始（要 API Key）</option>
          <option value="off">不提醒</option>
        </select></label>
      {pool?.auto_blocked && <p className={`small ${rules === 'auto' ? 'orange' : ''}`}>{pool.auto_blocked}。</p>}
      <dl className="facts">
        <dt>P00</dt><dd>立即开始，单独一趟班车；检查通过就直接合并和发布，不再问你。没有检查命令、检查没通过或来源不受信任时停下来问。</dd>
        <dt>P0</dt><dd>立即开始，上下一班车</dd>
        <dt>P1</dt><dd className="row wrap">攒够<input type="number" min={1} max={50} className="tiny-number" aria-label="P1 攒够几条" value={p1} onChange={e => setP1(e.target.value)} />条一起开始</dd>
        <dt>P2</dt><dd className="row wrap">只积累；到<input type="number" min={2} max={100} className="tiny-number" aria-label="P2 到几条提醒整理" value={p2} onChange={e => setP2(e.target.value)} />条时提醒你整理</dd>
        <dt>分组</dt><dd className="row wrap">一批最多开<input type="number" min={1} max={10} className="tiny-number" aria-label="一批最多开几个对话" value={chats} onChange={e => setChats(e.target.value)} />个对话，每个最多<input type="number" min={1} max={30} className="tiny-number" aria-label="每个对话最多几条" value={perChat} onChange={e => setPerChat(e.target.value)} />条；相似的放在一起</dd>
      </dl>
    </section>
    <section>
      <h3>GitHub Issue</h3>
      <label className="option"><input type="checkbox" checked={sync} onChange={e => setSync(e.target.checked)} /><span>自动同步到需求池</span></label>
      {sync && <label className="field">每隔几分钟看一次<input type="number" min={1} max={1440} value={minutes} onChange={e => setMinutes(e.target.value)} /></label>}
      <p className="small">只读取，不花 token。标签 P00、P0、P1、P2 对应优先级，没有标签的算 P2。</p>
      <label className="field">信任名单（仓库成员之外）
        <input type="text" spellCheck={false} value={authors} placeholder="GitHub 用户名，用逗号分开" onChange={e => setAuthors(e.target.value)} /></label>
      <p className="small">其他人提的 Issue 只进需求池，要你确认后才会按优先级处理。</p>
    </section>
    <section>
      <h3>项目</h3>
      <label className="field">名称<input type="text" value={name} onChange={e => setName(e.target.value)} /></label>
      <label className="field">仓库路径<input type="text" className="mono" value={project.cwd} readOnly /></label>
      <label className="field">在哪台机器上
        <select value={hostId} onChange={e => setHostId(e.target.value)}>
          <option value="">{hereName}</option>
          {remoteHosts.map(h => <option key={h.id} value={h.id}>{h.name}（{h.username}@{h.host}）</option>)}
        </select></label>
      <div className="grid">
        <label className="field">主干分支<input type="text" className="mono" value={base} onChange={e => setBase(e.target.value)} /></label>
        <label className="field">PR 合进哪个分支<input type="text" className="mono" value={target} onChange={e => setTarget(e.target.value)} /></label>
      </div>
      <label className="field">不用问就能跑的命令开头
        <input type="text" className="mono" spellCheck={false} value={prefixes} placeholder="例如 npm test, git status" onChange={e => setPrefixes(e.target.value)} /></label>
    </section>
    <div className="settings-save"><button type="submit" className="btn primary" disabled={saving || !name.trim()}>
      {saving ? '保存中…' : reviewed ? '保存' : '确认并保存'}</button></div>
  </form>;
}

export function ProjectSettings() {
  const { activeProject, projects, selectProject, setProjectModalOpen } = useRelay();
  if (!activeProject) return <div className="empty-state"><h3>先添加一个项目</h3>
    <button type="button" className="btn primary" onClick={() => setProjectModalOpen(true)}>添加项目</button></div>;
  return <>
    {projects.length > 1 && <label className="field settings-which">项目
      <select value={activeProject.id} onChange={e => selectProject(e.target.value)}>{projects.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}</select></label>}
    <Form key={activeProject.id} project={activeProject} />
  </>;
}
