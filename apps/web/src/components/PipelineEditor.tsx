import { useCallback, useEffect, useRef, useState, type DragEvent } from 'react';
import { BLOCK_INFO, blockLabel, pipelineCautions, pipelineIdForTemplate, validatePipeline, type Pipeline, type PipelineBlock, type PipelineDraft, type PipelineUsage } from '@relay/shared';
import { createPipeline, deletePipeline, getPipelineUsage, listPipelines, savePipeline } from '../api/flowApi';
import { errorText } from '../api/request';
import { useRelay } from '../store/RelayContext';
import { COLUMN_KINDS, addBlock, canAdd, moveBlock, type Column } from '../utils/pipeline';
import { Icon } from './Icon';
import { formatWhen } from '../utils/format';
import { Cautions, Stages } from './Stages';

const COLUMN_TEXT: Record<Column, { title: string; hint: string }> = {
  lane: { title: '每条 lane', hint: '每组需求各走一遍' },
  train: { title: '整趟班车', hint: '全部上车后走一遍' },
};

const draftOf = (p: Pipeline): PipelineDraft => ({ name: p.name, description: p.description, lane: p.lane, train: p.train });

/** What a block is set to, for its closed state. */
function summary(b: PipelineBlock): string {
  const agent = b.agent && { same: '当前对话', claude: 'Claude', codex: 'Codex' }[b.agent];
  return [
    b.kind === 'develop' || b.kind === 'review' ? agent : null,
    b.command, b.labels?.length ? `标签 ${b.labels.join('、')}` : null,
  ].filter(Boolean).join(' · ') || BLOCK_INFO[b.kind].hint;
}

function BlockSettings({ block, column, change }: { block: PipelineBlock; column: Column; change: (patch: Partial<PipelineBlock>) => void }) {
  const command = (label: string, placeholder: string) => <label className="field">{label}
    <input type="text" className="mono" value={block.command ?? ''} placeholder={placeholder} spellCheck={false}
      onChange={e => change({ command: e.target.value || undefined })} /></label>;
  const agent = (label: string) => <label className="field">{label}
    <select value={block.agent ?? 'same'} onChange={e => change({ agent: e.target.value as PipelineBlock['agent'] })}>
      <option value="same">当前对话（不多开会话）</option><option value="claude">Claude</option><option value="codex">Codex</option>
    </select></label>;
  const onFail = <label className="field">没通过时
    <select value={block.onFail ?? 'stop'} onChange={e => change({ onFail: e.target.value as PipelineBlock['onFail'] })}>
      <option value="fix_once">发回对话修一次（会花 token）</option><option value="stop">直接停下来叫我</option>
    </select></label>;
  switch (block.kind) {
    case 'prepare': return command('安装命令', '不填就用项目设置里的');
    case 'develop': return agent('谁来做');
    case 'check': return <>{command('额外的检查命令', '项目设置里的检查总会跑，这里可以再加一条')}{onFail}</>;
    case 'review': return <>{agent('谁来看')}{onFail}</>;
    case 'open_pr': return <label className="field">GitHub 标签
      <input type="text" defaultValue={block.labels?.join(', ') ?? ''} placeholder="用逗号分开，可以不填"
        onBlur={e => { const labels = e.target.value.split(/[,，]/).map(x => x.trim()).filter(Boolean); change({ labels: labels.length ? labels : undefined }); }} /></label>;
    case 'merge': return onFail;
    case 'release': return command('发布命令', '不填就用项目设置里的');
    case 'custom': return <>
      <label className="field">名称
        <input type="text" value={block.name ?? ''} placeholder="例如：端到端测试" maxLength={40} autoFocus={!block.name} onChange={e => change({ name: e.target.value })} /></label>
      {command('命令', column === 'lane' ? '在这条 lane 的工作树里跑，例如 npm run e2e' : '在整趟车的代码里跑，例如 npm run e2e')}
      {onFail}
      <p className="small">退出码为 0 才算通过。命令改动的文件不会提交；断线或 Relay 重启不影响它，最长跑 2 小时。</p></>;
    case 'confirm': return null;
  }
}

