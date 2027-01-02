// The part of a pipeline before requirements are split, as blocks: a box to take them from, and a row to
// put them in, left to right for one after another, one above another for side by side. Mouse, touch (hold
// to pick up) and keyboard all go through the same placing, and the same rules say why something cannot be.

import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';
import {
  PLAN_INFO, findCell, newPlanStep, putCell, researchGroup, takeCell, whyNot, withIds, cellLabel,
  type DefinitionDraft, type MyBlock, type PlanCell, type PlanGroup, type PlanSpot, type PlanStep,
} from '@relay/shared';
import { useRelay } from '../../store/RelayContext';
import { Icon } from '../Icon';
import type { IconName } from '../icons';
import { GroupSettings, NewBlockForm, Popover, StepSettings, stepTitle, type NewKind } from './BlockPop';

const ICON = { ask: 'WandSparkles', wait: 'CircleAlert', split: 'Workflow', group: 'Workflow' } as const satisfies Record<string, IconName>;
const TONE = { ask: 'ai', wait: 'you', split: 'ai', group: 'mix' } as const;
const WHO = { same: '当前对话', claude: 'Claude', codex: 'Codex' } as const;
/** How long a finger rests before a block comes along; a swipe until then still scrolls. */
const HOLD = 350;

const todo = (x: PlanStep) => x.kind === 'ask' && !x.prompt?.trim();
const sum = (x: PlanStep) => (x.kind === 'ask' ? (x.prompt ? `${WHO[x.agent ?? 'claude']} ${x.prompt}` : '点开写要做什么')
  : x.prompt || PLAN_INFO[x.kind].hint);

/** A block under the pointer, while it is dragged. */
interface Drag { node: PlanCell; x: number; y: number; why: string | null; mark: PlanSpot | null }
type Open = { id: string } | { gap: PlanSpot } | { making: true } | null;

