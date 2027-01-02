import { useState } from 'react';
import type { HomeEntry } from '@relay/shared';
import { goByNewerPipeline } from '../api/flowApi';
import { errorText } from '../api/request';
import { useRelay } from '../store/RelayContext';

/** Lanes that go another way than a new one would: their pipeline was edited, or the project uses another. */
export function newerGroups(entries: HomeEntry[]): HomeEntry[][] {
  const groups = new Map<string, HomeEntry[]>();
  for (const e of entries) if (e.newer && e.item.task_id) {
    const key = JSON.stringify([e.item.project_id, e.newer.id, e.newer.waits, e.newer.next, e.newer.blocked, e.newer.other && e.pipeline?.name]);
    groups.set(key, [...groups.get(key) ?? [], e]);
  }
  return [...groups.values()];
}

export function NewerPipelines({ entries, projectName }: { entries: HomeEntry[]; projectName?: (id: string) => string | undefined }) {
  return <>{newerGroups(entries).map(list => <Notice key={`${list[0].newer!.id} ${list[0].item.task_id}`} list={list} project={projectName?.(list[0].item.project_id)} />)}</>;
}

function Notice({ list, project }: { list: HomeEntry[]; project?: string }) {
  const { reloadHome, showToast } = useRelay();
  const [busy, setBusy] = useState(false);
  const newer = list[0].newer!;
  const lanes = [...new Set(list.map(e => e.item.task_id!))];
  const numbers = list.map(e => e.item.number).sort((a, b) => a - b).map(n => `#${n}`).join('、');
  async function run() {
    setBusy(true);
    try { await goByNewerPipeline(lanes); showToast('已换过去，接着往下走'); } catch (err) { showToast(errorText(err)); } finally { setBusy(false); void reloadHome(); }
  }
  const old = list[0].pipeline?.name;
  return <div className="notice row wrap">
    <span className="grow"><b>{project && `${project}：`}{newer.other ? `本项目现在用「${newer.name}」` : `「${newer.name}」改过了`}</b>
      <span>{numbers} {newer.other ? `用的是另一条流水线${old ? `「${old}」` : ''}` : '是改之前开工的，还按旧流程走'}{newer.waits ? '，旧流程已经走完' : ''}。</span>
      {newer.blocked ? <span>换不了：{newer.blocked}。</span>
        : <span>换成{newer.other ? `「${newer.name}」` : '新流程'}，接下来：{newer.next.join(' → ')}。{newer.unasked.length > 0 && <strong>没有「确认」，会自动{newer.unasked.join('并')}。</strong>}</span>}</span>
    {!newer.blocked && <button type="button" className="btn tiny" disabled={busy} onClick={() => void run()}>{busy ? '正在换…' : newer.other ? '换过去' : '按新流程继续'}</button>}
  </div>;
}
