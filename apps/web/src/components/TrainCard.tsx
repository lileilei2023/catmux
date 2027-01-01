import type { HomeEntry, TrainView } from '@relay/shared';
import { useRelay } from '../store/RelayContext';
import { Icon } from './Icon';
import { Cautions, Stages, Way } from './Stages';
import { PHASE } from './TrainDetail';

const ITEMS_SHOWN = 4;

/** A train on the home page: how far it is, what it carries, what may surprise. The rest is on its own page. */
export function TrainCard({ view, entries, project }: { view: TrainView; entries: Map<string, HomeEntry>; project?: string }) {
  const { openTrain, openItem } = useRelay();
  const { train, lanes } = view;
  const phase = PHASE[view.phase];
  const items = lanes.flatMap(lane => lane.items.map(item => ({ item, lane })));
  return <section className="train-card" aria-label={`${train.name}，${view.step}`}>
    <button type="button" className="train-head" onClick={() => openTrain(train.id)}>
      <Icon name={phase.icon} size={16} className={phase.tone} />
      <b className="cut">{train.name}</b>
      {project && <span className="item-project">{project}</span>}
      <span className="small cut push">{view.step}</span>
      <Icon name="ChevronRight" size={14} className="dim" />
    </button>
    <Stages stages={view.stages} />
    <ul className="plainlist">
      {items.slice(0, ITEMS_SHOWN).map(({ item, lane }) => <li key={item.id} className="row">
        <Icon name={lane.state === 'aboard' ? 'CircleCheck' : lane.state === 'building' ? 'CircleDashed' : 'CirclePause'} size={14}
          className={lane.state === 'aboard' ? 'green' : lane.state === 'building' ? 'blue' : 'orange'} />
        <button type="button" className="linkrow cut" onClick={() => openItem(item.id)}>#{item.number} {item.title}</button>
        {lane.state !== 'aboard' && <span className="item-step push"><Way stages={entries.get(item.id)?.stages} />{entries.get(item.id)?.step}</span>}
        {entries.get(item.id)?.unseen && <span className="dot blue" title="有新进展" />}
      </li>)}
      {items.length > ITEMS_SHOWN && <li><button type="button" className="textbtn" onClick={() => openTrain(train.id)}>还有 {items.length - ITEMS_SHOWN} 项</button></li>}
    </ul>
    <Cautions list={view.cautions} />
  </section>;
}
