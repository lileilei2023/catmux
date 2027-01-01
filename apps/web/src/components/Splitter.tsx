import { useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';

const SIDES = {
  left: { key: 'relay_width_side', name: '--side-user', least: 180, most: () => Math.min(520, window.innerWidth * 0.4), label: '调整左侧栏宽度', part: '.sidebar' },
  right: { key: 'relay_width_right', name: '--right-user', least: 280, most: () => Math.max(300, window.innerWidth * 0.6), label: '调整右侧栏宽度', part: '.inspect' },
} as const;
type Side = keyof typeof SIDES;

function put(side: Side, width: number | null): void {
  const style = document.documentElement.style;
  if (width === null) style.removeProperty(SIDES[side].name); else style.setProperty(SIDES[side].name, `${width}px`);
}
function remember(side: Side, width: number | null): void {
  try { if (width === null) localStorage.removeItem(SIDES[side].key); else localStorage.setItem(SIDES[side].key, String(width)); } catch { /* not kept */ }
}

/** Before the first paint, so that nothing jumps. */
export function restoreWidths(): void {
  for (const side of ['left', 'right'] as const) {
    let width = 0;
    try { width = Number(localStorage.getItem(SIDES[side].key)); } catch { /* not kept */ }
    if (width >= SIDES[side].least && width < 4000) put(side, width);
  }
}

/** The edge of a side panel: drag it, use the arrow keys, or double-click for the usual width. */
export function Splitter({ side }: { side: Side }) {
  const info = SIDES[side];
  const from = useRef<{ x: number; width: number; now: number } | null>(null);
  const [dragging, setDragging] = useState(false);
  const fit = (width: number) => Math.round(Math.max(info.least, Math.min(info.most(), width)));
  const current = (el: HTMLElement) => el.parentElement?.querySelector(info.part)?.getBoundingClientRect().width ?? info.least;
  const end = (e: PointerEvent<HTMLDivElement>) => {
    if (!from.current) return;
    if (from.current.now !== from.current.width) remember(side, from.current.now);
    from.current = null;
    setDragging(false);
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
  };
  return <div className={`splitter is-${side} ${dragging ? 'is-dragging' : ''}`} role="separator" aria-orientation="vertical" aria-label={info.label} tabIndex={0}
    title="拖动调整宽度，双击恢复默认"
    onPointerDown={e => {
      if (e.button !== 0) return;
      e.preventDefault();
      const width = current(e.currentTarget);
      from.current = { x: e.clientX, width, now: width };
      e.currentTarget.setPointerCapture(e.pointerId);
      setDragging(true);
    }}
    onPointerMove={e => {
      const start = from.current;
      if (!start) return;
      start.now = fit(start.width + (e.clientX - start.x) * (side === 'left' ? 1 : -1));
      put(side, start.now);
    }}
    onPointerUp={end} onPointerCancel={end}
    onDoubleClick={() => { put(side, null); remember(side, null); }}
    onKeyDown={(e: KeyboardEvent<HTMLDivElement>) => {
      const step = e.key === 'ArrowRight' ? 16 : e.key === 'ArrowLeft' ? -16 : 0;
      if (!step) return;
      e.preventDefault();
      const width = fit(current(e.currentTarget) + (side === 'left' ? step : -step));
      put(side, width);
      remember(side, width);
    }} />;
}
