import type { KeyboardEvent } from 'react';
import { ChatSettings } from '../components/ChatSettings';
import { Icon } from '../components/Icon';
import { PipelineEditor } from '../components/PipelineEditor';
import { ProjectSettings } from '../components/ProjectSettings';
import { RunnersPanel } from '../components/RunnersPanel';
import { UsagePanel } from '../components/UsagePanel';
import { useRelay, type SettingsTab } from '../store/RelayContext';

const TABS: Array<[SettingsTab, string]> = [['project', '项目'], ['pipelines', '流水线'], ['runners', '执行器'], ['chat', '对话'], ['usage', '用量']];

export function SettingsPage() {
  const { settingsTab, openSettings, notifPermission, requestDesktopNotification } = useRelay();
  const onKey = (e: KeyboardEvent) => {
    const step = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
    if (!step) return;
    e.preventDefault();
    const next = TABS[(TABS.findIndex(([id]) => id === settingsTab) + step + TABS.length) % TABS.length][0];
    openSettings(next);
    document.getElementById('tab-' + next)?.focus();
  };
  return <section className="page"><div className="pageinner settings">
    <div className="row settings-head">
      <div className="settings-tabs" role="tablist" aria-label="设置" onKeyDown={onKey}>
        {TABS.map(([id, label]) => <button key={id} id={'tab-' + id} type="button" role="tab" aria-selected={settingsTab === id}
          aria-controls="settings-panel" tabIndex={settingsTab === id ? 0 : -1} onClick={() => openSettings(id)}>{label}</button>)}
      </div>
      {notifPermission !== 'unsupported' && (notifPermission === 'default'
        ? <button type="button" className="textbtn push" onClick={() => void requestDesktopNotification()}><Icon name="Bell" size={14} />开启桌面通知</button>
        : <span className="row small push nomobile"><Icon name="Bell" size={13} />{notifPermission === 'granted' ? '桌面通知已开启' : '桌面通知被浏览器禁止'}</span>)}
    </div>
    <div id="settings-panel" role="tabpanel" aria-labelledby={'tab-' + settingsTab}>
      {settingsTab === 'project' && <ProjectSettings />}
      {settingsTab === 'pipelines' && <PipelineEditor />}
      {settingsTab === 'runners' && <RunnersPanel />}
      {settingsTab === 'chat' && <ChatSettings />}
      {settingsTab === 'usage' && <UsagePanel />}
    </div>
  </div></section>;
}
