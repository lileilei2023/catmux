import { memo, useState, type CSSProperties, type MouseEvent, type ReactNode } from 'react';
import type { GitState, Session, SessionStatus } from '@relay/shared';
import { formatAgo, formatWhen } from '../utils/format';
import { laneSummary, projectBadge, type MachineNode, type ProjectNode } from '../utils/projects';
import { useNow } from '../utils/useNow';
import { useHereName } from '../store/place';
import { Icon } from './Icon';
import { AGENT_META, AgentIcon } from './ModelEffortPicker';
import type { IconName } from './icons';

const CHATS_SHOWN = 5;

const SESSION_ICON: Record<SessionStatus, { icon: IconName; tone: string; label: string }> = {
  idle: { icon: 'CircleDashed', tone: 'dim', label: '空闲' },
  running: { icon: 'LoaderCircle', tone: 'blue spin', label: '运行中' },
  needs_you: { icon: 'ShieldAlert', tone: 'orange', label: '需要你' },
  done: { icon: 'CircleCheck', tone: 'green', label: '已完成' },
  error: { icon: 'CircleAlert', tone: 'red', label: '出错' },
  interrupted: { icon: 'CirclePause', tone: 'orange', label: '已中断' },
};

export interface TreeActions {
  /** Folds a project, or a chat with lane chats under it; both are remembered by id. */
  toggle: (id: string, open: boolean) => void;
  pickProject: (projectId: string) => void;
  newChat: (projectId: string) => void;
  pickSession: (sessionId: string) => void;
  projectMenu: (e: MouseEvent, node: ProjectNode, atButton: boolean) => void;
  sessionMenu: (e: MouseEvent, session: Session, atButton: boolean) => void;
  groupMenu: (e: MouseEvent, projectId: string, group: string, atButton: boolean) => void;
}

interface TreeProps {
  machines: MachineNode[];
  hidden: ProjectNode[];
  activeProjectId: string | null;
  activeSessionId: string | null;
  waiting: Set<string>;
  news: Set<string>;
  /** What the user folded or unfolded by hand; the rest follows from what is going on. */
  open: Record<string, boolean>;
  pinned: string[];
  searching: boolean;
  git: Record<string, GitState>;
  actions: TreeActions;
}

function Mark({ waiting, news }: { waiting: boolean; news: boolean }) {
  if (!waiting && !news) return null;
  const label = waiting ? '需要你' : '有新进展';
  return <span className={`dot task-mark ${waiting ? 'is-waiting' : ''}`} role="img" aria-label={label} title={label} />;
}

type Kids = Map<string, Session[]>;
const NO_KIDS: Kids = new Map();
const URGENCY: SessionStatus[] = ['needs_you', 'error', 'running', 'interrupted', 'idle', 'done'];

/** How many lane chats are at work and how many wait for you, said on a folded row. */
function LaneCount({ total, running, waiting }: { total: number; running: number; waiting: number }) {
  const label = [`${total} 条子对话`, running ? `${running} 条在做` : '', waiting ? `${waiting} 条需要你` : ''].filter(Boolean).join('，');
  return <span className="tree-lanes" role="img" aria-label={label} title={label}>
    {running > 0 && <span className="is-running"><Icon name="LoaderCircle" size={10} className="spin" />{running}</span>}
    {waiting > 0 && <span className="is-waiting"><Icon name="ShieldAlert" size={10} />{waiting}</span>}
    {!running && !waiting && <span>{total}</span>}
  </span>;
}

