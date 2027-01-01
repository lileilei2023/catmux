import { useCallback, useEffect, useState, type FormEvent } from 'react';
import type { DepartureRun, DeparturesResponse, DepartureTime, MissedPolicy, Project } from '@relay/shared';
import { errorText } from '../api/request';
import { createDeparture, deleteDeparture, listDepartures, runDepartureNow, updateDeparture } from '../api/scheduleApi';
import { useRelay } from '../store/RelayContext';
import { DAYS, cronText, fromCron, toCron } from '../utils/clock';
import { formatWhen } from '../utils/format';
import { Icon } from './Icon';
import type { IconName } from './icons';

const OUTCOME: Record<DepartureRun['outcome'], { label: string; icon: IconName; tone: string }> = {
  left: { label: '发车了', icon: 'Play', tone: 'blue' },
  reminded: { label: '提醒了你', icon: 'CircleAlert', tone: 'orange' },
  skipped: { label: '没发', icon: 'CircleDashed', tone: 'dim' },
  missed: { label: '错过了', icon: 'Clock3', tone: 'orange' },
};

function icon(run: DeparturesResponse['runs'][number]): { icon: IconName; tone: string } {
  if (run.outcome !== 'left') return OUTCOME[run.outcome];
  if (run.now?.phase === 'done') return { icon: 'CircleCheck', tone: 'green' };
  return run.now?.phase === 'stuck' ? { icon: 'CirclePause', tone: 'orange' } : { icon: 'LoaderCircle', tone: 'blue spin' };
}

/** When the project's trains leave, and what became of the last times. */
export function Departures({ project }: { project: Project }) {
  const { flowVersion, openPromptDialog, openTrain, showToast } = useRelay();
  const [data, setData] = useState<DeparturesResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState<DepartureTime | 'new' | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try { setData(await listDepartures(project.id)); setError(null); } catch (err) { setError(errorText(err)); }
  }, [project.id]);
  useEffect(() => {
    const first = window.setTimeout(() => void load(), flowVersion ? 300 : 0);
    // A time that finds nothing to take changes no train, so nothing announces it.
    const again = window.setInterval(() => { if (!document.hidden) void load(); }, 30_000);
    return () => { window.clearTimeout(first); window.clearInterval(again); };
  }, [load, flowVersion]);

  async function act(work: () => Promise<unknown>) {
    setBusy(true);
    try { await work(); await load(); } catch (err) { showToast(errorText(err)); } finally { setBusy(false); }
  }
  const off = (title: string, confirmLabel: string, work: () => Promise<unknown>) => openPromptDialog({ mode: 'confirm', danger: true, title, confirmLabel,
    description: '之后按流水线来：有「确认」就等你点；没有「确认」的，全部上车后会马上合并和发布，现在等着的车也是。', onConfirm: () => act(work) });

  return <section className="home-section departures"><h3>定时发车</h3>
    <div className="row home-head">
      <p className="small grow">到点就把车上做完的需求检查、合并和发布，不用 API Key，也不花 token。车上没有新内容就不发，没做完的坐下一班；流水线有「确认」时只提醒你。出问题会停下来叫你，不会自动让 AI 修。</p>
      <button type="button" className="btn primary" onClick={() => setEditing('new')}><Icon name="Plus" size={14} />加发车时间</button>
    </div>
    {error && <div className="notice err row"><span className="grow">读取失败：{error}</span><button type="button" className="btn tiny" onClick={() => void load()}>重试</button></div>}
    {data?.times.map(t => <article key={t.id} className="box schedule" aria-label={cronText(t.cron_expr)}>
      <div className="row">
        <div className="grow"><b className="cut">{cronText(t.cron_expr)}</b>
          <small className="cut">{t.enabled && t.next_run_at ? `下次 ${formatWhen(t.next_run_at)}` : '已关掉'}，错过了{t.missed_policy === 'run_once' ? '补发一次' : '就跳过'}</small></div>
        <input type="checkbox" role="switch" className="switch" checked={t.enabled} aria-label={`启用 ${cronText(t.cron_expr)}`} disabled={busy}
          onChange={() => (t.enabled ? off('关掉这个发车时间？', '关掉', () => updateDeparture(t.id, { enabled: false })) : void act(() => updateDeparture(t.id, { enabled: true })))} />
      </div>
      <div className="row wrap">
        <button type="button" className="btn tiny" disabled={busy} onClick={() => void act(async () => {
          const last = (await runDepartureNow(t.id)).runs[0];
          showToast(last ? `${OUTCOME[last.outcome].label}${last.note ? `：${last.note}` : ''}` : '没有发车');
        })}>现在发一次</button>
        <button type="button" className="btn tiny" disabled={busy} onClick={() => setEditing(t)}>编辑</button>
        <button type="button" className="btn tiny danger" disabled={busy} onClick={() => off('删除这个发车时间？', '删除', () => deleteDeparture(t.id))}>删除</button>
      </div>
    </article>)}
    {data && !data.times.length && <p className="small">还没有发车时间。</p>}
    {data && data.runs.length > 0 && <ul className="plainlist departure-runs" aria-label="最近几次发车">{data.runs.map(run => {
      const look = icon(run);
      return <li key={run.id} className="row"><Icon name={look.icon} size={15} className={look.tone} />
        <span className="grow">{OUTCOME[run.outcome].label}
          {run.train_id && run.train_name && <button type="button" className="textbtn" onClick={() => openTrain(run.train_id!)}>{run.train_name}</button>}
          <span className="small">{[run.note, run.outcome === 'left' && run.now?.step].filter(Boolean).join(' · ')}</span></span>
        <time className="small">{formatWhen(run.due_at)}</time></li>;
    })}</ul>}
    {editing && <DepartureForm initial={editing === 'new' ? null : editing} onClose={() => setEditing(null)}
      onSave={async draft => { await (editing === 'new' ? createDeparture(project.id, draft) : updateDeparture(editing.id, draft)); setEditing(null); await load(); }} />}
  </section>;
}

