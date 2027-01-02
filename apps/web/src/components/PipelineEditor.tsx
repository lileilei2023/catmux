import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { BLOCK_INFO, DEFAULT_ROUNDS, DEFAULT_TIMEOUT_MIN, PIPELINE_LIMITS, mayContinue, blockLabel, pipelineCautions, isShipped, isTemplate, definitionProblems, TEMPLATE_IDS, outlineText, type MyBlock, type PlanStep, type Problem, type Pipeline, type PipelineProposal, type PipelineBlock, type PipelineDraft, type PipelineUsage } from '@relay/shared';
import { createPipeline, deleteMyBlock, deletePipeline, listMyBlocks, saveMyBlock, getPipelineExtras, getPipelineUsage, listPipelines, savePipeline, sharePipeline, templateSeen, useTemplateHere, type PipelineExtras } from '../api/flowApi';
import { errorText } from '../api/request';
import { useRelay } from '../store/RelayContext';
import { COLUMN_KINDS, STEP_IDEAS, addBlock, canAdd, followMerge, moveBlock, tidyPipeline, type Column } from '../utils/pipeline';
import { PLAN_YAML_HELP, YAML_HELP, fromYaml, toYaml, type TextDraft } from '../utils/pipeline-yaml';
import { offeredPipelines, pipelineInUse } from '../utils/pipeline-in-use';
import { Icon } from './Icon';
import { CodexModelFields, LaneModelFields } from './LaneModel';
import { PlanColumn } from './pipeline/PlanColumn';
import { Problems, StepLine, useReorder } from './pipeline/StepRow';
import { AssistBar, Asking, PipelineChanges, ProposalCard, TrialPanel, summary } from './PipelineAssist';
import { copyToClipboard, formatWhen } from '../utils/format';
import { Cautions, Stages } from './Stages';

const COLUMN_TEXT: Record<Column, { title: string; hint: string }> = {
  lane: { title: '每条 lane', hint: '每组需求各走一遍' },
  train: { title: '整趟班车', hint: '全部上车后走一遍' },
};

const draftOf = (p: Pipeline): PipelineDraft => ({ name: p.name, description: p.description, plan: p.plan, lane: p.lane, train: p.train });

