import { requestJson } from './request';
import type {
  Artifact,
  ArtifactsListResponse,
  CreateArtifactRequest,
  CreateProjectRequest,
  CreateRemoteHostRequest,
  CreateSessionRequest,
  CreateSessionResponse,
  EventsQueryResponse,
  ForkSessionRequest,
  HealthResponse,
  InsightsResponse,
  NeedsYouItem,
  NeedsYouListResponse,
  Project,
  ProjectsListResponse,
  ReadFileResponse,
  RemoteHost,
  RemoteHostsListResponse,
  RenameSessionGroupRequest,
  ResolveNeedsYouRequest,
  RevertFileResponse,
  RollbackSessionRequest,
  RollbackSessionResponse,
  Session,
  SessionDiffResponse,
  SessionEvent,
  SessionsListResponse,
  SseEnvelope,
  UpdateArtifactRequest,
  UpdateProjectRequest,
  UpdateRemoteHostRequest,
  UpdateSessionRequest,
  FlowMode,
  EjectResult,
  RevertResult,
  Train,
  TrainManual,
} from '@relay/shared';

export type SseConnectionState = 'connected' | 'connecting' | 'disconnected';

export interface DirectoryPreview {
  base: string;
  directories: string[];
  truncated: boolean;
}

/** Whose folder a file is in: a chat may work in a worktree of its own. */
export type FileScope = 'sessions' | 'projects';

export class RelayApiClient {
  async previewDirectories(
    request: Omit<CreateRemoteHostRequest, 'name'> & { path: string }, signal: AbortSignal,
  ): Promise<DirectoryPreview> {
    return requestJson('/api/remote-hosts/directories', {
      method: 'POST', body: JSON.stringify(request), signal,
    });
  }

  // ---- Changing what a train carries ----

  /** What would be affected, and why it cannot be done. */
  getTrainManual = (trainId: string) => requestJson<TrainManual>(`/api/trains/${encodeURIComponent(trainId)}/manual`);
  ejectLane = (trainId: string, taskId: string) =>
    requestJson<EjectResult>(`/api/trains/${encodeURIComponent(trainId)}/eject/${encodeURIComponent(taskId)}`, { method: 'POST', body: '{}' });
  cancelTrain = (trainId: string) => requestJson<Train>(`/api/trains/${encodeURIComponent(trainId)}/cancel`, { method: 'POST', body: '{}' });

  /** Without a lane it is the whole train. */
  revertTrain = (trainId: string, taskId?: string) => requestJson<RevertResult>(`/api/trains/${encodeURIComponent(trainId)}/revert`,
    { method: 'POST', body: JSON.stringify(taskId ? { task_id: taskId } : {}) });

  async getHealth(): Promise<HealthResponse> {
    return requestJson<HealthResponse>('/api/health');
  }

  async listProjects(): Promise<Project[]> {
    const data = await requestJson<ProjectsListResponse | Project[]>('/api/projects');
    return Array.isArray(data) ? data : data.items ?? [];
  }

  async createProject(req: CreateProjectRequest): Promise<Project> {
    const res = await requestJson<Project | { project: Project }>('/api/projects', {
      method: 'POST',
      body: JSON.stringify(req),
    });
    return 'project' in res ? res.project : res;
  }

  async updateProject(id: string, req: UpdateProjectRequest): Promise<Project> {
    const res = await requestJson<Project | { project: Project }>(
      `/api/projects/${encodeURIComponent(id)}`,
      {
        method: 'PATCH',
        body: JSON.stringify(req),
      },
    );
    return 'project' in res ? res.project : res;
  }

  async deleteProject(
    id: string,
  ): Promise<{ ok: boolean; id: string; deletedSessionIds?: string[] }> {
    const res = await requestJson<{ ok?: boolean; id?: string; deletedSessionIds?: string[] }>(
      `/api/projects/${encodeURIComponent(id)}`,
      { method: 'DELETE' },
    );
    return {
      ok: res.ok ?? true,
      id: res.id ?? id,
      deletedSessionIds: res.deletedSessionIds,
    };
  }

