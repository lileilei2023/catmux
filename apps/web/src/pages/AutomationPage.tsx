import { useCallback, useEffect, useState, type FormEvent } from 'react';
import type { MissedPolicy, Schedule, Task } from '@relay/shared';
import { listTasks, queueForSchedule } from '../api/flowApi';
import { errorText } from '../api/request';
import { createSchedule, deleteSchedule, dryRunSchedule, listSchedules, runScheduleNow, updateSchedule } from '../api/scheduleApi';
import { Departures } from '../components/Departures';
import { Icon } from '../components/Icon';
import { useRelay } from '../store/RelayContext';
import { formatWhen } from '../utils/format';

const PRESETS: Array<{ label: string; expr: string }> = [
  { label: '工作日 09:30', expr: '30 9 * * 1-5' },
  { label: '每晚 22:00', expr: '0 22 * * *' },
  { label: '每周五 18:00', expr: '0 18 * * 5' },
  { label: '每 2 小时', expr: '0 */2 * * *' },
];
const when = (expr: string) => PRESETS.find(p => p.expr === expr.trim())?.label ?? expr;

/** Waiting for a schedule: marked for the API key, and everything it depends on is finished. */
const waiting = (tasks: Task[]) => tasks.filter(t => t.runner_mode === 'api_sdk' && !t.session_id && t.status === 'ready' && !t.context?.remoteHostId
  && t.depends_on.every(id => tasks.some(dep => dep.id === id && (dep.status === 'done' || dep.status === 'boarded'))));