function BlockColumn({ column, blocks, readOnly, onChange }: {
  column: Column; blocks: PipelineBlock[]; readOnly: boolean; onChange: (blocks: PipelineBlock[]) => void;
}) {
  const [open, setOpen] = useState<number | null>(null);
  const [adding, setAdding] = useState(false);
  const [drag, setDrag] = useState<number | null>(null);
  const [over, setOver] = useState<number | null>(null);
  const [said, setSaid] = useState('');
  const list = useRef<HTMLOListElement>(null);
  const label = blockLabel;

  function move(from: number, to: number, focus?: 'up' | 'down') {
    const next = moveBlock(blocks, from, to);
    if (next === blocks) return;
    onChange(next);
    setOpen(null);
    setSaid(`${label(blocks[from])}移到第 ${to + 1} 位`);
    // Keep the pressed button under the finger, so it can be pressed again.
    if (focus) window.requestAnimationFrame(() => {
      const row = list.current?.children[to];
      const button = row?.querySelector<HTMLButtonElement>(`[data-move="${focus}"]:not(:disabled)`) ?? row?.querySelector<HTMLButtonElement>('[data-move]:not(:disabled)');
      button?.focus();
    });
  }
  const onDragOver = (e: DragEvent, i: number) => {
    if (drag === null) return;
    e.preventDefault();
    const box = e.currentTarget.getBoundingClientRect();
    setOver(e.clientY > box.top + box.height / 2 ? i + 1 : i);
  };
  const drop = (e: DragEvent) => {
    e.preventDefault();
    if (drag !== null && over !== null) move(drag, over > drag ? over - 1 : over);
    setDrag(null);
    setOver(null);
  };
  const addable = COLUMN_KINDS[column].filter(kind => canAdd(column, blocks, kind));

  return <section className="pipe-col" aria-label={COLUMN_TEXT[column].title}>
    <h3>{COLUMN_TEXT[column].title}<span>{COLUMN_TEXT[column].hint}</span></h3>
    <ol ref={list} onDrop={drop} onDragOver={e => { if (drag !== null) e.preventDefault(); }}>
      {blocks.map((block, i) => {
        const info = { ...BLOCK_INFO[block.kind], label: label(block) };
        const patch = (change: Partial<PipelineBlock>) => onChange(blocks.map((b, j) => (j === i ? { ...b, ...change } : b)));
        return <li key={i} className={`pipe-block ${block.on ? '' : 'is-off'} ${drag === i ? 'is-dragged' : ''} ${over === i && drag !== null ? 'drop-before' : ''} ${over === i + 1 && i === blocks.length - 1 && drag !== null ? 'drop-after' : ''}`}
          onDragOver={e => onDragOver(e, i)}>
          <div className="row">
            {!readOnly && <span className="grip" draggable aria-hidden="true" title="拖动排序"
              onDragStart={e => {
                setDrag(i);
                e.dataTransfer.effectAllowed = 'move';
                e.dataTransfer.setData('text/plain', label(block));
                const card = e.currentTarget.closest('li');
                if (card) e.dataTransfer.setDragImage(card, 12, 16);
              }}
              onDragEnd={() => { setDrag(null); setOver(null); }}>⠿</span>}
            <button type="button" className="pipe-main" disabled={readOnly} aria-expanded={readOnly ? undefined : open === i}
              onClick={() => setOpen(open === i ? null : i)}>
              <span className="pipe-name"><b>{info.label}</b>
                {info.tokens !== 'no' && <span className="tag orange">{info.tokens === 'yes' ? '花 token' : '冲突时花 token'}</span>}</span>
              <span className="pipe-sum">{summary(block)}</span>
            </button>
            {!readOnly && <>
              <button type="button" className="icon" data-move="up" aria-label={`上移${info.label}`} disabled={i === 0} onClick={() => move(i, i - 1, 'up')}><Icon name="ArrowUp" size={14} /></button>
              <button type="button" className="icon" data-move="down" aria-label={`下移${info.label}`} disabled={i === blocks.length - 1} onClick={() => move(i, i + 1, 'down')}><Icon name="ArrowDown" size={14} /></button>
              <input type="checkbox" role="switch" className="switch" checked={block.on} aria-label={`启用${info.label}`} onChange={e => patch({ on: e.target.checked })} />
            </>}
          </div>
          {!readOnly && open === i && <div className="pipe-settings">
            <BlockSettings block={block} column={column} change={patch} />
            <button type="button" className="textbtn red" onClick={() => { onChange(blocks.filter((_, j) => j !== i)); setOpen(null); }}>删掉这块</button>
          </div>}
        </li>;
      })}
      {!blocks.length && <li className="small pipe-none">没有步骤</li>}
    </ol>
    {!readOnly && addable.length > 0 && (adding
      ? <div className="row wrap pipe-add">{addable.map(kind => <button key={kind} type="button" className="prompt-chip" title={BLOCK_INFO[kind].hint}
          onClick={() => {
            const next = addBlock(column, blocks, kind);
            onChange(next);
            setAdding(false);
            // A step of one's own says nothing until it has a name and a command.
            setOpen(kind === 'custom' ? next.findIndex(b => b.kind === 'custom' && !blocks.includes(b)) : null);
          }}>{BLOCK_INFO[kind].label}</button>)}
          <button type="button" className="textbtn" onClick={() => setAdding(false)}>取消</button></div>
      : <button type="button" className="textbtn" onClick={() => setAdding(true)}><Icon name="Plus" size={13} />加一块</button>)}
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

/** Pick, copy and rearrange the steps every requirement goes through. */
export function PipelineEditor() {
  const { activeProject, updateProject, openPromptDialog, showToast, pipelinesVersion } = useRelay();
  const projectId = activeProject?.id;
  const [list, setList] = useState<Pipeline[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [draft, setDraft] = useState<PipelineDraft | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    if (!projectId) return;
    try { setList(await listPipelines(projectId)); setError(null); } catch (err) { setError(errorText(err)); }
  }, [projectId]);
  useEffect(() => { setList(null); setSelectedId(null); setDraft(null); }, [projectId]);
  useEffect(() => { void load(); }, [load, pipelinesVersion]);

  if (!activeProject) return <div className="empty-state"><h3>先添加一个项目</h3></div>;
  if (!list) return error
    ? <div className="empty-state"><h3>读不到流水线</h3><p>{error}</p><button type="button" className="btn primary" onClick={() => void load()}>重试</button></div>
    : <p className="small row home-wait"><Icon name="LoaderCircle" size={15} className="spin" />正在读取…</p>;

  const usedId = list.some(p => p.id === activeProject.pipeline_id) ? activeProject.pipeline_id! : pipelineIdForTemplate(activeProject.workflow_template);
  const current = list.find(p => p.id === selectedId) ?? list.find(p => p.id === usedId) ?? list[0];
  if (!current) return <div className="empty-state"><h3>没有流水线</h3></div>;
  const readOnly = current.project_id === null;
  const shown = draft ?? draftOf(current);
  const dirty = draft !== null && JSON.stringify(draft) !== JSON.stringify(draftOf(current));
  const problems = readOnly ? [] : validatePipeline(shown);
  const { lintCmd, typecheckCmd, testCmd, releaseCmd } = activeProject.config;
  const cautions = pipelineCautions(shown, {
    hasChecks: [lintCmd, typecheckCmd, testCmd].some(x => x?.trim()), releaseCmd, branch: activeProject.default_base_branch || 'main',
  });

  const change = (patch: Partial<PipelineDraft>) => setDraft({ ...shown, ...patch });
  function pick(id: string) {
    if (id === current!.id) return;
    const go = () => { setDraft(null); setSelectedId(id); };
    if (!dirty) return go();
    openPromptDialog({ mode: 'confirm', danger: true, title: '放弃没保存的修改？', confirmLabel: '放弃', onConfirm: go });
  }
  async function run(work: () => Promise<unknown>) {
    setBusy(true);
    try { await work(); } catch (err) { showToast(errorText(err)); } finally { setBusy(false); }
  }
  const copy = () => run(async () => {
    const names = new Set(list!.map(p => p.name));
    let name = `${current!.name}（我的）`;
    for (let n = 2; names.has(name); n++) name = `${current!.name}（我的 ${n}）`;
    const made = await createPipeline(activeProject!.id, { ...draftOf(current!), name });
    await load();
    setDraft(null);
    setSelectedId(made.id);
  });
  const save = () => run(async () => {
    await savePipeline(current!.id, { ...shown, name: shown.name.trim() });
    await load();
    setDraft(null);
    showToast('已保存');
  });
  const remove = () => openPromptDialog({
    mode: 'confirm', danger: true, title: `删除「${current!.name}」？`, confirmLabel: '删除',
    description: usedId === current!.id ? '本项目正在用它，删除后改回自带的流水线。' : undefined,
    onConfirm: () => run(async () => { await deletePipeline(current!.id); setDraft(null); setSelectedId(null); await load(); }),
  });

  return <div className="pipelines">
    <div className="pipe-list" role="group" aria-label="流水线">
      {list.map(p => <button key={p.id} type="button" aria-pressed={p.id === current.id} onClick={() => pick(p.id)}>
        <span className="cut">{p.name}</span>{p.id === usedId && <span className="tag green">在用</span>}</button>)}
    </div>
    {error && <div className="notice err">没能刷新：{error}</div>}
    <div className="row wrap pipe-head">
      {readOnly ? <b>{current.name}</b>
        : <input type="text" value={shown.name} aria-label="流水线名称" onChange={e => change({ name: e.target.value })} />}
      <span className="row push">
        {usedId !== current.id && <button type="button" className="btn" disabled={busy || dirty} title={dirty ? '先保存修改' : undefined}
          onClick={() => void run(() => updateProject(activeProject.id, { pipeline_id: current.id }))}>用在本项目</button>}
        {readOnly ? <button type="button" className="btn primary" disabled={busy} onClick={() => void copy()}>复制后修改</button> : <>
          <button type="button" className="btn danger" disabled={busy} onClick={remove}>删除</button>
          {dirty && <button type="button" className="btn" disabled={busy} onClick={() => setDraft(null)}>还原</button>}
          <button type="button" className="btn primary" disabled={busy || !dirty || problems.length > 0} onClick={() => void save()}>{busy ? '保存中…' : '保存'}</button>
        </>}
      </span>
    </div>
    {readOnly && <p className="small">{current.description}。自带的不能直接改，复制一份就可以。</p>}
    <div aria-live="polite">{problems.length > 0 && <div className="notice err"><b>还不能保存</b>{problems.map(p => <span key={p}>{p}</span>)}</div>}</div>
    {problems.length === 0 && <Cautions list={cautions} />}
    <div className="pipe-cols" key={current.id}>
      <BlockColumn column="lane" blocks={shown.lane} readOnly={readOnly} onChange={lane => change({ lane })} />
      <BlockColumn column="train" blocks={shown.train} readOnly={readOnly} onChange={train => change({ train })} />
    </div>
    <Usage key={`usage-${current.id}`} pipeline={current} />
  </div>;
}
