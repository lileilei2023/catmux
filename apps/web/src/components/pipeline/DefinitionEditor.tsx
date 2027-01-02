// A pipeline in three parts: before the split as blocks, every lane and the whole train as the two columns
// they always were. Only there while the server's test switch is on.

import { useCallback, useEffect, useState } from 'react';
import {
  STARTS, asTemplate, blockLabel, cellLabel, fillTemplate, followMerge, newPlanStep, pipelineCautions, researchGroup, startDefinition, turnOnBlock, validateDefinition,
  RESEARCH_ASKS, COMMAND_KEYS,
  type Definition, type DefinitionDraft, type MyBlock, type PipelineBlock, type PipelineProposal, type PlanCell, type PlanStep,
} from '@relay/shared';
import {
  deleteMyBlock, getPipelineExtras, getProjectDefinition, listDefinitions, listMyBlocks, saveDefinition, saveMyBlock, setProjectDefinition, type PipelineExtras,
} from '../../api/flowApi';
import { errorText } from '../../api/request';
import { useRelay } from '../../store/RelayContext';
import { formatWhen } from '../../utils/format';
import { PLAN_YAML_HELP, YAML_HELP } from '../../utils/pipeline-yaml';
import { Icon } from '../Icon';
import { AssistBar, Asking, ProposalCard } from '../PipelineAssist';
import { BlockColumn, YamlView } from '../PipelineEditor';
import { Cautions } from '../Stages';
import { PlanBoard } from './PlanBoard';

/** What is on screen and where it came from; kept over a visit to another page. */
interface Work {
  draft: DefinitionDraft;
  /** A start or a saved one. */
  from: string;
  /** The saved one it was opened from, and what that holds. */
  origin: { id: string; owner: string | null; name: string; content: string } | null;
  past: DefinitionDraft[];
}
const kept = new Map<string, Work>();

const contentOf = (d: DefinitionDraft) => JSON.stringify({ name: d.name, plan: d.plan, lane: d.lane, train: d.train });
const started = (from: 'research' | 'blank'): Work => ({ draft: startDefinition(from), from, origin: null, past: [] });
const opened = (d: Definition, past: DefinitionDraft[] = []): Work => {
  const draft: DefinitionDraft = { name: d.name, description: d.description, plan: d.plan, lane: d.lane, train: d.train };
  return { draft, from: d.id, origin: { id: d.id, owner: d.project_id, name: d.name, content: contentOf(draft) }, past };
};
const steps = (plan: PlanCell[]) => plan.flatMap(c => (c.kind === 'group' ? c.steps : [c]));

/** Several go by that name: which one is to be changed is for the user to say. */
interface Choice { what: '流水线' | '积木'; name: string; choices: Array<{ id: string; name: string; updated_at: number; text: string }>; pick: (id: string) => void; cancel: () => void }