  async listSessions(projectId?: string): Promise<Session[]> {
    const q = projectId ? `?projectId=${encodeURIComponent(projectId)}` : '';
    const data = await requestJson<SessionsListResponse | Session[]>(`/api/sessions${q}`);
    return Array.isArray(data) ? data : data.items ?? [];
  }

  async createSession(req: CreateSessionRequest): Promise<CreateSessionResponse> {
    const res = await requestJson<CreateSessionResponse | Session>('/api/sessions', {
      method: 'POST',
      body: JSON.stringify(req),
    });
    if ('id' in res && 'project_id' in res) {
      return { session: res };
    }
    return res;
  }

  async updateSession(id: string, req: UpdateSessionRequest): Promise<Session> {
    const res = await requestJson<Session | { session: Session }>(
      `/api/sessions/${encodeURIComponent(id)}`,
      {
        method: 'PATCH',
        body: JSON.stringify(req),
      },
    );
    return 'session' in res ? res.session : res;
  }

  async deleteSession(id: string): Promise<{ ok: boolean; id: string }> {
    const res = await requestJson<{ ok?: boolean; id?: string }>(
      `/api/sessions/${encodeURIComponent(id)}`,
      { method: 'DELETE' },
    );
    return { ok: res.ok ?? true, id: res.id ?? id };
  }

  async forkSession(id: string, req?: ForkSessionRequest): Promise<CreateSessionResponse> {
    const res = await requestJson<CreateSessionResponse | Session>(
      `/api/sessions/${encodeURIComponent(id)}/fork`,
      {
        method: 'POST',
        body: JSON.stringify(req ?? {}),
      },
    );
    if ('id' in res && 'project_id' in res) {
      return { session: res };
    }
    return res;
  }

  async rollbackSession(
    id: string,
    req?: RollbackSessionRequest,
  ): Promise<RollbackSessionResponse> {
    return requestJson<RollbackSessionResponse>(
      `/api/sessions/${encodeURIComponent(id)}/rollback`,
      {
        method: 'POST',
        body: JSON.stringify(req ?? {}),
      },
    );
  }

  async renameSessionGroup(
    req: RenameSessionGroupRequest,
  ): Promise<{ ok: boolean; items: Session[] }> {
    const res = await requestJson<{ ok?: boolean; items?: Session[] }>(
      '/api/sessions/groups/rename',
      {
        method: 'POST',
        body: JSON.stringify(req),
      },
    );
    return { ok: res.ok ?? true, items: res.items ?? [] };
  }

  async revertSessionFile(id: string, path: string): Promise<RevertFileResponse> {
    return requestJson<RevertFileResponse>(
      `/api/sessions/${encodeURIComponent(id)}/git/revert-file`,
      {
        method: 'POST',
        body: JSON.stringify({ path }),
      },
    );
  }

  async getSessionEvents(sessionId: string, afterId?: number): Promise<SessionEvent[]> {
    const q = afterId ? `?afterId=${afterId}` : '';
    const res = await requestJson<EventsQueryResponse | SessionEvent[]>(
      `/api/sessions/${encodeURIComponent(sessionId)}/events${q}`,
    );
    return Array.isArray(res) ? res : res.events ?? [];
  }

  async sendMessage(sessionId: string, text: string, flow?: FlowMode): Promise<void> {
    await requestJson(`/api/sessions/${encodeURIComponent(sessionId)}/messages`, {
      method: 'POST',
      body: JSON.stringify({ text, flow }),
    });
  }

  async abortSession(sessionId: string): Promise<void> {
    await requestJson(`/api/sessions/${encodeURIComponent(sessionId)}/abort`, {
      method: 'POST',
      body: JSON.stringify({}),
    });
  }

  async connectTerminal(sessionId: string): Promise<void> {
    await requestJson(`/api/sessions/${encodeURIComponent(sessionId)}/terminal/connect`, { method: 'POST' });
  }

  async getTerminalScreen(sessionId: string): Promise<{
    data: string; active: boolean; sequence: number; cols: number; rows: number;
  }> {
    return requestJson(`/api/sessions/${encodeURIComponent(sessionId)}/terminal?screen=1`);
  }

