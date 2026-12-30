import { useCallback, useEffect, useRef, useState } from 'react';
import type { AgentLimits, GitState, Project, Session } from '@relay/shared';
import { getGit, getLimits } from '../api/statusApi';

const AT_ONCE = 3;
const limitKey = (x: AgentLimits) => `${x.host_id ?? ''}:${x.agent}`;

/** Quotas and checkouts. The stream keeps them current; this reads them the first time and on demand. */
export function useStatus({ connected, projects, activeProjectId, session }: {
  connected: boolean;
  projects: Project[];
  activeProjectId: string | null;
  session: Session | null;
}) {
  const [limits, setLimits] = useState<AgentLimits[]>([]);
  const [gitBySession, setGitBySession] = useState<Record<string, GitState>>({});
  const [gitByProject, setGitByProject] = useState<Record<string, GitState>>({});

  // Again after a lost connection: what changed meanwhile was not streamed.
  useEffect(() => { if (connected) getLimits().then(setLimits, () => {}); }, [connected]);

  const refreshGit = useCallback(async (scope: 'sessions' | 'projects', id: string, fresh = true) => {
    const state = await getGit(scope, id, fresh);
    (scope === 'sessions' ? setGitBySession : setGitByProject)(prev => ({ ...prev, [id]: state }));
  }, []);

  const sessionId = session?.id;
  const running = session?.status === 'running';
  // On opening a chat, and when a turn begins or ends.
  useEffect(() => {
    if (sessionId) refreshGit('sessions', sessionId, false).catch(() => {});
  }, [sessionId, running, refreshGit]);

  // A few at a time, the open project first: each answer can cost an SSH round trip.
  const asked = useRef(new Set<string>());
  const waiting = useRef<string[]>([]);
  const busy = useRef(0);
  useEffect(() => {
    const next = () => {
      while (busy.current < AT_ONCE && waiting.current.length) {
        busy.current++;
        refreshGit('projects', waiting.current.shift()!, false).catch(() => {}).finally(() => { busy.current--; next(); });
      }
    };
    const ids = projects.map(p => p.id).sort((a, b) => Number(b === activeProjectId) - Number(a === activeProjectId));
    for (const id of ids) if (!asked.current.has(id)) { asked.current.add(id); waiting.current.push(id); }
    next();
  }, [projects, activeProjectId, refreshGit]);

  const onLimits = useCallback((data: AgentLimits) => {
    setLimits(prev => [...prev.filter(x => limitKey(x) !== limitKey(data)), data]);
  }, []);
  const onGit = useCallback((data: { sessionId: string | null; projectId: string; state: GitState }) => {
    // It names one chat or project; others can be in the same folder.
    const { state } = data;
    const same = (prev: Record<string, GitState>) =>
      Object.fromEntries(Object.entries(prev).map(([id, old]) => [id, old.path === state.path ? state : old]));
    setGitBySession(prev => ({ ...same(prev), ...(data.sessionId ? { [data.sessionId]: state } : {}) }));
    setGitByProject(prev => ({ ...same(prev), ...(data.sessionId ? {} : { [data.projectId]: state }) }));
  }, []);

  return { limits, gitBySession, gitByProject, refreshGit, onLimits, onGit };
}