function BlockSettings({ block, column, change }: { block: PipelineBlock; column: Column; change: (patch: Partial<PipelineBlock>) => void }) {
  const command = (label: string, placeholder: string) => <label className="field">{label}
    <input type="text" className="mono" value={block.command ?? ''} placeholder={placeholder} spellCheck={false}
      onChange={e => change({ command: e.target.value || undefined })} /></label>;
  const agent = (label: string) => <label className="field">{label}
    <select value={block.agent ?? 'same'} onChange={e => change({ agent: e.target.value as PipelineBlock['agent'] })}>
      <option value="same">当前对话（不多开会话）</option><option value="claude">Claude</option><option value="codex">Codex</option>
    </select></label>;
  const fail = block.onFail === 'fix_once' ? `fix${block.fixes ?? 1}` : block.onFail ?? 'stop';
  const onFail = <label className="field">没通过时
    <select value={fail} onChange={e => {
      const times = Number(/^fix(\d)$/.exec(e.target.value)?.[1] ?? 0);
      change(times ? { onFail: 'fix_once', fixes: times > 1 ? times : undefined } : { onFail: e.target.value as PipelineBlock['onFail'], fixes: undefined });
    }}>
      <option value="stop">停下来叫我</option>
      {Array.from({ length: PIPELINE_LIMITS.fixes }, (_, n) => n + 1).filter(n => n <= 3 || fail === `fix${n}`).map(n =>
        <option key={n} value={`fix${n}`}>发回对话修，最多 {n} 次（会花 token）</option>)}
      {mayContinue(block.kind) && <option value="continue">记下来，不拦，继续往下走</option>}
    </select></label>;
  const retry = <label className="field">先自动重跑
    <select value={block.retry ?? 0} onChange={e => change({ retry: Number(e.target.value) || undefined })}>
      <option value={0}>不重跑</option>{Array.from({ length: PIPELINE_LIMITS.retry }, (_, n) => <option key={n} value={n + 1}>{n + 1} 次（不花 token）</option>)}
    </select></label>;
  const paths = <ListField label="只在改到这些文件时跑" placeholder="不填就总是跑，例如 apps/web/**, !**/*.md" value={block.paths} onChange={v => change({ paths: v })} />;
  const prompt = (label: string, placeholder: string) => <label className="field">{label}
    <textarea rows={2} value={block.prompt ?? ''} maxLength={PIPELINE_LIMITS.prompt} placeholder={placeholder} onChange={e => change({ prompt: e.target.value || undefined })} /></label>;
  switch (block.kind) {
    case 'discuss': return <>
      <LaneModelFields label="Claude 一方用哪个模型" model={block.model ?? 'opus'} effort={block.effort ?? 'high'} onChange={p => change({ model: p.model, effort: p.effort })} />
      <CodexModelFields model={block.codexModel} effort={block.codexEffort} onChange={change} />
      <label className="field">最多讨论几轮
        <select value={block.rounds ?? DEFAULT_ROUNDS} onChange={e => change({ rounds: Number(e.target.value) })}>
          {Array.from({ length: PIPELINE_LIMITS.rounds }, (_, n) => <option key={n} value={n + 1}>{n + 1} 轮{n === 0 ? '（各出一份，不互相挑错）' : ''}</option>)}
        </select></label>
      <label className="field">计划写好后
        <select value={block.ask === false ? 'go' : 'ask'} onChange={e => change({ ask: e.target.value === 'go' ? false : undefined })}>
          <option value="ask">先给我看，我同意再做</option><option value="go">直接拆需求开始做，没谈拢才问我</option>
        </select></label>
      {prompt('讨论时重点考虑什么', '可以不填，例如：先保证老数据能用，改动越小越好')}
      <p className="small">整批需求只讨论一次，很小的改动会跳过。计划和每一轮的意见都在右侧「产物」里，两边的过程在「子任务」里。只在 Claude 对话里进行。</p></>;
    case 'prepare': return command('安装命令', '不填就用项目设置里的');
    case 'develop': return <>{agent('谁来做')}{block.agent !== 'codex' && <LaneModelFields model={block.model} effort={block.effort} onChange={change} unset="用项目设置里的" />}{prompt('额外要求', '可以不填。每条 lane 都会带上，例如：改界面时顺手截图')}</>;
    case 'check': return <>{command('额外的检查命令', '项目设置里的检查总会跑，这里可以再加一条')}{retry}{onFail}</>;
    case 'review': return <>{agent('谁来看')}{prompt('重点看什么', '可以不填，例如：权限和数据迁移')}{paths}{onFail}</>;
    case 'open_pr': return <ListField label="GitHub 标签" placeholder="用逗号分开，可以不填" value={block.labels} onChange={v => change({ labels: v })} />;
    case 'merge': return onFail;
    case 'release': return command('发布命令', '不填就用项目设置里的');
    case 'custom': return <>
      {!block.command && <div className="row wrap pipe-add"><span className="small">从常用的开始：</span>{STEP_IDEAS.map(x => <button key={x.name} type="button" className="prompt-chip"
        onClick={() => change({ name: block.name || x.name, command: x.command, paths: x.paths, onFail: x.onFail ?? 'stop', fixes: undefined })}>{x.name}</button>)}</div>}
      <label className="field">名称
        <input type="text" value={block.name ?? ''} placeholder="例如：端到端测试" maxLength={40} autoFocus={!block.name} onChange={e => change({ name: e.target.value })} /></label>
      {command('命令', column === 'lane' ? '在这条 lane 的工作树里跑，例如 npm run e2e' : '在整趟车的代码里跑，例如 npm run e2e')}
      {paths}{retry}{onFail}
      <label className="field">最长跑几分钟
        <input type="number" min={1} max={PIPELINE_LIMITS.timeoutMin} value={block.timeoutMin ?? ''} placeholder={String(DEFAULT_TIMEOUT_MIN)}
          onChange={e => change({ timeoutMin: e.target.value ? Math.min(PIPELINE_LIMITS.timeoutMin, Math.max(1, Math.floor(Number(e.target.value)))) : undefined })} /></label>
      <p className="small">退出码为 0 才算通过。命令改动的文件不会提交；断线或 Saidone 重启不影响它。命令里可以用 <code>$RELAY_BRANCH</code>、<code>$RELAY_BASE</code>、<code>$RELAY_ITEMS</code>。</p></>;
    case 'confirm': return null;
  }
}

/** Kept as typed until the field is left, so that a comma can be written. */
function ListField({ label, placeholder, value, onChange }: { label: string; placeholder: string; value?: string[]; onChange: (value: string[] | undefined) => void }) {
  const shown = value?.join(', ') ?? '';
  const [text, setText] = useState(shown);
  useEffect(() => { setText(shown); }, [shown]);
  const commit = () => {
    // A comma inside {a,b} belongs to the pattern.
    const list = text.split(/[,，](?![^{]*\})/).map(x => x.trim()).filter(Boolean);
    if (list.join(', ') !== shown) onChange(list.length ? list : undefined);
  };
  return <label className="field">{label}
    <input type="text" value={text} placeholder={placeholder} spellCheck={false} onChange={e => setText(e.target.value)} onBlur={commit}
      onKeyDown={e => { if (e.key === 'Enter') commit(); }} /></label>;
}

