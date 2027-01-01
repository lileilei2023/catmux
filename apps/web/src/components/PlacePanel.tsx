import { useEffect, useRef, useState } from 'react';
import { ORIGIN_HOST_ID, type PlaceCheckResult, type PlaceMove, type RemoteHost } from '@relay/shared';
import { errorText } from '../api/request';
import { useRelay } from '../store/RelayContext';
import { checkPlace, movePlace, usePlace, useWatchPlace } from '../store/place';
import { Icon } from './Icon';

/** Where Saidone runs, and the way to change it. */
export function PlacePanel({ asked, onAsked }: { asked: RemoteHost | null; onAsked: (host: RemoteHost | null) => void }) {
  const place = usePlace();
  const { remoteHosts, showToast } = useRelay();
  const [back, setBack] = useState(false);
  if (!place) return null;
  const hosts = remoteHosts.filter(h => h.id !== ORIGIN_HOST_ID);
  const resident = place.mode === 'resident';
  return <section className="box place" aria-label="Saidone 跑在哪里">
    <header><h3>Saidone 跑在哪里</h3><p className="small">Claude 和 Codex 在哪台设备上写代码不变，变的是谁来推进流水线。随时可以切换，正在跑的对话不会中断。</p></header>
    <div className="place-modes">
      <article className={resident ? '' : 'on'} aria-current={!resident}>
        <div className="row"><Icon name="Laptop" size={17} /><b>轻量模式</b>{!resident && <span className="tag green">现在</span>}</div>
        <p>跑在这台电脑{resident || !place.can_move ? '' : `（${place.here}）`}。别的设备不用装东西，SSH 能连上就行。</p>
        <p className="small">合上盖子后，正在写的这一轮会做完，流水线停住，打开后接着走。</p>
        {resident && place.can_move && <button type="button" className="btn" disabled={!place.link?.up} title={place.link?.up ? undefined : '数据在那边，连上以后才能切回来'} onClick={() => setBack(true)}>切回这台电脑</button>}
      </article>
      <article className={resident ? 'on' : ''} aria-current={resident}>
        <div className="row"><Icon name="Server" size={17} /><b>常驻模式</b>{resident && <span className={`tag ${place.link && !place.link.up ? 'orange' : 'green'}`}>{place.link && !place.link.up ? '正在重连' : '现在'}</span>}</div>
        <p>跑在{resident ? `「${place.device?.name ?? place.here}」上` : '你选的设备上，切换时自动装好'}。这台电脑只负责显示，网址不变。</p>
        <p className="small">合上盖子，流水线照样往下走。那台设备要一直开着，约占 150 MB 内存。</p>
        {!resident && (hosts.length ? <div className="row wrap">{hosts.map(h => <button key={h.id} type="button" className="btn" onClick={() => onAsked(h)}>换到「{h.name}」</button>)}</div>
          : <p className="small">先在下面添加一台设备。</p>)}
      </article>
    </div>
    {place.move?.done && place.move.error && <div className="notice err" role="alert">上次切换没有成功：{place.move.error}</div>}
    {asked && <GoDialog host={asked} onClose={() => onAsked(null)} />}
    {back && <Dialog title="切回这台电脑？" onClose={() => setBack(false)}>
      <p>会停掉「{place.device?.name}」上的 Saidone，把对话、需求和设置取回来。这期间页面会断开一会儿。</p>
      <p className="small">之后合上这台电脑的盖子，流水线会停住。那边装好的程序会留着，下次切过去更快。</p>
      <div className="actions"><button type="button" className="btn" onClick={() => setBack(false)}>取消</button>
        <button type="button" className="btn primary" autoFocus onClick={() => { setBack(false); movePlace('light').catch(err => showToast(errorText(err))); }}>切回来</button></div>
    </Dialog>}
  </section>;
}