function DepartureForm({ initial, onSave, onClose }: {
  initial: DepartureTime | null; onSave: (draft: { cron_expr: string; timezone: string; missed_policy: MissedPolicy }) => Promise<void>; onClose: () => void;
}) {
  const [clock, setClock] = useState(() => (initial ? fromCron(initial.cron_expr) : { days: '1-5', time: '18:00' }));
  const [cron, setCron] = useState(initial?.cron_expr ?? '0 18 * * 1-5');
  const [missed, setMissed] = useState<MissedPolicy>(initial?.missed_policy ?? 'skip');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const timezone = initial?.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const change = (next: typeof clock) => { setClock(next); if (next?.time) setCron(toCron(next)); };
  async function submit(e: FormEvent) {
    e.preventDefault();
    if (clock && !clock.time) return setError('请选一个时间');
    setSaving(true);
    try { await onSave({ cron_expr: clock ? toCron(clock) : cron.trim(), timezone, missed_policy: missed }); }
    catch (err) { setError(errorText(err)); setSaving(false); }
  }
  return <div className="overlay" onClick={e => { if (e.target === e.currentTarget && !saving) onClose(); }} onKeyDown={e => { if (e.key === 'Escape' && !saving) onClose(); }}>
    <section className="modal" role="dialog" aria-modal="true" aria-label="发车时间">
      <div className="row spread modalhead"><h2>发车时间</h2><button type="button" className="icon" aria-label="关闭" onClick={onClose}><Icon name="X" size={17} /></button></div>
      <form onSubmit={e => void submit(e)}>
        {clock ? <div className="grid">
          <label className="field">哪些天<select value={clock.days} autoFocus onChange={e => change({ ...clock, days: e.target.value })}>{DAYS.map(d => <option key={d.value} value={d.value}>{d.label}</option>)}</select></label>
          <label className="field">几点<input type="time" value={clock.time} required onChange={e => change({ ...clock, time: e.target.value })} /></label>
        </div> : <label className="field">Cron 表达式<input type="text" className="mono" value={cron} autoFocus onChange={e => setCron(e.target.value)} /></label>}
        <button type="button" className="textbtn" onClick={() => { if (clock) setClock(null); else change(fromCron(cron) ?? { days: '*', time: '18:00' }); }}>{clock ? '用 Cron 表达式写' : '改成选时间'}</button>
        <p className="small">时区 {timezone}</p>
        <label className="field">Saidone 当时没在运行<select value={missed} onChange={e => setMissed(e.target.value as MissedPolicy)}>
          <option value="skip">跳过这次</option><option value="run_once">恢复后补发一次</option></select></label>
        {error && <p className="small red" role="alert">{error}</p>}
        <div className="actions"><button type="button" className="btn" disabled={saving} onClick={onClose}>取消</button>
          <button type="submit" className="btn primary" disabled={saving}>{saving ? '保存中…' : '保存'}</button></div>
      </form>
    </section>
  </div>;
}
