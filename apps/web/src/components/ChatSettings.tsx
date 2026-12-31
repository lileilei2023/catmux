import { useEffect, useState } from 'react';
import type { RelaySettings } from '@relay/shared';
import { getSettings, updateSettings } from '../api/flowApi';
import { errorText } from '../api/request';
import { useRelay } from '../store/RelayContext';

/** What holds for all chats. */
export function ChatSettings() {
  const { showToast } = useRelay();
  const [settings, setSettings] = useState<RelaySettings | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const load = () => { setError(null); getSettings().then(setSettings, err => setError(errorText(err))); };
  useEffect(load, []);
  async function set(key: keyof RelaySettings, on: boolean) {
    setBusy(true);
    try {
      setSettings(await updateSettings({ [key]: on }));
      showToast(!on ? '已关闭' : key === 'prompt_suggestions' ? '已打开，每个对话从下一条消息起生效' : '已打开');
    } catch (err) { showToast(errorText(err)); } finally { setBusy(false); }
  }
  if (error) return <div className="notice err row"><span className="grow">读取失败：{error}</span><button type="button" className="btn tiny" onClick={load}>重试</button></div>;
  if (!settings) return <p className="small">正在读取…</p>;
  return <div className="settings-form"><section>
    <label className="row setting-switch">
      <span className="grow"><b>推荐下一句</b>
        <span className="small">Claude 说完后，在空输入框里用灰字显示它推荐的下一句，按 Tab 或点击填入。每轮会多花少量 token。</span></span>
      <input type="checkbox" className="switch" role="switch" checked={settings.prompt_suggestions} disabled={busy} onChange={e => void set('prompt_suggestions', e.target.checked)} />
    </label>
    <label className="row setting-switch">
      <span className="grow"><b>自动压缩上下文</b>
        <span className="small">一批需求做完、上下文超过 10 万 token 时压缩；闲置的对话上下文超过 20 万 token 时，在 1 小时缓存过期前压缩。有 lane 在做、在等你回答或有消息没发出时不压缩。</span></span>
      <input type="checkbox" className="switch" role="switch" checked={settings.auto_compact} disabled={busy} onChange={e => void set('auto_compact', e.target.checked)} />
    </label>
  </section></div>;
}