function Chat({ session: s, now, props, kids, sides, depth }: { session: Session; now: number; props: TreeProps; kids: Kids; sides: Kids; depth: number }) {
  // The chat and the ones opened next to it share this row, which tells of the one that needs a look most.
  const all = [s, ...sides.get(s.id) ?? []];
  const waitsFor = (x: Session) => !x.archived && (x.status === 'needs_you' || props.waiting.has(x.id));
  const status = all.map(x => x.status).sort((a, b) => URGENCY.indexOf(a) - URGENCY.indexOf(b))[0];
  const meta = SESSION_ICON[status] ?? SESSION_ICON.idle;
  const waits = all.some(waitsFor);
  const fresh = all.some(x => props.news.has(x.id));
  const used = Math.max(...all.map(x => x.last_active_at ?? x.created_at));
  const agents = [...new Set(all.map(x => x.agent_cli ?? 'claude'))];
  const names = agents.map(a => { const n = all.filter(x => (x.agent_cli ?? 'claude') === a).length; return `${AGENT_META[a].shortLabel}${n > 1 ? ` ${n} 个` : ''}`; }).join('、');
  const selected = props.activeSessionId === s.id;
  const under = kids.get(s.id) ?? [];
  const lanes = under.length ? laneSummary(s.id, kids, props.waiting) : null;
  const inside = Boolean(lanes && props.activeSessionId && lanes.ids.has(props.activeSessionId));
  // Unfolded by hand or folded by hand stays so; otherwise open while something under it is open or waits.
  const open = Boolean(lanes) && (props.open[s.id] ?? (inside || lanes!.waiting > 0));
  return <>
    <li className={['tree-chat', selected && 'sel', s.archived && 'is-archived', depth > 0 && 'is-lane', inside && !open && 'has-sel'].filter(Boolean).join(' ')}
      style={depth ? { '--depth': depth } as CSSProperties : undefined} onContextMenu={e => props.actions.sessionMenu(e, s, false)}>
      {lanes && <button type="button" className="tree-chev tree-fold" aria-expanded={open} aria-label={`${open ? '收起' : '展开'}「${s.title}」的子对话`}
        onClick={() => props.actions.toggle(s.id, !open)}><Icon name={open ? 'ChevronDown' : 'ChevronRight'} size={11} /></button>}
      <button type="button" className="tree-main" aria-current={selected || undefined} title={`${s.title}\n${names}\n${waits ? '需要你' : meta.label}，${formatWhen(used, now)}`}
        onClick={() => props.actions.pickSession(s.id)}>
        <Icon name={meta.icon} size={13} className={meta.tone} />
        <span className="tree-agents" role="img" aria-label={names}>{agents.map(a => <AgentIcon key={a} agent={a} size={13} />)}{all.length > agents.length && <small>{all.length}</small>}</span>
        {s.pinned && <Icon name="Pin" size={10} className="blue" />}
        <span className={`cut grow ${waits || fresh ? 'has-news' : ''}`}>{s.title}</span>
        {lanes && !open && <LaneCount {...lanes} />}
        <Mark waiting={waits} news={fresh} />
        <time>{formatAgo(used, now)}</time>
      </button>
      <span className="tree-tools"><button type="button" className="icon" aria-label={`「${s.title}」的更多操作`} onClick={e => props.actions.sessionMenu(e, s, true)}>
        <Icon name="MoreHorizontal" size={14} /></button></span>
    </li>
    {open && under.map(k => <Chat key={k.id} session={k} now={now} props={props} kids={kids} sides={sides} depth={depth + 1} />)}
  </>;
}

/** The newest few, the open one always among them, and a button for the rest. Lane chats come along under theirs. */
function Chats({ list, now, props, kids = NO_KIDS, sides = NO_KIDS }: { list: Session[]; now: number; props: TreeProps; kids?: Kids; sides?: Kids }) {
  const [all, setAll] = useState(false);
  const first = list.slice(0, CHATS_SHOWN);
  const active = props.activeSessionId;
  const open = active ? list.find(s => s.id === active || (kids.has(s.id) && laneSummary(s.id, kids, props.waiting).ids.has(active))) : undefined;
  const shown = all || props.searching ? list : open && !first.includes(open) ? [...first, open] : first;
  return <>
    {shown.map(s => <Chat key={s.id} session={s} now={now} props={props} kids={kids} sides={sides} depth={0} />)}
    {!props.searching && list.length > first.length && (all || list.length > shown.length) && <li><button type="button" className="tree-more" aria-expanded={all} onClick={() => setAll(!all)}>
      {all ? '收起' : `再显示 ${list.length - shown.length} 条`}</button></li>}
  </>;
}

function Folder({ icon, name, count, startOpen, onMenu, children }: {
  icon: IconName; name: string; count: number; startOpen: boolean; onMenu?: (e: MouseEvent, atButton: boolean) => void; children: ReactNode;
}) {
  const [choice, setChoice] = useState<boolean | null>(null);
  const open = choice ?? startOpen;
  return <li>
    <div className="tree-folder" onContextMenu={onMenu && (e => onMenu(e, false))}>
      <button type="button" className="tree-main" aria-expanded={open} onClick={() => setChoice(!open)}>
        <Icon name={open ? 'ChevronDown' : 'ChevronRight'} size={11} className="dim" /><Icon name={icon} size={12} className="dim" />
        <span className="cut">{name}</span><span className="tree-count">{count}</span></button>
      {onMenu && <span className="tree-tools"><button type="button" className="icon" aria-label={`分组「${name}」的更多操作`} onClick={e => onMenu(e, true)}>
        <Icon name="MoreHorizontal" size={13} /></button></span>}
    </div>
    {open && <ul>{children}</ul>}
  </li>;
}