function Dialog({ title, onClose, children }: { title: string; onClose: () => void; children: React.ReactNode }) {
  useEffect(() => {
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [onClose]);
  return <div className="overlay" onMouseDown={e => { if (e.target === e.currentTarget) onClose(); }}>
    <section className="modal place-dialog" role="dialog" aria-modal="true" aria-label={title}><h2>{title}</h2>{children}</section>
  </div>;
}

function GoDialog({ host, onClose }: { host: RemoteHost; onClose: () => void }) {
  const { showToast } = useRelay();
  const [result, setResult] = useState<PlaceCheckResult | null>(null);
  const [error, setError] = useState('');
  const [turn, setTurn] = useState(0);
  useEffect(() => {
    let gone = false;
    setResult(null);
    setError('');
    checkPlace(host.id).then(r => { if (!gone) setResult(r); }, err => { if (!gone) setError(errorText(err)); });
    return () => { gone = true; };
  }, [host.id, turn]);
  return <Dialog title={`让 Saidone 常驻在「${host.name}」？`} onClose={onClose}>
    <p>会在那边装好 Saidone，把对话、需求和设置搬过去，再从那边启动。这期间页面会断开一会儿；没成功会自动退回，数据不丢。</p>
    {error ? <div className="notice err">{error}</div>
      : !result ? <p className="row small"><Icon name="LoaderCircle" size={14} className="spin" />正在检查那台设备…</p>
        : <ul className="place-checks">{result.checks.map(c => <li key={c.label}>
          <Icon name={c.state === 'ok' ? 'CircleCheck' : c.state === 'warn' ? 'CircleAlert' : 'CircleX'} size={15} className={c.state === 'ok' ? 'green' : c.state === 'warn' ? 'orange' : 'red'} />
          <b>{c.label}</b><span>{c.detail}</span></li>)}</ul>}
    <div className="actions">
      <button type="button" className="btn" onClick={onClose}>取消</button>
      {(error || (result && !result.ok)) && <button type="button" className="btn" onClick={() => setTurn(n => n + 1)}>重新检查</button>}
      <button type="button" className="btn primary" disabled={!result?.ok} onClick={() => { onClose(); movePlace('resident', host.id).catch(err => showToast(errorText(err))); }}>装好并切过去</button>
    </div>
  </Dialog>;
}

/** Over everything while it moves, and a line on top while the other machine cannot be reached. */
export function PlaceWatch() {
  const { sseStatus, refreshAll, loadError, openSettings } = useRelay();
  useWatchPlace(sseStatus);
  const place = usePlace();
  const [seen, setSeen] = useState<PlaceMove | null>(null);
  const was = useRef(true);
  const move = place?.move;
  const going = Boolean(move && !move.done);
  useEffect(() => { if (going && move) setSeen(move); }, [going, move]);
  useEffect(() => {
    if (going || !seen || !move?.done || move.error) return;
    // The other one may take a moment to answer. Everything on the page came from the one before.
    if (place?.link && !place.link.up) return;
    const timer = window.setTimeout(() => window.location.reload(), 900);
    return () => window.clearTimeout(timer);
  }, [going, seen, move, place]);
  const up = place?.link?.up ?? true;
  useEffect(() => {
    if (up && !was.current && loadError) void refreshAll();
    was.current = up;
  }, [up, loadError, refreshAll]);

  if (move && (going || seen)) return <div className="overlay place-over">
    <section className="modal place-dialog" role="alertdialog" aria-modal="true" aria-label="正在切换">
      <h2>{move.error && move.done ? '没有切换成功' : move.done ? '切好了' : move.to === 'resident' ? `正在换到「${move.device}」` : '正在切回这台电脑'}</h2>
      <ul className="place-checks">{move.steps.map(s => <li key={s.label} className={s.state === 'todo' ? 'is-todo' : ''}>
        <Icon name={s.state === 'done' ? 'CircleCheck' : s.state === 'failed' ? 'CircleX' : s.state === 'doing' ? 'LoaderCircle' : 'CircleDashed'} size={15}
          className={s.state === 'done' ? 'green' : s.state === 'failed' ? 'red' : s.state === 'doing' ? 'spin' : ''} /><span>{s.label}</span></li>)}</ul>
      {move.error && <div className="notice err" role="alert">{move.error}</div>}
      {!move.done && <p className="small">正在跑的 Claude 和 Codex 不受影响。请先别合上盖子。</p>}
      {move.done && move.error && <div className="actions"><button type="button" className="btn primary" onClick={() => { setSeen(null); openSettings('runners'); void refreshAll(); }}>知道了</button></div>}
    </section>
  </div>;
  if (place?.mode === 'resident' && !up) return <div className="place-line" role="status"><Icon name="Unplug" size={14} />
    <span>连不上「{place.device?.name}」，正在重连。Saidone 在那边，已经开始的工作不受影响。{place.link?.note ? `（${place.link.note}）` : ''}</span></div>;
  return null;
}