function BlockColumn({ column, blocks, onChange, ask, problems, mine, forgetBlock, exclude = [] }: {
  /** Kinds that cannot be added here. */
  exclude?: PipelineBlock['kind'][];
  column: Column; blocks: PipelineBlock[]; onChange: (blocks: PipelineBlock[]) => void;
  /** A model changes one step only. */
  ask: (index: number) => ReactNode;
  problems: Problem[];
  /** The user's own steps that are commands. */
  mine: MyBlock[];
  forgetBlock: (block: MyBlock) => void;
}) {
  const [open, setOpen] = useState<number | null>(null);
  const [adding, setAdding] = useState(false);
  const [said, setSaid] = useState('');
  const list = useRef<HTMLOListElement>(null);

  function move(from: number, to: number) {
    const next = moveBlock(blocks, from, to);
    if (next === blocks) return;
    onChange(next);
    setOpen(null);
    setSaid(`${blockLabel(blocks[from])}移到第 ${to + 1} 位`);
  }
  const reorder = useReorder(move);
  const addable = COLUMN_KINDS[column].filter(kind => canAdd(column, blocks, kind) && !exclude.includes(kind));
  /** A new block, brought into view. */
  function put(next: PipelineBlock[], show: boolean) {
    onChange(next);
    setAdding(false);
    const at = next.findIndex(b => !blocks.includes(b));
    setOpen(show ? at : null);
    window.requestAnimationFrame(() => list.current?.children[at]?.scrollIntoView({ block: 'nearest' }));
  }

  return <section className="pipe-col" aria-label={COLUMN_TEXT[column].title}>
    <h3>{COLUMN_TEXT[column].title}<span>{COLUMN_TEXT[column].hint}</span></h3>
    <ol ref={list} {...reorder.list}>
      {blocks.map((block, i) => {
        const info = { ...BLOCK_INFO[block.kind], label: blockLabel(block) };
        const patch = (change: Partial<PipelineBlock>) => onChange(blocks.map((b, j) => (j === i ? { ...b, ...change } : b)));
        const wrong = problems.filter(x => x.index === i).map(x => x.text);
        const li = reorder.item(i, blocks.length);
        return <li key={i} {...li} className={`pipe-block ${block.on ? '' : 'is-off'} ${wrong.length ? 'is-wrong' : ''} ${li.className}`}>
          <StepLine name={info.label} summary={summary(block)} tags={info.tokens !== 'no' && <span className="tag orange">{info.tokens === 'yes' ? '花 token' : '冲突时花 token'}</span>}
            on={block.on} onToggle={on => patch({ on })} open={open === i} onOpen={() => setOpen(open === i ? null : i)} grip={reorder.grip(i, info.label)}
            onUp={i > 0 ? () => move(i, i - 1) : undefined} onDown={i < blocks.length - 1 ? () => move(i, i + 1) : undefined} />
          <Problems list={wrong} />
          {open === i && <div className="pipe-settings">
            {ask(i)}
            <BlockSettings block={block} column={column} change={patch} />
            <button type="button" className="textbtn red" onClick={() => { onChange(blocks.filter((_, j) => j !== i)); setOpen(null); }}>删掉这步</button>
          </div>}
        </li>;
      })}
      {!blocks.length && <li className="small pipe-none">没有步骤</li>}
    </ol>
    <Problems list={problems.filter(x => x.index === undefined).map(x => x.text)} />
    {(addable.length > 0 || mine.length > 0) && (adding
      ? <div className="row wrap pipe-add">{addable.map(kind => <button key={kind} type="button" className="prompt-chip" title={BLOCK_INFO[kind].hint}
          // A step of one's own says nothing until it has a name and a command.
          onClick={() => put(addBlock(column, blocks, kind), kind === 'custom')}>{BLOCK_INFO[kind].label}</button>)}
          {mine.map(x => <span key={x.id} className="pipe-mine">
            <button type="button" className="prompt-chip" title="我的积木" onClick={() => put([...blocks, { ...(x.block as PipelineBlock), name: x.name, on: true, id: Math.random().toString(36).slice(2, 10) }], false)}>{x.name}</button>
            <button type="button" className="icon" aria-label={`从我的积木删掉 ${x.name}`} onClick={() => forgetBlock(x)}>×</button></span>)}
          <button type="button" className="textbtn" onClick={() => setAdding(false)}>取消</button></div>
      : <button type="button" className="textbtn" onClick={() => setAdding(true)}><Icon name="Plus" size={13} />加一步</button>)}
    <span className="sr-only" aria-live="polite">{said}</span>
  </section>;
}