  async sendTerminalInput(sessionId: string, data: string): Promise<void> {
    await requestJson(`/api/sessions/${encodeURIComponent(sessionId)}/terminal/input`, {
      method: 'POST',
      body: JSON.stringify({ data }),
    });
  }

  async resizeTerminal(sessionId: string, cols: number, rows: number): Promise<void> {
    await requestJson(`/api/sessions/${encodeURIComponent(sessionId)}/terminal/resize`, {
      method: 'POST',
      body: JSON.stringify({ cols, rows }),
    });
  }

  async listNeedsYou(): Promise<NeedsYouListResponse> {
    const res = await requestJson<NeedsYouListResponse | NeedsYouItem[]>('/api/needs-you');
    if (Array.isArray(res)) {
      return {
        items: res,
        pendingCount: res.filter((x) => x.status === 'pending').length,
      };
    }
    return res;
  }

  async resolveNeedsYou(id: string, req: ResolveNeedsYouRequest): Promise<NeedsYouItem> {
    const res = await requestJson<NeedsYouItem | { item: NeedsYouItem }>(
      `/api/needs-you/${encodeURIComponent(id)}/resolve`,
      {
        method: 'POST',
        body: JSON.stringify(req),
      },
    );
    return 'item' in res ? res.item : res;
  }

  async getSessionDiff(sessionId: string): Promise<SessionDiffResponse> {
    return requestJson<SessionDiffResponse>(
      `/api/sessions/${encodeURIComponent(sessionId)}/diff`,
    );
  }

  async getSessionArtifacts(sessionId: string): Promise<Artifact[]> {
    const res = await requestJson<ArtifactsListResponse | Artifact[]>(
      `/api/sessions/${encodeURIComponent(sessionId)}/artifacts`,
    );
    return Array.isArray(res) ? res : res.artifacts ?? [];
  }

  async createArtifact(sessionId: string, req: CreateArtifactRequest): Promise<Artifact> {
    const res = await requestJson<Artifact | { artifact: Artifact }>(
      `/api/sessions/${encodeURIComponent(sessionId)}/artifacts`,
      {
        method: 'POST',
        body: JSON.stringify(req),
      },
    );
    return 'artifact' in res ? res.artifact : res;
  }

  async updateArtifact(artifactId: number, req: UpdateArtifactRequest): Promise<Artifact> {
    const res = await requestJson<Artifact | { artifact: Artifact }>(
      `/api/artifacts/${encodeURIComponent(String(artifactId))}`,
      {
        method: 'PATCH',
        body: JSON.stringify(req),
      },
    );
    return 'artifact' in res ? res.artifact : res;
  }

  async deleteArtifact(artifactId: number): Promise<{ ok: boolean; id: number }> {
    const res = await requestJson<{ ok?: boolean; id?: number }>(
      `/api/artifacts/${encodeURIComponent(String(artifactId))}`,
      { method: 'DELETE' },
    );
    return { ok: res.ok ?? true, id: res.id ?? artifactId };
  }

  async readFile(scope: FileScope, id: string, filePath: string, root?: 'main'): Promise<ReadFileResponse> {
    return requestJson<ReadFileResponse>(
      `/api/${scope}/${encodeURIComponent(id)}/file?path=${encodeURIComponent(filePath)}${root ? `&root=${root}` : ''}`,
    );
  }

  async readArtifactFile(session: string, artifact: number): Promise<ReadFileResponse> {
    return requestJson(`/api/sessions/${encodeURIComponent(session)}/artifact-file/${artifact}`);
  }

  async getInsightsToday(projectId?: string | null): Promise<InsightsResponse> {
    const q = projectId ? `?projectId=${encodeURIComponent(projectId)}` : '';
    return requestJson<InsightsResponse>(`/api/insights/today${q}`);
  }

  // ---- Remote SSH Hosts (Wave 4) ----

  async listRemoteHosts(): Promise<RemoteHostsListResponse> {
    const res = await requestJson<RemoteHostsListResponse | RemoteHost[]>('/api/remote-hosts');
    if (Array.isArray(res)) {
      return { items: res };
    }
    return { items: res.items ?? [] };
  }

