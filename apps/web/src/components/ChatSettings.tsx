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
  async function set(on: boolean) {
    setBusy(true);
    try {
      setSettings(await updateSettings({ prompt_suggestions: on }));
      showToast(on ? '已打开，每个对话从下一条消息起生效' : '已关闭');
    } catch (err) { showToast(errorText(err)); } finally { setBusy(false); }
  }
  if (error) return <div className="notice err row"><span className="grow">读取失败：{error}</span><button type="button" className="btn tiny" onClick={load}>重试</button></div>;
  if (!settings) return <p className="small">正在读取…</p>;
  return <div className="settings-form"><section>
    <label className="row setting-switch">
      <span className="grow"><b>推荐下一句</b>
        <span className="small">Claude 说完后，在空输入框里用灰字显示它推荐的下一句，按 Tab 或点击填入。每轮会多花少量 token。</span></span>
      <input type="checkbox" className="switch" role="switch" checked={settings.prompt_suggestions} disabled={busy} onChange={e => void set(e.target.checked)} />
    </label>
  </section></div>;
}
