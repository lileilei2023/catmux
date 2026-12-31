import { BLOCK_INFO, type Caution, type Stage } from '@relay/shared';
import { useRelay } from '../store/RelayContext';
import { formatDuration } from '../utils/format';
import { Icon } from './Icon';
import { RUN_STATUS } from './RunView';

const TODO = { label: '还没到', icon: 'Circle', tone: 'todo' } as const;

function hint(stage: Stage): string {
  const took = stage.started_at && stage.ended_at && stage.ended_at - stage.started_at >= 1000 ? formatDuration(stage.ended_at - stage.started_at) : null;
  return [
    `${BLOCK_INFO[stage.kind].label}：${(stage.state === 'todo' ? TODO : RUN_STATUS[stage.state]).label}`,
    took, stage.failures > 0 && `失败过 ${stage.failures} 次`, stage.summary,
  ].filter(Boolean).join(' · ');
}

/** The blocks of a pipeline in a row, each with how it went. One that kept a log can be opened. */
export function Stages({ stages, small = false }: { stages: Stage[]; small?: boolean }) {
  const { openRun } = useRelay();
  if (!stages.length) return null;
  return <ol className={`stages ${small ? 'is-small' : ''}`}>
    {stages.map((stage, i) => {
      const status = stage.state === 'todo' ? TODO : RUN_STATUS[stage.state];
      const body = <>
        <Icon name={status.icon} size={small ? 13 : 15} className={status.tone} />
        <span>{BLOCK_INFO[stage.kind].label}</span>
        {stage.failures > 0 && <em aria-hidden="true">失败 {stage.failures}</em>}
      </>;
      return <li key={i} className={`stage is-${stage.state}`} title={hint(stage)}>
        {stage.run_id && !small
          ? <button type="button" aria-label={`${hint(stage)}，看日志`} onClick={() => openRun(stage.run_id!)}>{body}</button>
          : <span className="row" role="img" aria-label={hint(stage)}>{body}</span>}
      </li>;
    })}
  </ol>;
}

/** What to watch out for, the surprising ones first. */
export function Cautions({ list }: { list: Caution[] }) {
  if (!list.length) return null;
  return <ul className="cautions">
    {[...list].sort((a, b) => Number(a.level === 'info') - Number(b.level === 'info')).map(x => <li key={x.text} className={x.level === 'warn' ? 'orange' : 'dim'}>
      <Icon name={x.level === 'warn' ? 'CircleAlert' : 'Info'} size={13} /><span>{x.text}</span></li>)}
  </ul>;
}