/** Whether a pipeline is really in use: by which projects, and how the last lanes and trains went. */
function Usage({ pipeline }: { pipeline: Pipeline }) {
  const { flowVersion, openItem, openTrain, projects } = useRelay();
  const [usage, setUsage] = useState<PipelineUsage | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let stale = false;
    const timer = window.setTimeout(() => {
      getPipelineUsage(pipeline.id).then(x => { if (!stale) { setUsage(x); setError(null); } }, err => { if (!stale) setError(errorText(err)); });
    }, flowVersion ? 300 : 0);
    return () => { stale = true; window.clearTimeout(timer); };
  }, [pipeline.id, pipeline.updated_at, flowVersion, projects]);
  if (error) return <p className="small">读不到使用情况：{error}</p>;
  if (!usage) return null;
  return <section className="home-section pipe-usage"><h3>使用情况</h3>
    <p className="small">{usage.projects.length ? `在用的项目：${usage.projects.map(p => p.name).join('、')}` : '还没有项目在用'}</p>
    <p className="small">修改只影响之后新开的 lane，已经开始的按开始时的设置走完。</p>
    {usage.recent.length > 0 ? <ul className="plainlist">{usage.recent.map(run => <li key={run.id} className="pipe-run">
      <button type="button" className="linkrow" disabled={run.kind === 'lane' && !run.item_id}
        onClick={() => (run.kind === 'train' ? openTrain(run.id) : openItem(run.item_id!))}>
        <span className="tag">{run.kind === 'train' ? '班车' : 'lane'}</span><span className="cut">{run.title}</span></button>
      <span className="small">{projects.find(p => p.id === run.project_id)?.name} · {formatWhen(run.at)}{run.outdated ? ' · 用的是修改前的设置' : ''}</span>
      <Stages stages={run.stages} small />
    </li>)}</ul> : <p className="small">还没有跑过。</p>}
  </section>;
}

/** What was changed and not saved yet, by pipeline; kept over a visit to another page. */
let kept: Record<string, PipelineDraft> = {};
const MODE_KEY = 'relay_pipeline_mode';

/** The pipeline as text. What does not parse stays as typed and says where it is wrong. */
function YamlView({ shown, onChange, onProblems, help }: { shown: TextDraft; onChange: (draft: TextDraft) => void; onProblems: (list: string[]) => void; help: string }) {
  const { showToast } = useRelay();
  const [text, setText] = useState(() => toYaml(shown));
  const sent = useRef(JSON.stringify(shown));
  useEffect(() => {
    // Changed from outside, by a save or an undo; what was typed here comes back as the same draft.
    const now = JSON.stringify(shown);
    if (sent.current === now) return;
    sent.current = now;
    setText(toYaml(shown));
    onProblems([]);
  }, [shown, onProblems]);
  return <div className="pipe-yaml">
    <textarea className="mono" value={text} rows={Math.min(40, Math.max(16, text.split('\n').length + 1))} spellCheck={false} aria-label="流水线 YAML"
      onKeyDown={e => {
        if (e.key !== 'Tab' || e.shiftKey) return;
        e.preventDefault();
        e.currentTarget.setRangeText('  ', e.currentTarget.selectionStart, e.currentTarget.selectionEnd, 'end');
        e.currentTarget.dispatchEvent(new Event('input', { bubbles: true }));
      }}
      onChange={e => {
        setText(e.target.value);
        const { draft, problems } = fromYaml(e.target.value, shown);
        onProblems(problems);
        if (draft) { sent.current = JSON.stringify(draft); onChange(draft); }
      }} />
    <div className="row"><button type="button" className="textbtn" onClick={async () => showToast(await copyToClipboard(text) ? '已复制' : '复制失败')}><Icon name="Copy" size={13} />复制</button></div>
    <details><summary>写法示例</summary><pre className="mono">{help}</pre></details>
  </div>;
}

const GROUPS: Array<[string, (p: Pipeline) => boolean]> = [['本项目', p => p.project_id !== null], ['公共模板', isTemplate], ['自带', isShipped]];

