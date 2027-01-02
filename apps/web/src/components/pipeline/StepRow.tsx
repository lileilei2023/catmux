// One step as a row, the same in all three parts of a pipeline: a grip to drag it by, its name and what it
// is set to, up, down and the switch. What is wrong with it is written right under it.

import { useState, type DragEvent, type ReactNode } from 'react';
import { Icon } from '../Icon';

/** Dragging rows of one list into another order. */
export function useReorder(move: (from: number, to: number) => void) {
  const [drag, setDrag] = useState<number | null>(null);
  const [over, setOver] = useState<number | null>(null);
  const done = () => { setDrag(null); setOver(null); };
  return {
    list: {
      onDragOver: (e: DragEvent) => { if (drag !== null) e.preventDefault(); },
      onDrop: (e: DragEvent) => {
        e.preventDefault();
        if (drag !== null && over !== null) move(drag, over > drag ? over - 1 : over);
        done();
      },
    },
    /** For the <li> of row i of `count`. */
    item: (i: number, count: number) => ({
      className: [drag === i && 'is-dragged', drag !== null && over === i && 'drop-before', drag !== null && over === i + 1 && i === count - 1 && 'drop-after'].filter(Boolean).join(' '),
      onDragOver: (e: DragEvent) => {
        if (drag === null) return;
        e.preventDefault();
        const box = e.currentTarget.getBoundingClientRect();
        setOver(e.clientY > box.top + box.height / 2 ? i + 1 : i);
      },
    }),
    grip: (i: number, name: string) => ({
      draggable: true,
      onDragStart: (e: DragEvent<HTMLElement>) => {
        setDrag(i);
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('text/plain', name);
        const card = e.currentTarget.closest('li');
        if (card) e.dataTransfer.setDragImage(card, 12, 16);
      },
      onDragEnd: done,
    }),
  };
}

export function Problems({ list }: { list: string[] }) {
  return list.length ? <ul className="pipe-why" role="alert">{list.map(x => <li key={x}>{x}</li>)}</ul> : null;
}

/** The name and what it is set to; a click opens the settings. */
export function StepMain({ name, summary, tags, open, onOpen }: { name: string; summary: string; tags?: ReactNode; open: boolean; onOpen: () => void }) {
  return <button type="button" className="pipe-main" aria-expanded={open} onClick={onOpen}>
    <span className="pipe-name"><b>{name}</b>{tags}</span>
    <span className="pipe-sum">{summary}</span>
  </button>;
}

export const StepSwitch = ({ name, on, onToggle }: { name: string; on: boolean; onToggle: (on: boolean) => void }) =>
  <input type="checkbox" role="switch" className="switch" checked={on} aria-label={`启用${name}`} onChange={e => onToggle(e.target.checked)} />;

export function StepLine({ name, summary, tags, on, onToggle, open, onOpen, grip, onUp, onDown }: {
  name: string; summary: string; tags?: ReactNode; on: boolean; onToggle: (on: boolean) => void; open: boolean; onOpen: () => void;
  grip: object;
  /** Left out: it cannot go that way. */
  onUp?: () => void; onDown?: () => void;
}) {
  // The pressed button stays under the finger, so that it can be pressed again.
  const press = (work: () => void, button: HTMLButtonElement) => {
    const list = button.closest('ol'); const row = button.closest('li'); const way = button.dataset.move!;
    const at = list && row ? [...list.children].indexOf(row) + (way === 'up' ? -1 : 1) : -1;
    work();
    window.requestAnimationFrame(() => {
      const next = list?.children[at];
      (next?.querySelector<HTMLButtonElement>(`[data-move="${way}"]:not(:disabled)`) ?? next?.querySelector<HTMLButtonElement>('[data-move]:not(:disabled)'))?.focus();
    });
  };
  return <div className="row">
    <span className="grip" aria-hidden="true" title="拖动排序" {...grip}>⠿</span>
    <StepMain name={name} summary={summary} tags={tags} open={open} onOpen={onOpen} />
    <button type="button" className="icon" data-move="up" aria-label={`上移${name}`} disabled={!onUp} onClick={e => press(onUp!, e.currentTarget)}><Icon name="ArrowUp" size={14} /></button>
    <button type="button" className="icon" data-move="down" aria-label={`下移${name}`} disabled={!onDown} onClick={e => press(onDown!, e.currentTarget)}><Icon name="ArrowDown" size={14} /></button>
    <StepSwitch name={name} on={on} onToggle={onToggle} />
  </div>;
}