export function PlanBoard({ draft, change, myBlocks, keepBlock, forgetBlock, lanes }: {
  draft: DefinitionDraft;
  change: (next: DefinitionDraft) => void;
  myBlocks: MyBlock[];
  /** Saved by name; false when it was not (yet), for example because one has to be picked. */
  keepBlock: (name: string, block: PlanStep) => Promise<boolean>;
  forgetBlock: (block: MyBlock) => void;
  /** Every lane and the whole train, below the plan. Nothing of the plan can be put there. */
  lanes: ReactNode;
}) {
  const { showToast } = useRelay();
  const [open, setOpen] = useState<Open>(null);
  const [drag, setDrag] = useState<Drag | null>(null);
  const [said, setSaid] = useState('');
  const root = useRef<HTMLDivElement>(null);
  /** Brought into view once it is drawn. */
  const land = useRef<string | null>(null);
  const dragged = useRef(false);
  const plan = draft.plan;
  const has = (kind: string) => plan.some(c => c.kind === kind);
  const openId = open && 'id' in open ? open.id : null;
  const opened = openId ? findCell(plan, openId) : null;

  useEffect(() => {
    const id = land.current;
    if (!id) return;
    const card = root.current?.querySelector<HTMLElement>(`[data-id="${id}"]`);
    if (!card) return;
    land.current = null;
    card.scrollIntoView({ block: 'center', inline: 'center' });
    card.classList.add('is-new');
    window.setTimeout(() => card.classList.remove('is-new'), 1600);
  });

  const close = () => {
    const back = open && ('id' in open ? `[data-id="${open.id}"]` : 'gap' in open ? `[data-gap="${open.gap.ref} ${open.gap.pos}"]` : '[data-make]');
    setOpen(null);
    if (back) root.current?.querySelector<HTMLElement>(back)?.focus({ preventScroll: true });
  };

  const withPlan = (next: PlanCell[]): DefinitionDraft => ({ ...draft, plan: next });
  const refused = (next: PlanCell[]) => whyNot(draft, withPlan(next));
  /** Puts it there, or says why not. */
  function place(node: PlanCell, spot: PlanSpot, words?: string): boolean {
    const next = putCell(plan, node, spot);
    if (next === plan) return false;
    const why = refused(next);
    if (why) { showToast(why); setSaid(why); return false; }
    change(withPlan(next));
    land.current = node.id;
    setSaid(words ?? `${stepTitle(node)}放好了`);
    return true;
  }

  /** A new block from the box, each time with a number of its own. */
  function fresh(key: string): PlanCell {
    if (key === 'combo') return researchGroup();
    if (key.startsWith('mine:')) {
      const saved = myBlocks.find(x => x.id === key.slice(5))!;
      return withIds({ plan: [{ ...saved.block, name: saved.name, on: true, id: '' } as PlanStep], lane: [], train: [] }).plan[0];
    }
    const step = newPlanStep(key as PlanStep['kind']);
    return key === 'ask' ? { ...step, agent: 'claude' } : step;
  }

  /** The last place where it can go, which is before the split; or why there is none. */
  function room(node: PlanCell): { spot?: PlanSpot; why?: string } {
    if (!plan.length) { const why = refused([node]); return why ? { why } : { spot: { ref: null, pos: 'end' } }; }
    let first: string | undefined;
    for (const cell of [...plan].reverse()) {
      for (const pos of ['after', 'before'] as const) {
        const spot: PlanSpot = { ref: cell.id, pos };
        const why = refused(putCell(plan, node, spot));
        if (!why) return { spot };
        first ??= why;
      }
    }
    return { why: first };
  }

  function add(node: PlanCell, spot?: PlanSpot) {
    const at = spot ? { spot } : room(node);
    if (!at.spot) { showToast(at.why ?? '放不下'); return; }
    // One that still needs words is opened, so that they can be written at once.
    if (place(node, at.spot, `${stepTitle(node)}加进了拆需求前`)) setOpen(node.kind === 'group' ? null : { id: node.id });
    else setOpen(null);
  }

  function remove(id: string) {
    const next = takeCell(plan, id).plan;
    const why = refused(next);
    if (why) { showToast(why); return; }
    change(withPlan(next));
    setOpen(null);
    setSaid('删掉了，可以撤销');
  }

  /** Changes what is written in a block; no rules, so that half a sentence can stand. */
  const patch = (id: string, how: (x: PlanCell | PlanStep) => PlanCell | PlanStep) => change(withPlan(plan.map(c => (c.id === id ? how(c) as PlanCell
    : c.kind === 'group' ? { ...c, steps: c.steps.map(s => (s.id === id ? how(s) as PlanStep : s)) } : c))));
  const clean = <T extends object>(x: T): T => Object.fromEntries(Object.entries(x).filter(([, v]) => v !== undefined)) as T;

  async function create(kind: NewKind, name: string, body: string) {
    if (!name) { showToast('先起个名字'); return; }
    if (!body) { showToast(`还没写「${kind === 'ask' ? '做什么' : '要我看什么'}」`); return; }
    const node = { ...fresh(kind), name, prompt: body } as PlanStep;
    const at = room(node);
    if (!at.spot) { showToast(at.why ?? '放不下'); return; }
    const { id: _, on: __, ...block } = node;
    if (!await keepBlock(name, { ...block, on: true, id: '' })) return;
    add(node, at.spot);
  }

  // ---- Dragging ----

  const live = useRef({ plan, draft, change, place });
  live.current = { plan, draft, change, place };

  /** Where the pointer is: a place in the plan, or why there is none, or nothing at all. */
  function aim(x: number, y: number, node: PlanCell): { mark: PlanSpot | null; why: string | null } {
    const { plan, draft } = live.current;
    const stage = [...root.current!.querySelectorAll<HTMLElement>('[data-seg]')].find(s => {
      const r = s.getBoundingClientRect();
      return y >= r.top && y <= r.bottom && x >= r.left && x <= r.right;
    });
    if (!stage) return { mark: null, why: null };
    const seg = stage.dataset.seg as 'plan' | 'lane' | 'train';
    if (seg !== 'plan') {
      // The same rules as for a save say what is wrong with it there.
      const taken = takeCell(plan, node.id).plan;
      return { mark: null, why: whyNot(draft, { ...draft, plan: taken, [seg]: [...draft[seg], node] } as DefinitionDraft) };
    }
    let best: HTMLElement | null = null; let near = Infinity;
    for (const el of stage.querySelectorAll<HTMLElement>('[data-row]')) {
      const r = el.getBoundingClientRect();
      const far = x < r.left ? r.left - x : x > r.right ? x - r.right : 0;
      if (far < near) { near = far; best = el; }
    }
    let spot: PlanSpot = { ref: null, pos: 'end' };
    if (best) {
      const r = best.getBoundingClientRect(); const ref = best.dataset.row!; const side = r.width * .2;
      const beside = ref !== node.id && x > r.left + side && x < r.right - side;
      spot = { ref, pos: beside ? 'par' : x < r.left + r.width / 2 ? 'before' : 'after' };
    }
    const next = putCell(plan, node, spot);
    if (next === plan) return { mark: null, why: null };
    const why = whyNot(draft, { ...draft, plan: next });
    return { mark: why ? null : spot, why };
  }

  function grab(e: ReactPointerEvent) {
    dragged.current = false;
    if (e.button) return;
    const target = e.target as HTMLElement;
    const piece = target.closest<HTMLElement>('[data-new]');
    const card = target.closest<HTMLElement>('[data-mov]');
    if (!piece && !card) return;
    const node = piece ? fresh(piece.dataset.new!) : findCell(plan, card!.dataset.mov!)!.node as PlanCell;
    const start = { x: e.clientX, y: e.clientY };
    const pointer = e.pointerId;
    const mouse = e.pointerType === 'mouse';
    let on = false; let last = start; let hold = 0; let spot: PlanSpot | null = null;
    const show = (x: number, y: number) => {
      const at = aim(x, y, node);
      spot = at.mark;
      setDrag({ node, x, y, ...at });
    };
    const lift = () => { on = true; dragged.current = true; setOpen(null); show(last.x, last.y); };
    const move = (ev: PointerEvent) => {
      if (ev.pointerId !== pointer) return;
      last = { x: ev.clientX, y: ev.clientY };
      const far = Math.hypot(ev.clientX - start.x, ev.clientY - start.y);
      // A finger that moves before the hold is over is scrolling, not dragging.
      if (!on) { if (far > 6) { if (mouse) lift(); else end(); } return; }
      show(ev.clientX, ev.clientY);
      const row = document.elementFromPoint(ev.clientX, ev.clientY)?.closest<HTMLElement>('.pb-flow');
      if (row) {
        const r = row.getBoundingClientRect();
        if (ev.clientX > r.right - 40) row.scrollLeft += 12; else if (ev.clientX < r.left + 40) row.scrollLeft -= 12;
      }
      const page = root.current?.closest<HTMLElement>('.page');
      if (ev.clientY > window.innerHeight - 50) page?.scrollBy(0, 12); else if (ev.clientY < 90) page?.scrollBy(0, -12);
    };
    const still = (ev: TouchEvent) => { if (on) ev.preventDefault(); };
    const key = (ev: KeyboardEvent) => { if (ev.key === 'Escape') { end(); window.setTimeout(() => { dragged.current = false; }, 0); } };
    function end() {
      window.clearTimeout(hold);
      document.removeEventListener('pointermove', move);
      document.removeEventListener('pointerup', up);
      document.removeEventListener('pointercancel', end);
      document.removeEventListener('touchmove', still);
      document.removeEventListener('keydown', key);
      setDrag(null);
    }
    function up(ev: PointerEvent) {
      if (ev.pointerId !== pointer) return;
      end();
      if (!on) return;
      const at = aim(ev.clientX, ev.clientY, node);
      if (at.mark) { if (live.current.place(node, at.mark) && piece && node.kind !== 'group' && todo(node)) setOpen({ id: node.id }); }
      else if (at.why) showToast(at.why);
      // The click that follows a drag is not a click.
      window.setTimeout(() => { dragged.current = false; }, 0);
    }
    if (!mouse) hold = window.setTimeout(lift, HOLD);
    document.addEventListener('pointermove', move);
    document.addEventListener('pointerup', up);
    document.addEventListener('pointercancel', end);
    document.addEventListener('touchmove', still, { passive: false });
    document.addEventListener('keydown', key);
  }

  // ---- Drawing ----

  const marked = (id: string, pos: PlanSpot['pos']) => (drag?.mark?.ref === id && drag.mark.pos === pos ? ` is-${pos}` : '');

  const card = (x: PlanStep) => <button key={x.id} type="button" data-id={x.id} data-mov={x.kind === 'split' ? undefined : x.id} aria-haspopup="dialog" aria-expanded={openId === x.id}
    className={`pb-card is-${TONE[x.kind]}${x.kind === 'split' ? ' is-fixed' : ''}${todo(x) ? ' is-todo' : ''}${x.on ? '' : ' is-off'}${drag?.node.id === x.id ? ' is-gone' : ''}`}
    onClick={() => {
      if (dragged.current) return;
      // In a narrow window the settings cover the lower half: the block is moved above them.
      if (openId !== x.id && window.innerWidth <= 900) land.current = x.id;
      setOpen(openId === x.id ? null : { id: x.id });
    }}>
    <span className="pb-title"><span className="pb-ic"><Icon name={ICON[x.kind]} size={13} /></span><b>{cellLabel(x)}</b></span>
    <span className="pb-sum">{sum(x)}</span>
  </button>;

  const gap = (spot: PlanSpot) => <div className="pb-gap"><button type="button" className="pb-plus" data-gap={`${spot.ref} ${spot.pos}`} aria-label="在这里加一块" aria-haspopup="dialog"
    onClick={() => setOpen({ gap: spot })}><Icon name="Plus" size={11} /></button></div>;

  const piece = (key: string, name: string, tone: string, icon: IconName, why?: string | null) =>
    <button type="button" className={`pb-piece is-${tone}`} data-new={key} aria-disabled={why ? true : undefined} title={why ?? undefined}
      onClick={() => {
        if (dragged.current) return;
        if (why) { showToast(why); return; }
        add(fresh(key), open && 'gap' in open ? open.gap : undefined);
      }}>
      <span className="pb-ic"><Icon name={icon} size={13} /></span><span className="cut">{name}</span>
    </button>;

  const pieces: Array<{ key: string; name: string; tone: string; icon: IconName }> = [
    ...myBlocks.filter(x => x.block.kind === 'ask' || x.block.kind === 'wait').map(x => ({ key: `mine:${x.id}`, name: x.name, tone: TONE[x.block.kind as NewKind], icon: ICON[x.block.kind as NewKind] })),
    { key: 'ask', name: PLAN_INFO.ask.label, tone: TONE.ask, icon: ICON.ask },
    { key: 'wait', name: PLAN_INFO.wait.label, tone: TONE.wait, icon: ICON.wait },
    ...(has('split') ? [] : [{ key: 'split', name: PLAN_INFO.split.label, tone: TONE.split, icon: ICON.split }]),
    { key: 'combo', name: '两家同时调研', tone: TONE.group, icon: ICON.group },
  ];
  const part = (title: string, hint: string, keys: string[]) => <section><h4>{title}<span>{hint}</span></h4><ul>
    {pieces.filter(x => keys.includes(x.key)).map(x => <li key={x.key}>{piece(x.key, x.name, x.tone, x.icon)}</li>)}</ul></section>;
  const mine = pieces.filter(x => x.key.startsWith('mine:'));

  /** What a step can do from its settings, by keyboard as well. */
  function actions(at: NonNullable<ReturnType<typeof findCell>>) {
    const node = at.node; const row = at.row; const inGroup = at.k !== undefined;
    const move = (spot: PlanSpot, words: string) => { if (place(node as PlanCell, spot, words)) land.current = node.id; };
    const act = (label: string, work: () => void) => <button type="button" className="textbtn" onClick={work}>{label}</button>;
    return <div className="pb-acts">
      {!inGroup && act('前移', () => (at.i ? move({ ref: plan[at.i - 1].id, pos: 'before' }, '前移了一位') : showToast('已经在最前面')))}
      {!inGroup && act('后移', () => (at.i < plan.length - 1 ? move({ ref: plan[at.i + 1].id, pos: 'after' }, '后移了一位') : showToast('已经在最后')))}
      {!inGroup && node.kind !== 'group' && act('和前一块同时做', () => (at.i ? move({ ref: plan[at.i - 1].id, pos: 'par' }, '和前一块同时做') : showToast('前面没有别的块')))}
      {(inGroup || node.kind === 'group' || node.kind === 'ask') && act('再加一件同时做', () => setOpen({ gap: { ref: row.id, pos: 'par' } }))}
      {inGroup && act('单独做', () => move({ ref: row.id, pos: 'after' }, '改成单独做'))}
      {(node.kind === 'ask' || node.kind === 'wait') && act('存成我的积木', () => {
        const name = node.name?.trim();
        if (!name) { showToast('先给它起个名字'); return; }
        const { id: _, on: __, ...block } = node;
        void keepBlock(name, { ...block, on: true, id: '' });
      })}
      <button type="button" className="textbtn red" onClick={() => remove(node.id)}>删掉</button>
    </div>;
  }

  let popover: ReactNode = null;
  if (open && 'making' in open) {
    popover = <Popover label="新建积木" owner="make" anchor={() => root.current!.querySelector('[data-make]')}><NewBlockForm create={(...x) => void create(...x)} /></Popover>;
  } else if (open && 'gap' in open) {
    const spot = open.gap;
    popover = <Popover label="加一块" owner={`gap ${spot.ref} ${spot.pos}`} anchor={() => root.current!.querySelector(`[data-gap="${spot.ref} ${spot.pos}"]`) ?? root.current!.querySelector(`[data-row="${spot.ref}"]`)}>
      <p className="small">{spot.pos === 'par' ? '同时再做一件' : '在这里加一块'}</p>
      {pieces.map(x => {
        const why = refused(putCell(plan, fresh(x.key), spot));
        return <div key={x.key}>{piece(x.key, x.name, x.tone, x.icon, why)}{why && <p className="small pb-why">{why}</p>}</div>;
      })}
    </Popover>;
  } else if (opened) {
    const node = opened.node;
    popover = <Popover label="设置" owner={node.id} anchor={() => root.current!.querySelector(`[data-id="${node.id}"]`)}>
      {node.kind === 'group'
        ? <GroupSettings group={node as PlanGroup} change={p => patch(node.id, x => ({ ...x, gather: clean({ ...(x as PlanGroup).gather, ...p }) } as PlanGroup))} />
        : <StepSettings step={node as PlanStep} change={p => patch(node.id, x => clean({ ...x, ...p } as PlanStep))} />}
      {node.kind === 'split' ? <p className="small">这一步必须有，放在最后。</p> : actions(opened)}
      <button type="button" className="btn tiny pb-done" onClick={close}>好了</button>
    </Popover>;
  }

  return <div ref={root} className={`pb${popover ? ' has-pop' : ''}${drag ? ' is-dragging' : ''}`} onPointerDown={e => {
    const t = e.target as HTMLElement;
    // What the model picker opens is drawn outside of here, and does not close anything.
    if (open && root.current!.contains(t) && !t.closest('.pb-pop, [data-id], [data-gap], [data-make]')) setOpen(null);
    grab(e);
  }} onKeyDown={e => { if (e.key === 'Escape' && open) { e.stopPropagation(); close(); } }} onContextMenu={e => { if ((e.target as HTMLElement).closest('[data-new], [data-mov]')) e.preventDefault(); }}>
    <aside className="pb-kit" aria-label="积木箱">
      <button type="button" className="btn pb-make" data-make aria-haspopup="dialog" onClick={() => setOpen({ making: true })}><Icon name="Plus" size={13} />新建积木</button>
      {mine.length > 0 && <section><h4>我的积木</h4><ul>{mine.map(x => <li key={x.key}>{piece(x.key, x.name, x.tone, x.icon)}
        <button type="button" className="icon pb-forget" aria-label={`从积木箱删掉 ${x.name}`} onClick={() => forgetBlock(myBlocks.find(b => `mine:${b.id}` === x.key)!)}><Icon name="X" size={12} /></button></li>)}</ul></section>}
      {part('AI 来做', '花 token', ['ask', 'split'])}
      {part('等你', '会停下来', ['wait'])}
      {part('搭好的组合', '', ['combo'])}
    </aside>
    <div className="pb-desk">
      <section className="pb-stage" data-seg="plan" aria-label="拆需求前">
        <h3>拆需求前<span>每批走一次。左右是先后，上下是同时做</span></h3>
        <div className="pb-flow">
          {plan.length ? gap({ ref: plan[0].id, pos: 'before' }) : <div className="pb-empty" data-gap="null end">
            <p className="small">这一段空着：一句话直接拆成需求。把积木拖进来，或点左边的积木。</p></div>}
          {plan.map(cell => <div key={cell.id} className="pb-slot">
            {cell.kind === 'group'
              ? <div data-row={cell.id} className={`pb-step pb-many${marked(cell.id, 'before')}${marked(cell.id, 'after')}${marked(cell.id, 'par')}${cell.on ? '' : ' is-off'}${drag?.node.id === cell.id ? ' is-gone' : ''}`}>
                <div className="pb-cards">{cell.steps.map(card)}</div>
                <button type="button" className="pb-join" data-id={cell.id} data-mov={cell.id} aria-haspopup="dialog" aria-expanded={openId === cell.id}
                  onClick={() => { if (!dragged.current) setOpen(openId === cell.id ? null : { id: cell.id }); }}>
                  {WHO[cell.gather.agent ?? 'claude']} 合成「{cell.gather.name?.trim() || '汇总'}」</button>
              </div>
              : <div data-row={cell.id} className={`pb-step${marked(cell.id, 'before')}${marked(cell.id, 'after')}${marked(cell.id, 'par')}`}>{card(cell)}</div>}
            {gap({ ref: cell.id, pos: 'after' })}
          </div>)}
        </div>
      </section>
      {lanes}
    </div>
    {popover}
    {drag && <div className="pb-ghost" aria-hidden="true" style={{ left: Math.max(8, Math.min(drag.x + 12, window.innerWidth - 290)), top: drag.y + 12 }}>
      <b>{stepTitle(drag.node)}</b>{drag.why && <small>{drag.why}</small>}</div>}
    <span className="sr-only" aria-live="polite">{said}</span>
  </div>;
}