export function DefinitionEditor() {
  const { activeProject, showToast, pipelinesVersion, needsYou, sessions, openPromptDialog } = useRelay();
  const projectId = activeProject?.id;
  const [list, setList] = useState<Definition[] | null>(null);
  const [blocks, setBlocks] = useState<MyBlock[]>([]);
  const [chosen, setChosen] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [work, setWork] = useState<Work | null>(null);
  const [mode, setMode] = useState<'blocks' | 'yaml'>('blocks');
  const [broken, setBroken] = useState<string[]>([]);
  const [fresh, setFresh] = useState(0);
  const [busy, setBusy] = useState(false);
  const [choice, setChoice] = useState<Choice | null>(null);
  const [extras, setExtras] = useState<PipelineExtras | null>(null);

  const load = useCallback(async () => {
    if (!projectId) return null;
    try {
      const [definitions, mine, id] = await Promise.all([listDefinitions(projectId), listMyBlocks(projectId), getProjectDefinition(projectId)]);
      setList(definitions); setBlocks(mine); setChosen(id); setError(null);
      return { definitions, id };
    } catch (err) { setError(errorText(err)); return null; }
  }, [projectId]);
  useEffect(() => {
    setList(null); setWork(null); setBroken([]);
    void load().then(x => {
      if (!x || !projectId) return;
      const mine = x.definitions.find(d => d.id === x.id);
      setWork(kept.get(projectId) ?? (mine ? opened(mine) : started('research')));
    });
  }, [load, projectId]);
  useEffect(() => { void load(); }, [pipelinesVersion, load]);
  const moods = sessions.filter(s => s.project_id === projectId).map(s => s.status[0]).join('');
  useEffect(() => { if (projectId) void getPipelineExtras(projectId).then(setExtras, () => {}); }, [projectId, pipelinesVersion, moods, needsYou.length]);
  useEffect(() => { if (projectId && work) kept.set(projectId, work); }, [projectId, work]);

  if (!activeProject) return <div className="empty-state"><h3>先添加一个项目</h3></div>;
  if (!list || !work) return error
    ? <div className="empty-state"><h3>读不到流水线</h3><p>{error}</p><button type="button" className="btn primary" onClick={() => void load()}>重试</button></div>
    : <p className="small row home-wait"><Icon name="LoaderCircle" size={15} className="spin" />正在读取…</p>;

  const { draft, origin, from } = work;
  const template = Boolean(origin && origin.owner === null);
  const dirty = !origin || contentOf(draft) !== origin.content || broken.length > 0;
  const problems = broken.length ? broken : validateDefinition(draft, template);
  const empty = steps(draft.plan).filter(x => x.on && x.kind === 'ask' && !x.prompt?.trim()).length;
  const { lintCmd, typecheckCmd, testCmd, releaseCmd } = activeProject.config;
  const cautions = pipelineCautions(draft, { hasChecks: [lintCmd, typecheckCmd, testCmd].some(x => x?.trim()), releaseCmd, branch: activeProject.default_base_branch || 'main' });
  const inUse = Boolean(origin && chosen === origin.id);

  const change = (next: DefinitionDraft) => setWork(w => w && { ...w, draft: followMerge(w.draft, next), past: [...w.past, w.draft].slice(-80) });
  const show = (next: Work) => { setWork(next); setBroken([]); setFresh(n => n + 1); };
  async function run(what: () => Promise<unknown>) {
    setBusy(true);
    try { await what(); } catch (err) { showToast(errorText(err)); } finally { setBusy(false); }
  }

  // ---- Saving ----

  /** By name; with several of that name the user picks which one, and nothing is changed until then. */
  function save(owner: string | null, body: DefinitionDraft, id?: string): Promise<Definition | null> {
    return saveDefinition(owner, body, id).then(async result => {
      if (result.saved) {
        showToast(result.created ? `已存为「${result.saved.name}」${owner === null ? '（我的模板）' : ''}` : `已更新「${result.saved.name}」，没有多出一份`);
        await load();
        return result.saved;
      }
      return new Promise<Definition | null>((done, fail) => setChoice({
        what: '流水线', name: body.name,
        choices: result.choices.map(x => ({ id: x.id, name: x.name, updated_at: x.updated_at, text: [...x.plan.map(cellLabel), ...x.lane.filter(b => b.on).map(blockLabel)].join(' → ') })),
        pick: picked => { setChoice(null); void save(owner, body, picked).then(done, fail); },
        cancel: () => { setChoice(null); done(null); },
      }));
    });
  }

  /** null after saying what keeps it from being saved. */
  function ready(asTemplateToo: boolean): DefinitionDraft | null {
    const name = draft.name.trim();
    const no = broken[0] ?? (!name ? '先给它起个名字' : STARTS.some(x => x.name === name) ? '换个名字，和自带起点重名了' : validateDefinition(draft, asTemplateToo)[0]);
    if (no) { showToast(`还不能保存：${no}`); return null; }
    return { ...draft, name };
  }

  /** Saves to this project; null when it was not. */
  async function store(): Promise<Definition | null> {
    // A template stays as it is; what is changed here is the project's own copy.
    const body = ready(template);
    if (!body) return null;
    const owner = template ? null : activeProject!.id;
    const saved = await save(owner, body, origin && origin.owner === owner && origin.name === body.name ? origin.id : undefined);
    if (saved) show(opened(saved, work!.past));
    return saved;
  }

  const share = () => run(async () => {
    const body = ready(true);
    if (!body) return;
    // Commands belong to one project; the steps and their order are what another one can use.
    const open = { ...body, ...asTemplate(body), plan: body.plan };
    const saved = await save(null, open, template && origin!.name === body.name ? origin!.id : undefined);
    if (saved && template) show(opened(saved, work.past));
  });

  const use = () => run(async () => {
    let wanted: Definition | null = null;
    if (template) {
      // A project works with its own copy, with its own commands filled in.
      const body = ready(true);
      if (!body) return;
      const commands = Object.fromEntries(COMMAND_KEYS.flatMap(k => (activeProject.config[k]?.trim() ? [[k, activeProject.config[k]!.trim()]] : [])));
      const own = list.filter(x => x.project_id === activeProject.id);
      const filled = fillTemplate(body, own.flatMap(x => [...x.lane, ...x.train]), commands);
      let name = body.name;
      for (let n = 2; own.some(x => x.name === name); n++) name = `${body.name} ${n}`;
      wanted = await save(activeProject.id, { ...body, ...filled.draft, plan: body.plan, name });
      if (wanted && filled.open.length) showToast(`${filled.open.map(x => `「${x}」`).join('、')}在这里还没有命令，先关着`);
    } else wanted = dirty ? await store() : list.find(x => x.id === origin!.id) ?? null;
    if (!wanted) return;
    await setProjectDefinition(activeProject.id, wanted.id);
    setChosen(wanted.id);
    show(opened(wanted, work.past));
    showToast(`本项目改用「${wanted.name}」`);
  });

  const back = () => run(async () => {
    await setProjectDefinition(activeProject.id, null);
    setChosen(null);
    showToast('本项目换回了原来的旧流水线');
  });

  async function keepBlock(name: string, block: PlanStep, id?: string): Promise<boolean> {
    try {
      // Blocks are for every project. One of that name in this project's own list is the one meant.
      const result = await saveMyBlock(name, block, id, id ? blocks.find(x => x.id === id)?.project_id ?? null : null);
      if (result.saved) {
        showToast(result.created ? `已放进「我的积木」：${name}` : `已更新「我的积木」里的「${name}」，没有多出一份`);
        await load();
        return true;
      }
      return await new Promise<boolean>(done => setChoice({
        what: '积木', name,
        choices: result.choices.map(x => ({ id: x.id, name: x.name, updated_at: x.updated_at, text: x.block.prompt ?? '' })),
        pick: picked => { setChoice(null); void keepBlock(name, block, picked).then(done); },
        cancel: () => { setChoice(null); done(false); },
      }));
    } catch (err) { showToast(errorText(err)); return false; }
  }
  const forget = (block: MyBlock) => openPromptDialog({
    mode: 'confirm', danger: true, title: `从积木箱删掉「${block.name}」？`, confirmLabel: '删除', description: '已经放进流水线的不受影响。',
    onConfirm: () => run(async () => { await deleteMyBlock(block.id); await load(); }),
  });

  // ---- The sentence most people stop at ----

  const asks = draft.plan.filter(c => c.kind === 'group' || c.kind === 'ask');
  const research = !asks.length ? 'none' : asks.length === 1 && asks[0].kind === 'ask' ? 'one' : 'both';
  const develop = draft.lane.find(b => b.kind === 'develop');
  const gate = draft.train.some(b => b.kind === 'confirm' && b.on) ? 'always' : 'never';
  function setResearch(value: string) {
    let plan: PlanCell[] = draft.plan.filter(c => c.kind !== 'group' && c.kind !== 'ask');
    if (value === 'one') plan = [{ ...newPlanStep('ask'), ...RESEARCH_ASKS[0] }, ...plan];
    if (value === 'both') plan = [researchGroup(), ...plan];
    if (value !== 'none' && !plan.some(c => c.kind === 'split')) plan = [...plan, newPlanStep('split')];
    change({ ...draft, plan });
  }
  const pickOne = (label: string, value: string, options: Array<[string, string]>, set: (v: string) => void) =>
    <select aria-label={label} value={value} disabled={broken.length > 0} onChange={e => set(e.target.value)}>{options.map(([v, t]) => <option key={v} value={v}>{t}</option>)}</select>;

  const own = list.filter(x => x.project_id === activeProject.id);
  const templates = list.filter(x => x.project_id === null);
  const starting = (key: string, name: string, hint: string, pick: () => void) => <button key={key} type="button" aria-pressed={key === from} onClick={pick}>
    <span className="cut">{name}</span><span className="small cut">{hint}</span>{chosen === key && <span className="tag green">在用</span>}</button>;
  const saved = (x: Definition) => starting(x.id, x.name,
    list.filter(y => y.name === x.name && y.project_id === x.project_id).length > 1 ? formatWhen(x.updated_at) : x.project_id ? '本项目' : '我的模板', () => show(opened(x)));

  const proposals = needsYou.filter(x => x.status === 'pending' && x.payload.reason === 'pipeline_ready' && x.payload.projectId === projectId
    && (x.payload.proposal as PipelineProposal).definition);
  const asking = extras?.asking.find(x => x.base === `definition:${origin?.id ?? ''}`);
  const column = (key: 'lane' | 'train') => <div data-seg={key}><BlockColumn column={key} blocks={draft[key]} exclude={['discuss']}
    onChange={(next: PipelineBlock[]) => change({ ...draft, [key]: next })} ask={() => null} /></div>;

  return <div className="pipelines pb-editor">
    <div className="pb-starts" role="group" aria-label="从哪里开始">
      {STARTS.map(x => starting(x.id, x.name, x.hint, () => show(started(x.id))))}
      {own.map(saved)}{templates.map(saved)}
    </div>
    {error && <div className="notice err">没能刷新：{error}</div>}
    <div className="row wrap pipe-head">
      <input type="text" value={draft.name} aria-label="流水线名称" maxLength={80} disabled={broken.length > 0} onChange={e => change({ ...draft, name: e.target.value })} />
      <div className="segment" role="group" aria-label="怎么编辑">
        <button type="button" aria-pressed={mode === 'blocks'} onClick={() => { setMode('blocks'); setBroken([]); }}>积木</button>
        <button type="button" aria-pressed={mode === 'yaml'} onClick={() => { setMode('yaml'); setBroken([]); }}>代码</button>
      </div>
      <span className="row push wrap">
        <button type="button" className="btn" disabled={!work.past.length} onClick={() => show({ ...work, draft: work.past.at(-1)!, past: work.past.slice(0, -1) })}>撤销</button>
        <button type="button" className="btn" onClick={() => {
          const now = list.find(x => x.id === from);
          show({ ...(now ? opened(now) : started(from === 'blank' ? 'blank' : 'research')), past: [...work.past, draft] });
        }}>重来</button>
        <button type="button" className="btn" disabled={busy} onClick={() => void share()}>存为我的模板</button>
        {!inUse && <button type="button" className="btn" disabled={busy} onClick={() => void use()}>{dirty && !template ? '保存并用在本项目' : '用在本项目'}</button>}
        {chosen && <button type="button" className="btn" disabled={busy} onClick={() => void back()}>换回旧流水线</button>}
        {!template && <button type="button" className="btn primary" disabled={busy || !dirty} onClick={() => void run(store)}>{busy ? '保存中…' : '保存'}</button>}
      </span>
    </div>
    {template && <p className="small">我的模板，所有项目都能用。用的时候会复制一份并填上那个项目的命令。</p>}
    <p className="pb-say">开工前{pickOne('开工前', research, [['none', '不调研'], ['one', '让 Claude 先调研'], ['both', '让 Claude 和 Codex 同时调研']], setResearch)}，
      由{pickOne('谁来写', develop?.agent ?? 'same', [['same', '当前对话'], ['claude', 'Claude'], ['codex', 'Codex']],
        v => change({ ...draft, lane: draft.lane.map(b => (b.kind === 'develop' ? { ...b, agent: v as PipelineBlock['agent'] } : b)) }))}来写，
      上线前{pickOne('上线前', gate, [['always', '每次都问我'], ['never', '不问我，直接上线']],
        v => change({ ...draft, train: v === 'always' ? turnOnBlock('train', draft.train, 'confirm') : draft.train.filter(b => b.kind !== 'confirm') }))}。</p>
    {proposals.map(need => <section key={need.id} className="card pipe-proposal"><b>{need.title}</b>
      <ProposalCard need={need} onDone={id => { void load().then(x => { const made = x?.definitions.find(d => d.id === id); if (made) show(opened(made, [...work.past, draft])); }); }} /></section>)}
    {asking ? <Asking sessionId={asking.session_id} />
      : <AssistBar key={`ask ${from}`} project={activeProject} request={{ definition: { id: origin?.id, draft } }} disabled={broken.length ? '先改好代码里的问题' : null}
        placeholder="说一句想要什么，例如：开工前让 Claude 和 Codex 同时调研" />}
    <div aria-live="polite">
      {empty > 0 && !broken.length && <p className="small orange">还有 {empty} 块没写内容，黄边的点开填上。</p>}
      {problems.length > 0 && <div className="notice err"><b>{broken.length ? '代码里还有问题' : '还不能保存'}</b>{problems.map(p => <span key={p}>{p}</span>)}</div>}
    </div>
    {problems.length === 0 && <Cautions list={cautions} />}
    {mode === 'yaml'
      ? <YamlView key={`${from} ${fresh}`} shown={draft} onChange={next => change(next as DefinitionDraft)} onProblems={setBroken} help={`${PLAN_YAML_HELP}\n\n# lane 和 train 的其他写法\n${YAML_HELP}`} />
      : <PlanBoard key={from} draft={draft} change={change} myBlocks={blocks} keepBlock={keepBlock} forgetBlock={forget}
        lanes={<div className="pipe-cols">{column('lane')}{column('train')}</div>} />}
    {choice && <div className="overlay pb-over" onMouseDown={e => { if (e.target === e.currentTarget) choice.cancel(); }}>
      <div className="modal pb-choose" role="dialog" aria-modal="true" aria-label="更新哪一条" onKeyDown={e => { if (e.key === 'Escape') choice.cancel(); }}>
        <h3>已经有 {choice.choices.length} 个叫「{choice.name}」的{choice.what}</h3>
        <p className="small">选一个来更新，其他的不动。</p>
        <ul className="plainlist">{choice.choices.map((x, i) => <li key={x.id} className="row">
          <span className="grow"><b>{x.name}</b><span className="small">改于 {formatWhen(x.updated_at)} · {x.text}</span></span>
          <button type="button" className="btn tiny" autoFocus={i === 0} onClick={() => choice.pick(x.id)}>更新这一条</button></li>)}</ul>
        <button type="button" className="btn" onClick={choice.cancel}>先不存，换个名字</button>
      </div></div>}
  </div>;
}