  async createRemoteHost(req: CreateRemoteHostRequest): Promise<RemoteHost> {
    const res = await requestJson<RemoteHost | { host: RemoteHost } | { item: RemoteHost }>(
      '/api/remote-hosts',
      {
        method: 'POST',
        body: JSON.stringify(req),
      },
    );
    if ('host' in res && typeof res.host === 'object' && res.host !== null) return res.host;
    if ('item' in res && typeof res.item === 'object' && res.item !== null) return res.item;
    return res as RemoteHost;
  }

  async updateRemoteHost(id: string, req: UpdateRemoteHostRequest): Promise<RemoteHost> {
    const res = await requestJson<RemoteHost | { host: RemoteHost } | { item: RemoteHost }>(
      `/api/remote-hosts/${encodeURIComponent(id)}`,
      {
        method: 'PATCH',
        body: JSON.stringify(req),
      },
    );
    if ('host' in res && typeof res.host === 'object' && res.host !== null) return res.host;
    if ('item' in res && typeof res.item === 'object' && res.item !== null) return res.item;
    return res as RemoteHost;
  }

  async deleteRemoteHost(id: string): Promise<{ ok: boolean }> {
    const res = await requestJson<{ ok?: boolean }>(
      `/api/remote-hosts/${encodeURIComponent(id)}`,
      { method: 'DELETE' },
    );
    return { ok: res.ok ?? true };
  }

  /**
   * Subscribe to GET /api/stream with automatic reconnect backoff and connection status updates.
   * Supports both unnamed SSE JSON envelopes and named event types.
   */
  connectStream(
    onEnvelope: (env: SseEnvelope) => void,
    onStateChange: (state: SseConnectionState) => void,
  ): () => void {
    let closed = false;
    let source: EventSource | null = null;
    let reconnectTimer: number | null = null;
    let attempt = 0;

    const namedEvents: Array<SseEnvelope['type']> = [
      'event',
      'events_replaced',
      'session',
      'session_deleted',
      'task',
      'task_deleted',
      'train',
      'item',
      'run',
      'pull_request',
      'pipelines',
      'batch',
      'limits',
      'git',
      'needs_you',
      'host_link',
      'artifact',
      'artifact_deleted',
      'usage',
      'terminal',
      'suggestion',
      'tab',
      'tab_closed',
      'heartbeat',
    ];

    const parseAndDispatch = (raw: string, fallbackType?: SseEnvelope['type']) => {
      try {
        const parsed = JSON.parse(raw) as Partial<SseEnvelope> & Record<string, unknown>;
        if (parsed && typeof parsed.type === 'string' && 'data' in parsed) {
          onEnvelope(parsed as SseEnvelope);
        } else if (fallbackType) {
          onEnvelope({ type: fallbackType, data: parsed } as SseEnvelope);
        }
      } catch {
        // Ignore malformed SSE payload
      }
    };

    const connect = () => {
      if (closed) return;
      onStateChange('connecting');
      source = new EventSource('/api/stream');

      source.onopen = () => {
        attempt = 0;
        onStateChange('connected');
      };

      source.onmessage = (ev: MessageEvent<string>) => {
        parseAndDispatch(ev.data);
      };

      for (const evtName of namedEvents) {
        source.addEventListener(evtName, (ev: Event) => {
          const msg = ev as MessageEvent<string>;
          parseAndDispatch(msg.data, evtName);
        });
      }

      source.onerror = () => {
        if (closed) return;
        source?.close();
        source = null;
        onStateChange('disconnected');
        const delayMs = Math.min(15_000, 1000 * Math.pow(1.6, attempt));
        attempt++;
        reconnectTimer = window.setTimeout(connect, delayMs);
      };
    };

    connect();

    return () => {
      closed = true;
      if (reconnectTimer !== null) {
        window.clearTimeout(reconnectTimer);
      }
      source?.close();
      source = null;
    };
  }
}

export const apiClient = new RelayApiClient();