/** Pick and rearrange the steps every requirement goes through. */
export function PipelineEditor() {
  const { activeProject, updateProject, putProject, openPromptDialog, showToast, pipelinesVersion, needsYou, sessions } = useRelay();
  const projectId = activeProject?.id;
  const [list, setList] = useState<Pipeline[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [drafts, setDrafts] = useState(kept);
  const [busy, setBusy] = useState(false);
  const [mode, setMode] = useState<'blocks' | 'yaml'>(() => { try { return localStorage.getItem(MODE_KEY) === 'yaml' ? 'yaml' : 'blocks'; } catch { return 'blocks'; } });
  const [broken, setBroken] = useState<string[]>([]);
  /** Counts up when the text has to be written anew, whatever was typed. */
  const [fresh, setFresh] = useState(0);

  const [myBlocks, setMyBlocks] = useState<MyBlock[]>([]);
  const [extras, setExtras] = useState<PipelineExtras | null>(null);
  const [making, setMaking] = useState(false);
  /** Choosing what a new one starts from. */
  const [starting, setStarting] = useState(false);

  const load = useCallback(async () => {
    if (!projectId) return;
    try { setList(await listPipelines(projectId)); setError(null); } catch (err) { setError(errorText(err)); }
  }, [projectId]);
  const look = useCallback(async () => { if (projectId) try { setExtras(await getPipelineExtras(projectId)); } catch { /* the editor works without */ } }, [projectId]);
  const loadBlocks = useCallback(async () => { if (projectId) try { setMyBlocks(await listMyBlocks(projectId)); } catch { /* the editor works without */ } }, [projectId]);
  useEffect(() => { setMyBlocks([]); void loadBlocks(); }, [loadBlocks, pipelinesVersion]);
  const live = Boolean(extras?.trial?.running);
  // A chat that starts, answers or stops changes who is being asked.
  const moods = sessions.filter(s => s.project_id === projectId).map(s => s.status[0]).join('');
  useEffect(() => { setExtras(null); setMaking(false); setStarting(false); }, [projectId]);
  useEffect(() => { void look(); }, [look, pipelinesVersion, moods, needsYou.length]);
  useEffect(() => {
    if (!live) return;
    const timer = window.setInterval(() => void look(), 2000);
    return () => window.clearInterval(timer);
  }, [live, look]);
  useEffect(() => { setList(null); setSelectedId(null); setBroken([]); }, [projectId]);
  useEffect(() => { void load(); }, [load, pipelinesVersion]);

  if (!activeProject) return <div className="empty-state"><h3>先添加一个项目</h3></div>;
  if (!list) return error
    ? <div className="empty-state"><h3>读不到流水线</h3><p>{error}</p><button type="button" className="btn primary" onClick={() => void load()}>重试</button></div>
    : <p className="small row home-wait"><Icon name="LoaderCircle" size={15} className="spin" />正在读取…</p>;

  const usedId = pipelineInUse(list, activeProject)?.id;
  const offered = offeredPipelines(list, usedId);
  const current = offered.find(p => p.id === selectedId) ?? offered.find(p => p.id === usedId) ?? offered[0];
  if (!current) return <div className="empty-state"><h3>没有流水线</h3></div>;
  // The ones that ship with Relay stay as they are: what is changed there is saved as one's own.
  const shipped = isShipped(current);
  const template = isTemplate(current);
  // A shipped one is there for every project, so its draft belongs to the project it was written in.
  const keyOf = (p: Pipeline) => (isShipped(p) ? `${projectId} ${p.id}` : p.id);
  const changed = (p: Pipeline) => { const d = drafts[keyOf(p)]; return d !== undefined && JSON.stringify(d) !== JSON.stringify(draftOf(p)); };
  const shown = drafts[keyOf(current)] ?? draftOf(current);
  const dirty = changed(current) || broken.length > 0;
  const checkAll = (d: PipelineDraft) => definitionProblems({ ...d, plan: d.plan ?? [] }, template);
  const check = (d: PipelineDraft) => [...new Set(checkAll(d).map(x => x.text))];
  const located = broken.length ? [] : checkAll(shown);
  const problems = broken.length ? broken : [...new Set(located.map(x => x.text))];
  /** What is wrong in one part; without a part, with the pipeline as a whole. */
  const wrongIn = (part: Problem['part']) => located.filter(x => x.part === part);
  const hasPlan = (shown.plan ?? []).some(x => x.on);
  const tidy = problems.length && !broken.length ? tidyPipeline(shown) : null;
  const tidied = tidy && check(tidy).length < problems.length ? tidy : null;
  const { lintCmd, typecheckCmd, testCmd, releaseCmd } = activeProject.config;
  const cautions = pipelineCautions(shown, {
    hasChecks: [lintCmd, typecheckCmd, testCmd].some(x => x?.trim()), releaseCmd, branch: activeProject.default_base_branch || 'main',
  });

  const keep = (p: Pipeline, draft: PipelineDraft | null) => {
    const { [keyOf(p)]: _, ...rest } = kept;
    kept = draft ? { ...rest, [keyOf(p)]: draft } : rest;
    setDrafts(kept);
  };
  const change = (patch: Partial<PipelineDraft>) => keep(current, followMerge(shown, { ...shown, ...patch }));
  function pick(id: string) {
    if (id === current!.id) return;
    setBroken([]);
    setSelectedId(id);
  }
  function show(next: 'blocks' | 'yaml') {
    setMode(next);
    setBroken([]);
    try { localStorage.setItem(MODE_KEY, next); } catch { /* not kept */ }
  }
  async function run(work: () => Promise<unknown>) {
    setBusy(true);
    try { await work(); } catch (err) { showToast(errorText(err)); } finally { setBusy(false); }
  }
  const freeName = (base: string) => {
    const names = new Set(list!.map(p => p.name));
    let name = base;
    for (let n = 2; names.has(name); n++) name = `${base} ${n}`;
    return name;
  };
  /** Saves what is shown, in an order that works, and says so when it had to be changed. */
  async function store(): Promise<{ id: string; note: string } | null> {
    const ready = problems.length ? tidied : shown;
    if (!ready || check(ready).length) { showToast(`还不能保存：${(ready ? check(ready) : problems)[0]}`); return null; }
    const draft = { ...ready, name: ready.name.trim() };
    const note = ready === shown ? '' : '，步骤顺序已自动理顺';
    let id = current!.id;
    if (shipped) {
      const made = await createPipeline(activeProject!.id, { ...draft, name: draft.name === current!.name ? freeName(`${current!.name}（我的）`) : freeName(draft.name) });
      id = made.id;
    } else if (dirty || ready !== shown) await savePipeline(id, draft);
    keep(current!, null);
    setBroken([]);
    return { id, note };
  }
  const save = () => run(async () => {
    const saved = await store();
    if (!saved) return;
    // The project goes on with the copy when it used the one it was made from.
    const moved = shipped && usedId === current!.id;
    if (moved) await updateProject(activeProject!.id, { pipeline_id: saved.id });
    await load();
    setSelectedId(saved.id);
    showToast(`${shipped ? `已另存成你自己的一份${moved ? '，本项目改用它' : ''}` : '已保存'}${saved.note}`);
  });
  const use = () => run(async () => {
    if (template) {
      if (dirty && !await store()) return;
      const made = await useTemplateHere(current!.id, activeProject!.id);
      putProject(made.project);
      await load();
      setSelectedId(made.pipeline.id);
      showToast(made.open.length ? `已用在本项目。${made.open.map(x => `「${x}」`).join('、')}在这里还没有命令，先关着，可以让 AI 补上` : '已用在本项目，命令按本项目的填好了');
      return;
    }
    let id = current!.id;
    if (dirty) {
      const saved = await store();
      if (!saved) return;
      id = saved.id;
      await load();
      setSelectedId(id);
    }
    await updateProject(activeProject!.id, { pipeline_id: id });
  });
  const copy = () => run(async () => {
    const made = await createPipeline(activeProject!.id, { ...draftOf(current!), name: freeName(shipped ? `${current!.name}（我的）` : `${current!.name} 副本`) });
    await load();
    pick(made.id);
  });
  const create = (from: Pipeline) => run(async () => {
    const made = await createPipeline(activeProject!.id, { ...draftOf(from), name: freeName(`${from.name}（我的）`) });
    await load();
    setStarting(false);
    setBroken([]);
    setSelectedId(made.id);
  });
  const share = () => openPromptDialog({
    mode: 'confirm', title: `把「${current!.name}」存为公共模板？`, confirmLabel: '存为模板',
    description: '所有项目都能看到和使用。只存步骤和顺序，不带本项目的命令；别的项目用的时候会换成它自己的。',
    onConfirm: () => run(async () => { const made = await sharePipeline(current!.id); await load(); setSelectedId(made.id); showToast('已存为公共模板'); }),
  });
  const remove = () => openPromptDialog({
    mode: 'confirm', danger: true, title: `删除「${current!.name}」？`, confirmLabel: '删除',
    description: template ? '已经用了它的项目不受影响，它们用的是自己的一份。' : usedId === current!.id ? '本项目正在用它，删除后改回自带的流水线。' : undefined,
    onConfirm: () => run(async () => { await deletePipeline(current!.id); keep(current!, null); setBroken([]); setSelectedId(null); await load(); }),
  });

  const proposals = needsYou.filter(x => x.status === 'pending' && x.payload.reason === 'pipeline_ready' && x.payload.projectId === projectId);
  const card = (need: (typeof proposals)[number]) => <section key={need.id} className="card pipe-proposal"><b>{need.title}</b>
    <ProposalCard need={need} onDone={id => { keep(current, null); setBroken([]); setFresh(n => n + 1); void load().then(() => { if (id) setSelectedId(id); }); }} /></section>;
  const newOnes = proposals.filter(x => !(x.payload.proposal as PipelineProposal).base);
  const proposed = newOnes.length > 0 && newOnes.map(card);
  const make = extras?.asking.find(x => x.base === null);
  const changing = extras?.asking.find(x => x.base === current.id);
  const news = extras?.news[current.id];
  const inUse = list.find(p => p.id === usedId);
  const keepBlock = (name: string, block: PlanStep) => run(async () => {
    const result = await saveMyBlock(name, block);
    if (!result.saved) { showToast(`有几个积木都叫「${name}」，换个名字再存`); return; }
    showToast(result.created ? `已放进「我的积木」：${name}` : `已更新「我的积木」里的「${name}」`);
    await loadBlocks();
  });
  const forgetBlock = (block: MyBlock) => openPromptDialog({
    mode: 'confirm', danger: true, title: `从我的积木删掉「${block.name}」？`, confirmLabel: '删除', description: '已经放进流水线的不受影响。',
    onConfirm: () => run(async () => { await deleteMyBlock(block.id); await loadBlocks(); }),
  });
  const commandBlocks = myBlocks.filter(x => x.block.kind === 'custom');
  const ask = (column: Column) => (index: number) => !changing && <AssistBar project={activeProject} request={{ pipeline_id: current.id, draft: shown, step: { column, index } }}
    placeholder="只改这一步，例如：只在改了前端时跑" onSent={() => void look()} />;

  return <div className="pipelines">
    {proposed}
    {make ? <Asking sessionId={make.session_id} /> : !proposed && (making || !list.some(p => p.project_id === projectId))
      ? <section className="pipe-make"><b>为「{activeProject.name}」生成流水线</b>
        <p className="small">AI 会读一遍这个项目，认出安装和检查命令，给出几条轻重不同的流水线让你选。只花这一次 token，以后照着跑，不再花。</p>
        <AssistBar project={activeProject} request={{}} empty label="生成" placeholder="可以补一句要求，例如：改数据库时先问我" autoFocus={making} onSent={() => { setMaking(false); void look(); }} /></section>
      : null}
    <div className="pipe-groups">
      {GROUPS.map(([title, mine]) => {
        const own = offered.filter(mine);
        return (own.length > 0 || title === '本项目') && <div key={title} className="pipe-group"><span className="small">{title}</span><div className="pipe-list" role="group" aria-label={`${title}的流水线`}>
          {own.map(p => <button key={p.id} type="button" aria-pressed={p.id === current.id} onClick={() => pick(p.id)}>
            <span className="cut">{p.name}</span>{p.id === usedId && <span className="tag green">在用</span>}{changed(p) && <span className="tag orange">未保存</span>}{extras?.news[p.id] && <span className="tag blue">模板有更新</span>}</button>)}
          {title === '本项目' && <button type="button" className="is-make" aria-expanded={starting} onClick={() => setStarting(!starting)}><Icon name="Plus" size={13} />新建</button>}
          {title === '本项目' && !make && !making && own.length > 0 && <button type="button" className="is-make" onClick={() => setMaking(true)}><Icon name="WandSparkles" size={13} />AI 生成</button>}
        </div></div>;
      })}
    </div>
    {starting && <ul className="plainlist pipe-templates" aria-label="从模板新建">{TEMPLATE_IDS.map(id => list.find(p => p.id === id)!).map(p => <li key={p.id}>
      <button type="button" disabled={busy} onClick={() => void create(p)}><b>{p.name}</b><span className="small">{outlineText(p)}</span></button></li>)}</ul>}
    {error && <div className="notice err">没能刷新：{error}</div>}
    <div className="row wrap pipe-head">
      <input type="text" value={shown.name} aria-label="流水线名称" disabled={broken.length > 0} onChange={e => change({ name: e.target.value })} />
      <div className="segment" role="group" aria-label="怎么编辑">
        <button type="button" aria-pressed={mode === 'blocks'} onClick={() => show('blocks')}>积木</button>
        <button type="button" aria-pressed={mode === 'yaml'} onClick={() => show('yaml')}>代码</button>
      </div>
      <span className="row push">
        {!shipped && <button type="button" className="btn danger" disabled={busy} onClick={remove}>删除</button>}
        <button type="button" className="btn" disabled={busy || dirty} title={dirty ? '先保存或还原修改' : undefined} onClick={() => void copy()}>复制</button>
        {dirty && <button type="button" className="btn" disabled={busy} onClick={() => { keep(current, null); setBroken([]); setFresh(n => n + 1); }}>还原</button>}
        {!template && <button type="button" className="btn" disabled={busy || dirty} title={dirty ? '先保存或还原修改' : '让其他项目也能用'} onClick={share}>存为公共模板</button>}
        <button type="button" className="btn primary" disabled={busy || !dirty} onClick={() => void save()}>{busy ? '保存中…' : '保存'}</button>
      </span>
    </div>
    {usedId !== current.id && <div className="notice row wrap pipe-unused">
      <span className="grow">这条还没有用在本项目，本项目现在用的是「{inUse?.name}」。{template && '用的时候会复制一份并填上本项目的命令。'}</span>
      <button type="button" className="btn tiny primary" disabled={busy} onClick={() => void use()}>{dirty ? '保存并用在本项目' : '用在本项目'}</button></div>}
    {template && <p className="small">公共模板，所有项目都能用。用的时候会复制一份并填上那个项目的命令；在这里改，不影响已经在用的。</p>}
    {shipped && <p className="small">{current.description}。这是自带的，改了会另存成你自己的一份，原来的不变。</p>}
    {shipped && <p className="small">{outlineText(current)}</p>}
    {proposals.filter(x => (x.payload.proposal as PipelineProposal).base === current.id).map(card)}
    {changing ? <Asking sessionId={changing.session_id} />
      : <AssistBar key={`ask ${current.id}`} project={activeProject} request={{ definition: { id: current.id, draft: { ...shown, plan: shown.plan ?? [] } } }} disabled={broken.length ? '先改好代码里的问题' : null} placeholder="说一句要改什么，例如：开工前让 Claude 和 Codex 同时调研" onSent={() => void look()} />}
    {news && <div className="notice"><b>模板「{news.template}」更新了</b><PipelineChanges before={shown} after={news.draft} />
      <span className="row"><button type="button" className="btn tiny" onClick={() => { keep(current, { ...news.draft, name: shown.name }); void templateSeen(activeProject.id, current.id).then(look); }}>拿过来看看</button>
        <button type="button" className="btn tiny" onClick={() => void templateSeen(activeProject.id, current.id).then(look)}>不用</button></span></div>}
    <div aria-live="polite">{problems.length > 0 && <div className="notice err"><b>{broken.length ? '代码里还有问题' : tidied && !check(tidied).length ? '顺序要调整，保存时会自动理顺' : '还不能保存'}</b>
      {(mode === 'yaml' || broken.length ? problems : [...new Set(wrongIn(undefined).map(x => x.text))]).map(p => <span key={p}>{p}</span>)}
      {mode === 'blocks' && located.some(x => x.part) && <span>原因写在标红的步骤旁边。</span>}
      {tidied && <button type="button" className="btn tiny" onClick={() => keep(current, tidied)}>现在就理顺</button>}</div>}</div>
    {problems.length === 0 && <Cautions list={cautions} />}
    {mode === 'yaml' ? <YamlView key={`${keyOf(current)} ${fresh}`} shown={shown} onChange={draft => keep(current, draft)} onProblems={setBroken} help={`${PLAN_YAML_HELP}\n\n# lane 和 train 的其他写法\n${YAML_HELP}`} />
      : <div key={current.id}>
        <PlanColumn plan={shown.plan ?? []} onChange={plan => change({ plan })} problems={wrongIn('plan')} myBlocks={myBlocks} keepBlock={keepBlock} forgetBlock={forgetBlock} />
        <div className="pipe-cols">
          {(['lane', 'train'] as const).map(part => <BlockColumn key={part} column={part} blocks={shown[part]} onChange={blocks => change({ [part]: blocks })} ask={ask(part)}
            problems={wrongIn(part)} mine={commandBlocks} forgetBlock={forgetBlock} exclude={hasPlan ? ['discuss'] : []} />)}
        </div>
      </div>}
    {!template && <TrialPanel project={activeProject} draft={shown} extras={extras} onStarted={() => void look()} />}
    {!template && <Usage key={`usage-${current.id}`} pipeline={current} />}
  </div>;
}