function ProjectRow({ node, now, props }: { node: ProjectNode; now: number; props: TreeProps }) {
  const { project } = node;
  const active = props.activeProjectId === project.id;
  const open = props.searching || (props.open[project.id] ?? (active || node.waiting || node.news));
  const badge = projectBadge(project.name);
  const git = props.git[project.id];
  const branch = git && !git.error ? (git.detached ? git.sha?.slice(0, 7) : git.branch) : null;
  const hot = (id: string) => id === props.activeSessionId || props.waiting.has(id) || props.news.has(id);
  const live = (list: Session[]) => list.some(s => hot(s.id) || [...laneSummary(s.id, node.kids, props.waiting).ids].some(hot));
  const empty = !node.chats.length && !node.groups.length && !node.archived.length;
  return <li className="tree-project">
    <div className={`tree-head ${active ? 'is-active' : ''}`} onContextMenu={e => props.actions.projectMenu(e, node, false)}>
      <button type="button" className="tree-chev" aria-label={`${open ? '收起' : '展开'} ${project.name}`} aria-expanded={open}
        onClick={() => props.actions.toggle(project.id, !open)}><Icon name={open ? 'ChevronDown' : 'ChevronRight'} size={12} /></button>
      <button type="button" className="tree-main" aria-current={active || undefined} title={`${project.name}\n${project.cwd}${branch ? `\n分支 ${branch}` : ''}`}
        onClick={() => (active ? props.actions.toggle(project.id, !open) : props.actions.pickProject(project.id))}>
        <span className="tree-badge" style={{ background: `hsl(${badge.hue} 42% 89%)`, color: `hsl(${badge.hue} 45% 32%)` }} aria-hidden="true">{badge.text}</span>
        <span className="tree-name">{project.name}</span>
        <span className="tree-branch">{branch}</span>
        {props.pinned.includes(project.id) && <Icon name="Pin" size={10} className="dim" />}
        <Mark waiting={node.waiting} news={node.news} />
        {node.lastActive > 0 && <time>{formatAgo(node.lastActive, now)}</time>}
      </button>
      <span className="tree-tools">
        <button type="button" className="icon" aria-label={`在 ${project.name} 新建对话`} title="新建对话" onClick={() => props.actions.newChat(project.id)}><Icon name="Plus" size={14} /></button>
        <button type="button" className="icon" aria-label={`${project.name} 的更多操作`} title="更多" onClick={e => props.actions.projectMenu(e, node, true)}><Icon name="MoreHorizontal" size={14} /></button>
      </span>
    </div>
    {open && <ul className="tree-chats">
      <Chats list={node.chats} now={now} props={props} kids={node.kids} sides={node.sides} />
      {node.groups.map(([name, list]) => <Folder key={name} icon="Folder" name={name} count={list.length} startOpen={props.searching || live(list)}
        onMenu={(e, atButton) => props.actions.groupMenu(e, project.id, name, atButton)}><Chats list={list} now={now} props={props} kids={node.kids} sides={node.sides} /></Folder>)}
      {node.archived.length > 0 && <Folder icon="Archive" name="已归档" count={node.archived.length} startOpen={props.searching}>
        <Chats list={node.archived} now={now} props={props} kids={node.kids} sides={node.sides} /></Folder>}
      {empty && <li><button type="button" className="tree-more" onClick={() => props.actions.newChat(project.id)}>还没有对话，新建一个</button></li>}
    </ul>}
  </li>;
}

const HOST = { online: ['green', '已连接'], offline: ['red', '连不上'], error: ['red', '连接出错'], unknown: ['dim', '还没连过'] } as const;

/** All projects by machine, each with its chats. */
export const ProjectTree = memo(function ProjectTree(props: TreeProps) {
  const now = useNow(60_000);
  const [showHidden, setShowHidden] = useState(false);
  const hereName = useHereName();
  const { machines, hidden } = props;
  return <div className="recent">
    {machines.map(({ host, projects }) => {
      const [tone, label] = host ? HOST[host.status] ?? HOST.unknown : ['green', hereName];
      return <section key={host?.id ?? 'local'} aria-label={host?.name ?? hereName}>
        {machines.length > 1 && <h3 className="tree-machine" title={host ? `${host.username}@${host.host}${host.last_error ? `\n${host.last_error}` : ''}` : undefined}>
          <Icon name={host ? 'Server' : 'Laptop'} size={12} /><span className="cut">{host?.name ?? hereName}</span>
          {host && <span className={`dot ${tone}`} role="img" aria-label={label} title={label} />}
          <span className="tree-count push">{projects.length}</span></h3>}
        <ul>{projects.map(node => <ProjectRow key={node.project.id} node={node} now={now} props={props} />)}</ul>
      </section>;
    })}
    {!machines.length && <p className="small tree-empty">{props.searching ? '没有找到' : hidden.length ? '项目都藏起来了' : '还没有项目，点上面的加号添加'}</p>}
    {hidden.length > 0 && <section>
      <button type="button" className="tree-more is-hidden-toggle" aria-expanded={showHidden} onClick={() => setShowHidden(!showHidden)}>
        <Icon name={showHidden ? 'ChevronDown' : 'ChevronRight'} size={12} />已隐藏 {hidden.length}</button>
      {showHidden && <ul className="tree-hidden">{hidden.map(node => <ProjectRow key={node.project.id} node={node} now={now} props={props} />)}</ul>}
    </section>}
  </div>;
});
