import { useEffect, useState } from 'react';
import { outline, type Pipeline } from '@relay/shared';
import { listPipelines, switchLanePipeline } from '../api/flowApi';
import { errorText } from '../api/request';
import { useRelay } from '../store/RelayContext';
import { offeredPipelines, pipelineInUse } from '../utils/pipeline-in-use';
import { Icon } from './Icon';
import { Overlay } from './ItemDetail';

/** The lane stopped because its pipeline does not allow this work, in the words it used. */
export const wantsOtherPipeline = (detail: string | null): boolean => /(改走|改用|换成?|换一?条)[^，。；\n]{0,8}(流水线|日常|严谨|严格)|本(线程|流水线)只(准|允许|能|改)/.test(detail ?? '');

/** Sends stopped lanes on by another pipeline, from developing. */
export function SwitchPipeline({ taskIds, projectId, currentId, primary, live, onDone }: { taskIds: string[]; projectId: string; currentId: string | null; primary: boolean; /** Still at work; the value is the name it has now. */ live?: string; onDone: () => void }) {
  const [open, setOpen] = useState(false);
  return <>
    {live ? <button type="button" className="textbtn" title="太慢或不合适就换一条，正在做的不受影响" onClick={() => setOpen(true)}>{live}，换一条</button>
    : <button type="button" className={`btn ${primary ? 'primary' : ''}`} onClick={() => setOpen(true)}><Icon name="Workflow" size={13} />换流水线重做</button>}
    {open && <Dialog taskIds={taskIds} projectId={projectId} currentId={currentId} live={Boolean(live)} onClose={() => setOpen(false)} onDone={onDone} />}
  </>;
}

const steps = (p: Pipeline) => outline(p).map(x => x.label).join(' → ');

function Dialog({ taskIds, projectId, currentId, live, onClose, onDone }: { taskIds: string[]; projectId: string; currentId: string | null; live: boolean; onClose: () => void; onDone: () => void }) {
  const { projects, updateProject, showToast } = useRelay();
  const project = projects.find(p => p.id === projectId);
  const [list, setList] = useState<Pipeline[] | null>(null);
  const inUse = project && list ? pipelineInUse(list, project)?.id : undefined;
  const current = currentId ?? inUse;
  const [chosen, setChosen] = useState('');
  const [always, setAlways] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sent, setSent] = useState<string[]>([]);
  useEffect(() => { listPipelines(projectId).then(setList, err => setError(errorText(err))); }, [projectId]);
  const choices = offeredPipelines(list ?? [], inUse).filter(p => p.id !== current && p.lane.some(b => b.on && b.kind === 'develop'));

  async function run() {
    setBusy(true); setError(null);
    const branches: string[] = []; const done = [...sent];
    try {
      for (const id of taskIds) if (!done.includes(id)) { branches.push(...(await switchLanePipeline(id, chosen)).earlier); done.push(id); setSent([...done]); }
      if (always) await updateProject(projectId, { pipeline_id: chosen });
      showToast(branches.length ? '已换流水线。找到以前写好的代码，会先拿来用' : live ? '已换流水线，后面按新的步骤走' : '已换流水线，从开发重新走');
      onClose();
    } catch (err) { setError(errorText(err)); } finally { setBusy(false); onDone(); }
  }
  return <Overlay title={live ? '换一条流水线' : '换流水线重做'} onClose={() => { if (!busy) onClose(); }}>
    <form onSubmit={e => { e.preventDefault(); void run(); }}>
      <p className="small">{live ? '正在做的不会停，只换后面的步骤。' : '从「开发」重新走，工作树里已有的改动会留着。以前在别的分支上写过这些需求，也会先拿来用。'}</p>
      {!list && !error && <p className="small row"><Icon name="LoaderCircle" size={14} className="spin" />正在读取…</p>}
      {list && <p className="small">本项目在用「{list.find(p => p.id === inUse)?.name}」。</p>}
      <div className="pipeline-choices">{choices.map(p => <label key={p.id} className="option"><input type="radio" name="pipeline" checked={chosen === p.id} disabled={busy || sent.length > 0} onChange={() => setChosen(p.id)} />
        <span title={steps(p)}>{p.name}{p.id === inUse && '（本项目在用）'}<small>{p.description || steps(p)}</small><small>{outline(p).length} 步</small></span></label>)}</div>
      {list && !choices.length && <p className="small">没有别的流水线可选，先到设置里建一条。</p>}
      {chosen && chosen !== inUse && <label className="option"><input type="checkbox" checked={always} disabled={busy} onChange={e => setAlways(e.target.checked)} />
        <span>以后这个项目都用它<small>不勾就只换这一次</small></span></label>}
      {error && <div className="notice err" role="alert">{error}</div>}
      <div className="actions"><button type="button" className="btn" disabled={busy} onClick={onClose}>取消</button>
        <button type="submit" className="btn primary" disabled={busy || !chosen}>{busy ? '正在换…' : live ? '换过去' : '换过去，开始做'}</button></div>
    </form>
  </Overlay>;
}
