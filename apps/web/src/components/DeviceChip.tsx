import { useEffect, useState } from 'react';
import type { RemoteHost } from '@relay/shared';
import { useHereName } from '../store/place';
import { useRelay } from '../store/RelayContext';
import { errorText } from '../api/request';
import { formatWhen } from '../utils/format';
import { Icon } from './Icon';

const LOOK_MS = 60_000;
const LOOK_AGAIN_MS = 15_000;

export function deviceState(host: RemoteHost | null | undefined): { away: boolean; text: string } {
  if (!host) return { away: true, text: '这台设备已经从 Saidone 里删除' };
  if (host.status === 'online') return { away: false, text: `已连接${host.last_seen_at ? `，${formatWhen(host.last_seen_at)} 确认` : ''}` };
  if (host.status === 'unknown') return { away: false, text: '正在确认能不能连上' };
  return { away: true, text: `连不上${host.last_seen_at ? `，上次连上是 ${formatWhen(host.last_seen_at)}` : ''}${host.last_error ? `\n${host.last_error}` : ''}` };
}

/** Which machine and project the input box above works on, and whether that machine answers. */
export function DeviceChip({ hostId, project, cwd }: { hostId: string | null | undefined; project?: string; cwd: string }) {
  const { remoteHosts, health, checkRemoteHost, showToast } = useRelay();
  const [busy, setBusy] = useState(false);
  const hereName = useHereName();
  const host = hostId ? remoteHosts.find(h => h.id === hostId) : null;
  const known = Boolean(host);
  const state = hostId ? deviceState(host) : { away: false, text: `Saidone 就在这台机器上运行${health?.hostname ? `（${health.hostname}）` : ''}` };

  // Now and then while somebody looks, and sooner while it is away.
  useEffect(() => {
    if (!hostId || !known) return;
    let timer = 0;
    let gone = false;
    const look = async () => {
      window.clearTimeout(timer);
      const now = document.hidden ? null : await checkRemoteHost(hostId).catch(() => null);
      if (!gone) timer = window.setTimeout(look, now?.status === 'offline' ? LOOK_AGAIN_MS : LOOK_MS);
    };
    const onShow = () => { if (!document.hidden) void look(); };
    void look();
    document.addEventListener('visibilitychange', onShow);
    return () => { gone = true; window.clearTimeout(timer); document.removeEventListener('visibilitychange', onShow); };
  }, [hostId, known, state.away, checkRemoteHost]);

  const name = hostId ? host?.name ?? '已删除的设备' : hereName;
  const detail = [`设备：${name}`, state.text, project && `项目：${project}`, `目录：${cwd}`].filter(Boolean).join('\n');
  return <button type="button" className={`device-chip ${state.away ? 'is-away' : ''}`} title={detail} aria-label={detail.replace(/\n/g, '，')} disabled={busy}
    onClick={async () => {
      // A finger cannot hover: the same is said as a message.
      if (!hostId || !host) return showToast(detail);
      setBusy(true);
      try {
        const now = await checkRemoteHost(hostId);
        showToast([`${now.name}：${deviceState(now).text}`, `目录：${cwd}`].join('\n'));
      } catch (err) { showToast(`没有查到：${errorText(err)}`); } finally { setBusy(false); }
    }}>
    <Icon name={busy ? 'LoaderCircle' : state.away ? 'Unplug' : hostId || hereName !== '本机' ? 'Server' : 'Laptop'} size={13} className={busy ? 'spin' : ''} />
    <span className="device-name">{name}</span>
    {!hostId && hereName === '本机' && health?.hostname && <span className="device-host nomobile">{health.hostname}</span>}
    {state.away && host && <b>连不上</b>}
    {project && <span className="device-project">{project}</span>}
  </button>;
}