/** Schedules that pick up queued work while nobody is there. Needs an API key: a subscription may not run unattended. */
export function AutomationPage() {
  const { activeProject: project, health, flowVersion, openPromptDialog, openSettings, showToast, setProjectModalOpen } = useRelay();
  const [schedules, setSchedules] = useState<Schedule[] | null>(null);
  const [queue, setQueue] = useState<Task[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [editing, setEditing] = useState<Schedule | 'new' | null>(null);
  const [title, setTitle] = useState('');

  const projectId = project?.id;
  const local = project && !project.remote_host_id;
  const ready = Boolean(health?.runners.find(r => r.mode === 'api_sdk')?.available);

  const load = useCallback(async () => {
    if (!projectId) return;
    try {
      const [list, tasks] = await Promise.all([listSchedules(projectId), listTasks(projectId)]);
      setSchedules(list);
      setQueue(waiting(tasks));
      setError(null);
    } catch (err) { setError(errorText(err)); }
  }, [projectId]);
  useEffect(() => { setSchedules(null); setQueue([]); }, [projectId]);
  useEffect(() => {
    const timer = window.setTimeout(() => void load(), flowVersion ? 300 : 0);
    return () => window.clearTimeout(timer);
  }, [load, flowVersion]);

  async function act(schedule: Schedule, work: () => Promise<string | void>) {
    setBusyId(schedule.id);
    try { const said = await work(); if (said) showToast(said); await load(); } catch (err) { showToast(errorText(err)); } finally { setBusyId(null); }
  }
  const preview = (s: Schedule) => act(s, async () => {
    const res = await dryRunSchedule(s.id);
    const titles = res.wouldRunTaskIds.map(id => queue.find(t => t.id === id)?.title ?? id);
    openPromptDialog({ mode: 'confirm', title: `「${s.name}」现在会做什么`, confirmLabel: '知道了', onConfirm: () => {},
      description: res.blockedReason ?? (titles.length ? `会开始 ${titles.length} 项：${titles.join('、')}` : '没有排着的事，不会开始任何东西。') });
  });
  async function enqueue(e: FormEvent) {
    e.preventDefault();
    if (!title.trim() || !projectId) return;
    try { await queueForSchedule(projectId, title.trim()); setTitle(''); await load(); } catch (err) { showToast(errorText(err)); }
  }

  if (!project) return <section className="page"><div className="pageinner narrow"><div className="empty-state"><h3>先添加一个项目</h3>
    <button type="button" className="btn primary" onClick={() => setProjectModalOpen(true)}>添加项目</button></div></div></section>;

  return <section className="page"><div className="pageinner narrow">
    <Departures key={project.id} project={project} />
    <h3 className="part-title">定时开始</h3>
    <div className="row home-head">
      <p className="small grow">到点自动做排好的事，做完只留下代码或 PR，不会自己发布。</p>
      <button type="button" className="btn primary" disabled={!local} onClick={() => setEditing('new')}><Icon name="Plus" size={14} />新建计划</button>
    </div>
    {!local ? <div className="notice">定时开始只能用在本机的项目上，「{project.name}」在远程机器上。定时发车不受影响。</div>
      : !ready && <div className="notice row wrap"><span className="grow">无人值守要用 API Key，现在没有配置，计划不会自己运行。订阅账号只能由你手动开对话。</span>
        <button type="button" className="btn tiny" onClick={() => openSettings('runners')}>查看</button></div>}
    {error && <div className="notice err row"><span className="grow">读取失败：{error}</span><button type="button" className="btn tiny" onClick={() => void load()}>重试</button></div>}
    {!schedules && !error && <p className="small row home-wait"><Icon name="LoaderCircle" size={15} className="spin" />正在读取…</p>}

    {schedules && <section className="home-section"><h3>计划<span>{schedules.length}</span></h3>
      {schedules.map(s => {
        const busy = busyId === s.id;
        return <article key={s.id} className="box schedule" aria-label={s.name}>
          <div className="row">
            <div className="grow"><b className="cut">{s.name}</b>
              <small className="cut">{when(s.cron_expr)}，每次最多 {s.max_tasks_run} 项{s.auto_draft_pr ? '，做完开 PR' : ''}
                {s.enabled && s.next_run_at ? `，下次 ${formatWhen(s.next_run_at)}` : ''}{s.last_run_at ? `，上次 ${formatWhen(s.last_run_at)}` : ''}</small></div>
            <input type="checkbox" role="switch" className="switch" checked={s.enabled} aria-label={`启用「${s.name}」`} disabled={busy || (!s.enabled && !ready)}
              onChange={() => void act(s, async () => { await updateSchedule(s.id, { enabled: !s.enabled }); })} />
          </div>
          <div className="row wrap">
            <button type="button" className="btn tiny" disabled={busy || !ready} onClick={() => void act(s, async () => {
              const res = await runScheduleNow(s.id);
              return res.message ?? (res.startedTaskIds?.length ? `开始了 ${res.startedTaskIds.length} 项` : '没有排着的事');
            })}>现在跑一次</button>
            <button type="button" className="btn tiny" disabled={busy} onClick={() => void preview(s)}>看看会做什么</button>
            <button type="button" className="btn tiny" disabled={busy} onClick={() => setEditing(s)}>编辑</button>
            <button type="button" className="btn tiny danger" disabled={busy} onClick={() => openPromptDialog({
              mode: 'confirm', danger: true, title: `删除计划「${s.name}」？`, confirmLabel: '删除',
              onConfirm: () => act(s, async () => { await deleteSchedule(s.id); }) })}>删除</button>
          </div>
        </article>;
      })}
      {!schedules.length && <p className="small">还没有计划。</p>}
    </section>}

    {local && schedules && <section className="home-section"><h3>排着的事<span>{queue.length}</span></h3>
      {queue.map(t => <div key={t.id} className="item-row is-static"><Icon name="Clock3" size={16} className="dim" />
        <span className="item-main"><span className="item-title">{t.title}</span></span></div>)}
      <form className="intake-box" onSubmit={e => void enqueue(e)}>
        <input type="text" value={title} onChange={e => setTitle(e.target.value)} aria-label="排一件事给自动化" placeholder="排一件事，下次计划运行时做" />
        <button type="submit" className="btn" disabled={!title.trim()}>排进去</button>
      </form>
    </section>}
    {editing && <ScheduleForm projectId={project.id} initial={editing === 'new' ? null : editing} canEnable={ready}
      onClose={() => setEditing(null)} onSaved={() => { setEditing(null); void load(); }} />}
  </div></section>;
}

function ScheduleForm({ projectId, initial, canEnable, onSaved, onClose }: {
  projectId: string; initial: Schedule | null; canEnable: boolean; onSaved: () => void; onClose: () => void;
}) {
  const [name, setName] = useState(initial?.name ?? '');
  const [cron, setCron] = useState(initial?.cron_expr ?? PRESETS[0].expr);
  const [timezone, setTimezone] = useState(initial?.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone);
  const [missed, setMissed] = useState<MissedPolicy>(initial?.missed_policy ?? 'skip');
  const [max, setMax] = useState(String(initial?.max_tasks_run ?? 3));
  const [pr, setPr] = useState(initial?.auto_draft_pr ?? false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!name.trim() || !cron.trim()) return setError('名称和时间都要填');
    setSaving(true);
    const body = {
      name: name.trim(), cron_expr: cron.trim(), timezone: timezone.trim(), missed_policy: missed,
      max_tasks_run: Math.min(20, Math.max(1, Number.parseInt(max, 10) || 3)), auto_draft_pr: pr,
      enabled: canEnable && (initial?.enabled ?? true),
    };
    try {
      await (initial ? updateSchedule(initial.id, body) : createSchedule({ project_id: projectId, ...body }));
      onSaved();
    } catch (err) { setError(errorText(err)); } finally { setSaving(false); }
  }

  return <div className="overlay" onClick={e => { if (e.target === e.currentTarget && !saving) onClose(); }}
    onKeyDown={e => { if (e.key === 'Escape' && !saving) onClose(); }}>
    <section className="modal" role="dialog" aria-modal="true" aria-label={initial ? '编辑计划' : '新建计划'}>
      <div className="row spread modalhead"><h2>{initial ? '编辑计划' : '新建计划'}</h2>
        <button type="button" className="icon" aria-label="关闭" onClick={onClose}><Icon name="X" size={17} /></button></div>
      <form onSubmit={e => void submit(e)}>
        <label className="field">名称<input type="text" value={name} autoFocus placeholder="例如：每晚清一遍待办" onChange={e => setName(e.target.value)} /></label>
        <label className="field">什么时候（Cron 表达式）<input type="text" className="mono" value={cron} onChange={e => setCron(e.target.value)} /></label>
        <div className="prompt-suggestions">{PRESETS.map(p => <button key={p.expr} type="button" className={`prompt-chip ${cron.trim() === p.expr ? 'active' : ''}`}
          onClick={() => setCron(p.expr)}>{p.label}</button>)}</div>
        <div className="grid">
          <label className="field">时区<input type="text" value={timezone} onChange={e => setTimezone(e.target.value)} /></label>
          <label className="field">每次最多几项<input type="number" min={1} max={20} value={max} onChange={e => setMax(e.target.value)} /></label>
        </div>
        <label className="field">电脑睡着错过了
          <select value={missed} onChange={e => setMissed(e.target.value as MissedPolicy)}><option value="skip">跳过这次</option><option value="run_once">醒来补跑一次</option></select></label>
        <label className="option"><input type="checkbox" checked={pr} onChange={e => setPr(e.target.checked)} /><span>检查通过后开 PR</span></label>
        {error && <p className="small red" role="alert">{error}</p>}
        <div className="actions"><button type="button" className="btn" disabled={saving} onClick={onClose}>取消</button>
          <button type="submit" className="btn primary" disabled={saving}>{saving ? '保存中…' : '保存'}</button></div>
      </form>
    </section>
  </div>;
}
