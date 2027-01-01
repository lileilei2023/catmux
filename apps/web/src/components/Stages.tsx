import { useState } from 'react';
import type { Caution, Stage } from '@relay/shared';
import { useRelay } from '../store/RelayContext';
import { formatDuration } from '../utils/format';
import { Icon } from './Icon';
import { RUN_STATUS } from './RunView';

const TODO = { label: '还没到', icon: 'Circle', tone: 'todo' } as const;

function hint(stage: Stage): string {
  const took = stage.started_at && stage.ended_at && stage.ended_at - stage.started_at >= 1000 ? formatDuration(stage.ended_at - stage.started_at) : null;
  return [
    `${stage.label}：${(stage.state === 'todo' ? TODO : RUN_STATUS[stage.state]).label}`,
    took, stage.failures > 0 && `失败过 ${stage.failures} 次`, stage.summary,
  ].filter(Boolean).join(' · ');
}

const BRIEF = 8;

/** How many of a long row are shown at first: up to where it stands and a little beyond. */
export function inBrief(stages: Stage[]): number {
  if (stages.length <= BRIEF + 1) return stages.length;
  const at = stages.reduce((last, x, i) => (x.state === 'todo' ? last : i), 0);
  const shown = Math.max(BRIEF, at + 3);
  return stages.length - shown <= 1 ? stages.length : shown;
}

/** The blocks of a pipeline in a row, each with how it went. One that kept a log can be opened. */
export function Stages({ stages, small = false }: { stages: Stage[]; small?: boolean }) {
  const { openRun } = useRelay();
  const [all, setAll] = useState(false);
  if (!stages.length) return null;
  const shown = small && !all ? inBrief(stages) : stages.length;
  return <ol className={`stages ${small ? 'is-small' : ''}`}>
    {stages.slice(0, shown).map((stage, i) => {
      const status = stage.state === 'todo' ? TODO : RUN_STATUS[stage.state];
      const body = <>
        <Icon name={status.icon} size={small ? 13 : 15} className={status.tone} />
        <span>{stage.label}</span>
        {stage.failures > 0 && <em aria-hidden="true">失败 {stage.failures}</em>}
      </>;
      return <li key={i} className={`stage is-${stage.state} ${stage.train && !stages[i - 1]?.train && i > 0 ? 'starts-train' : ''}`} title={hint(stage)}>
        {stage.run_id && !small
          ? <button type="button" aria-label={`${hint(stage)}，看日志`} onClick={() => openRun(stage.run_id!)}>{body}</button>
          : <span className="row" role="img" aria-label={hint(stage)}>{body}</span>}
      </li>;
    })}
    {shown < stages.length && <li className="stage"><button type="button" title={stages.slice(shown).map(x => x.label).join(' → ')} onClick={() => setAll(true)}>后面还有 {stages.length - shown} 步</button></li>}
  </ol>;
}

/** The same on a row: one mark for each block, and how many are behind it. */
export function Way({ stages }: { stages?: Stage[] }) {
  if (!stages?.length) return null;
  const behind = stages.filter(x => x.state === 'passed' || x.state === 'skipped').length;
  const text = stages.map(hint).join('\n');
  return <span className="way" role="img" aria-label={`流水线走了 ${behind}/${stages.length} 步`} title={text}>
    {stages.map((x, i) => <i key={i} className={`is-${x.state} ${x.train && !stages[i - 1]?.train && i > 0 ? 'starts-train' : ''}`} />)}
    <small>{behind}/{stages.length}</small>
  </span>;
}

/** What to watch out for, the surprising ones first. */
export function Cautions({ list }: { list: Caution[] }) {
  if (!list.length) return null;
  return <ul className="cautions">
    {[...list].sort((a, b) => Number(a.level === 'info') - Number(b.level === 'info')).map(x => <li key={x.text} className={x.level === 'warn' ? 'orange' : 'dim'}>
      <Icon name={x.level === 'warn' ? 'CircleAlert' : 'Info'} size={13} /><span>{x.text}</span></li>)}
  </ul>;
}
