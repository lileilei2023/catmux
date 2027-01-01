import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent } from 'react';
import { commandQuery, findCommands, knownCommands, type AgentCli, type CommandList, type CommandSource, type SlashCommand } from '@relay/shared';
import { requestJson } from '../api/request';
import { Icon } from './Icon';

const FRESH_MS = 60_000;
const known = new Map<string, CommandList>();
const asked = new Map<string, number>();
const listeners = new Set<() => void>();
const subscribe = (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; };

/** `where` is "session=…" or "project=…". Read once someone is in the box, so that the list is there when "/" is typed. */
function useCommands(where: string | null, agent: AgentCli, wanted: boolean) {
  const key = where ? `${where}&agent=${agent}` : '';
  const list = useSyncExternalStore(subscribe, () => known.get(key));
  const [busy, setBusy] = useState('');
  useEffect(() => {
    if (!key || !wanted || Date.now() - (asked.get(key) ?? 0) < FRESH_MS) return;
    asked.set(key, Date.now());
    setBusy(key);
    requestJson<CommandList>(`/api/commands?${key}`).then(found => {
      known.set(key, found);
      listeners.forEach(fn => fn());
    }, () => asked.delete(key)).finally(() => setBusy(now => (now === key ? '' : now)));
  }, [key, wanted]);
  return { commands: list?.commands ?? knownCommands(agent), note: list?.note ?? null, busy: !!key && busy === key };
}

const SOURCE: Record<CommandSource, string> = { saidone: 'Saidone', builtin: '', project: '项目', user: '个人', plugin: '插件' };

/** The list over the message box while a command is being typed, as in the CLI itself. */
export function useCommandMenu({ where, agent, draft, off, onPick }: {
  where: string | null; agent: AgentCli; draft: string; off?: boolean;
  /** `run`: nothing more can be added, so it can go right away. */
  onPick: (command: SlashCommand, run: boolean) => void;
}) {
  const [focused, setFocused] = useState(false);
  const { commands, note, busy } = useCommands(off ? null : where, agent, focused);
  const query = off ? null : commandQuery(draft, agent);
  const [closed, setClosed] = useState('');
  const [active, setActive] = useState(0);
  const list = useRef<HTMLDivElement>(null);
  const found = useMemo(() => (query === null ? [] : findCommands(commands, query)), [commands, query]);
  useEffect(() => setActive(0), [query]);
  useEffect(() => { if (query === null) setClosed(''); }, [query]);
  const open = focused && query !== null && closed !== query && (found.length > 0 || busy);
  const now = Math.min(active, found.length - 1);
  useEffect(() => { if (open) list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' }); }, [now, open]);

  const pick = (command: SlashCommand, mayRun: boolean) => {
    const bare = command.source === 'saidone' || (command.source === 'builtin' && command.name.startsWith('/') && !command.hint);
    onPick(command, mayRun && bare);
  };
  /** True when the key was for the list. */
  function onKeyDown(e: KeyboardEvent): boolean {
    if (!open || e.nativeEvent.isComposing || e.altKey || e.ctrlKey || e.metaKey) return false;
    if (e.key === 'Escape') setClosed(query!);
    else if (!found.length) return false;
    else if (e.key === 'ArrowDown') setActive((now + 1) % found.length);
    else if (e.key === 'ArrowUp') setActive((now - 1 + found.length) % found.length);
    else if (e.key === 'Tab' && !e.shiftKey) pick(found[now], false);
    else if (e.key === 'Enter' && !e.shiftKey) {
      // Typed in full, Enter sends it, also when something could follow.
      if (found[now].name === query && found[now].source !== 'saidone') return false;
      pick(found[now], true);
    } else return false;
    e.preventDefault();
    e.stopPropagation();
    return true;
  }
  const menu = open && <div className="cmd-menu" role="listbox" aria-label="命令" ref={list} onMouseDown={e => e.preventDefault()}>
    {found.map((c, i) => <div key={c.name} role="option" aria-selected={i === now} className="cmd-row" title={c.description}
      onMouseMove={() => { if (i !== now) setActive(i); }} onClick={() => pick(c, true)}>
      <b>{c.name}</b>{c.hint && <span className="cmd-hint cut">{c.hint}</span>}
      <span className="cmd-about cut">{c.description}</span>
      {SOURCE[c.source] && <small>{SOURCE[c.source]}</small>}
    </div>)}
    {(busy || note) && <div className="cmd-note">{busy ? <><Icon name="LoaderCircle" size={12} className="spin" /> 正在读取这台设备上的技能…</> : note}</div>}
  </div>;
  return { menu, onKeyDown, box: { onFocus: () => setFocused(true), onBlur: () => setFocused(false) }, commands };
}
