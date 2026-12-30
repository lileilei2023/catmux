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
  RemoteHostProbeResult,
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
} from '@relay/shared';
import {
  AGENT_MODEL_CATALOG,
  CACHE_TTL_1H_SEC,
  CACHE_TTL_5M_SEC,
  computeCacheWarmth,
  deriveSessionTitle,
  normalizePermissionModeForAgent,
} from '@relay/shared';
import { createInitialMockData } from './mockData';

export type SseConnectionState = 'connected' | 'connecting' | 'disconnected' | 'mock';

const MOCK_STORAGE_KEY = 'relay_use_mock';

export function getInitialMockMode(): boolean {
  if (import.meta.env.VITE_USE_MOCK === '1') return true;
  try {
    const saved = window.localStorage.getItem(MOCK_STORAGE_KEY);
    if (saved === '1') return true;
    if (saved === '0') return false;
  } catch {
    // Ignore storage access errors
  }
  return false;
}

export function persistMockMode(useMock: boolean): void {
  try {
    window.localStorage.setItem(MOCK_STORAGE_KEY, useMock ? '1' : '0');
  } catch {
    // Ignore storage access errors
  }
}

class MockBackend {
  state = createInitialMockData();
  private nextEventId = 9000;
  private nextArtifactId = 5000;
  private listeners = new Set<(env: SseEnvelope) => void>();
  remoteHosts: RemoteHost[] = [
    {
      id: 'rh_gpu_01',
      name: 'linux-gpu-01',
      host: '10.24.0.88',
      port: 22,
      username: 'dev',
      identity_file: '~/.ssh/id_ed25519',
      proxy_jump: null,
      default_cwd: '/home/dev/workspaces/orbit-shop',
      claude_bin: 'claude',
      codex_bin: 'codex',
      agy_bin: 'agy',
      default_agent: 'claude',
      lease_generation: 3,
      status: 'online',
      last_seen_at: Date.now() - 45_000,
      last_error: null,
      created_at: Date.now() - 3 * 3600_000,
      updated_at: Date.now() - 45_000,
    },
  ];
  probeResults: Record<string, RemoteHostProbeResult> = {
    rh_gpu_01: {
      hostId: 'rh_gpu_01',
      reachable: true,
      latencyMs: 24,
      hostname: 'linux-gpu-01',
      os: 'Ubuntu 24.04.1 LTS (x86_64)',
      claudeVersion: '2.1.42 (Claude Code)',
      codexVersion: '0.48.0 (Codex CLI)',
      agyVersion: '1.9.3 (Antigravity CLI)',
      gitVersion: 'git version 2.43.0',
      defaultCwdExists: true,
      checkedAt: Date.now() - 45_000,
    },
  };

  subscribe(fn: (env: SseEnvelope) => void): () => void {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }

  emit(env: SseEnvelope) {
    for (const fn of this.listeners) {
      fn(env);
    }
  }

  getHealth(): HealthResponse {
    return this.state.health;
  }

  listProjects(): ProjectsListResponse {
    return { items: [...this.state.projects] };
  }

  createProject(req: CreateProjectRequest): Project {
    const project: Project = {
      id: `proj_${Date.now().toString(36)}`,
      name: req.name.trim(),
      cwd: req.cwd.trim(),
      remote_host_id: req.remote_host_id ?? null,
      workflow_template: req.workflow_template ?? 'train',
      default_base_branch: req.default_base_branch ?? 'main',
      pr_target_branch: req.pr_target_branch ?? 'main',
      config: req.config ?? { dailyBudgetUsd: 12 },
      created_at: Date.now(),
    };
    this.state.projects.unshift(project);
    return project;
  }

  listRemoteHosts(): RemoteHostsListResponse {
    return { items: this.remoteHosts.map((h) => ({ ...h })) };
  }

  createRemoteHost(req: CreateRemoteHostRequest): RemoteHost {
    const now = Date.now();
    const host: RemoteHost = {
      id: `rh_${now.toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      name: req.name.trim(),
      host: req.host.trim(),
      port: req.port && Number.isFinite(req.port) ? req.port : 22,
      username: req.username.trim(),
      identity_file: req.identity_file?.trim() || null,
      proxy_jump: req.proxy_jump?.trim() || null,
      default_cwd: req.default_cwd?.trim() || null,
      claude_bin: req.claude_bin?.trim() || 'claude',
      codex_bin: req.codex_bin?.trim() || 'codex',
      agy_bin: req.agy_bin?.trim() || 'agy',
      default_agent: req.default_agent ?? 'claude',
      lease_generation: 1,
      status: 'unknown',
      last_seen_at: null,
      last_error: null,
      created_at: now,
      updated_at: now,
    };
    this.remoteHosts.unshift(host);
    return { ...host };
  }

  updateRemoteHost(id: string, req: UpdateRemoteHostRequest): RemoteHost {
    const idx = this.remoteHosts.findIndex((h) => h.id === id);
    if (idx < 0) throw new Error('Remote host not found');
    const prev = this.remoteHosts[idx];
    const updated: RemoteHost = {
      ...prev,
      name: req.name !== undefined ? req.name.trim() : prev.name,
      host: req.host !== undefined ? req.host.trim() : prev.host,
      port: req.port !== undefined && Number.isFinite(req.port) ? req.port : prev.port,
      username: req.username !== undefined ? req.username.trim() : prev.username,
      identity_file:
        req.identity_file !== undefined ? req.identity_file?.trim() || null : prev.identity_file,
      proxy_jump: req.proxy_jump !== undefined ? req.proxy_jump?.trim() || null : prev.proxy_jump,
      default_cwd:
        req.default_cwd !== undefined ? req.default_cwd?.trim() || null : prev.default_cwd,
      claude_bin: req.claude_bin !== undefined ? req.claude_bin.trim() || 'claude' : prev.claude_bin,
      codex_bin: req.codex_bin !== undefined ? req.codex_bin.trim() || 'codex' : prev.codex_bin,
      agy_bin: req.agy_bin !== undefined ? req.agy_bin.trim() || 'agy' : prev.agy_bin,
      default_agent: req.default_agent !== undefined ? req.default_agent : prev.default_agent,
      updated_at: Date.now(),
    };
    this.remoteHosts[idx] = updated;
    return { ...updated };
  }

  deleteRemoteHost(id: string): { ok: boolean } {
    const idx = this.remoteHosts.findIndex((h) => h.id === id);
    if (idx < 0) throw new Error('Remote host not found');
    this.remoteHosts.splice(idx, 1);
    delete this.probeResults[id];
    for (const p of this.state.projects) {
      if (p.remote_host_id === id) p.remote_host_id = null;
    }
    for (const s of this.state.sessions) {
      if (s.remote_host_id === id) s.remote_host_id = null;
    }
    return { ok: true };
  }

  probeRemoteHost(id: string): RemoteHostProbeResult {
    const host = this.remoteHosts.find((h) => h.id === id);
    if (!host) throw new Error('Remote host not found');
    const now = Date.now();
    const shouldFail = /offline|unreachable|fail|timeout/i.test(`${host.name} ${host.host}`);
    if (shouldFail) {
      const errMsg = `ssh: connect to host ${host.host} port ${host.port}: Connection timed out`;
      host.status = 'offline';
      host.last_error = errMsg;
      host.updated_at = now;
      const result: RemoteHostProbeResult = {
        hostId: host.id,
        reachable: false,
        latencyMs: 3000,
        error: errMsg,
        checkedAt: now,
      };
      this.probeResults[id] = result;
      return { ...result };
    }
    const latencyMs = 16 + Math.floor(Math.random() * 28);
    host.status = 'online';
    host.last_seen_at = now;
    host.last_error = null;
    host.lease_generation = (host.lease_generation || 0) + 1;
    host.updated_at = now;
    const result: RemoteHostProbeResult = {
      hostId: host.id,
      reachable: true,
      latencyMs,
      hostname: host.name,
      os: 'Ubuntu 24.04.1 LTS (x86_64)',
      claudeVersion: '2.1.42 (Claude Code)',
      codexVersion: '0.48.0 (Codex CLI)',
      agyVersion: '1.9.3 (Antigravity CLI)',
      gitVersion: 'git version 2.43.0',
      defaultCwdExists: Boolean(host.default_cwd),
      checkedAt: now,
    };
    this.probeResults[id] = result;
    return { ...result };
  }

  installRemoteHostHooks(
    id: string,
    cwd?: string,
  ): { ok: boolean; path?: string; message?: string } {
    const host = this.remoteHosts.find((h) => h.id === id);
    if (!host) throw new Error('Remote host not found');
    const targetCwd = cwd?.trim() || host.default_cwd || `/home/${host.username}`;
    const settingsPath = `${targetCwd.replace(/\/+$/, '')}/.claude/settings.local.json`;
    return {
      ok: true,
      path: settingsPath,
      message: `已在 ${host.name} 写入 Relay 反向隧道 Hooks 配置`,
    };
  }

  updateProject(id: string, req: UpdateProjectRequest): Project {
    const idx = this.state.projects.findIndex((p) => p.id === id);
    if (idx < 0) throw new Error('Project not found');
    const updated: Project = {
      ...this.state.projects[idx],
      ...req,
      config: { ...this.state.projects[idx].config, ...(req.config ?? {}) },
    };
    this.state.projects[idx] = updated;
    if (req.config?.dailyBudgetUsd !== undefined) {
      this.state.insights = {
        ...this.state.insights,
        dailyBudgetUsd: req.config.dailyBudgetUsd,
      };
    }
    return updated;
  }

  installProjectHooks(
    projectId: string,
  ): { ok: boolean; path?: string; filePath?: string; message?: string } {
    const project = this.state.projects.find((p) => p.id === projectId);
    if (!project) throw new Error('Project not found');
    const settingsPath = `${project.cwd.replace(/\/+$/, '')}/.claude/settings.local.json`;
    return {
      ok: true,
      path: settingsPath,
      filePath: settingsPath,
      message: `已为项目「${project.name}」安装 Claude Code Hooks 配置`,
    };
  }

  deleteProject(id: string): { ok: boolean; id: string; deletedSessionIds: string[] } {
    const idx = this.state.projects.findIndex((p) => p.id === id);
    if (idx < 0) throw new Error('Project not found');
    this.state.projects.splice(idx, 1);

    const deletedSessionIds: string[] = [];
    this.state.sessions = this.state.sessions.filter((s) => {
      if (s.project_id === id) {
        deletedSessionIds.push(s.id);
        return false;
      }
      return true;
    });

    for (const sid of deletedSessionIds) {
      delete this.state.eventsBySession[sid];
      delete this.state.artifactsBySession[sid];
      delete this.state.diffBySession[sid];
      delete this.state.terminalBySession[sid];
      this.state.needsYou = this.state.needsYou.filter((n) => n.session_id !== sid);
      this.emit({ type: 'session_deleted', data: { id: sid } });
    }

    return { ok: true, id, deletedSessionIds };
  }

  listSessions(projectId?: string): SessionsListResponse {
    const items = projectId
      ? this.state.sessions.filter((s) => s.project_id === projectId)
      : this.state.sessions;
    return { items: [...items] };
  }

  createSession(req: CreateSessionRequest): CreateSessionResponse {
    const project = this.state.projects.find((p) => p.id === req.project_id);
    const resolvedRemoteHostId =
      req.remote_host_id !== undefined ? req.remote_host_id : (project?.remote_host_id ?? null);
    const remoteHost = resolvedRemoteHostId
      ? this.remoteHosts.find((h) => h.id === resolvedRemoteHostId)
      : undefined;
    const mode = req.runner_mode ?? 'native';
    const agentCli = req.agent_cli ?? remoteHost?.default_agent ?? 'claude';
    const defaultModel =
      AGENT_MODEL_CATALOG.find((m) => m.agent === agentCli)?.id ?? 'opus';
    const model = req.model?.trim() || defaultModel;
    const effort = req.effort ?? 'default';
    const fastMode = Boolean(req.fast_mode);
    const now = Date.now();
    const id = `sess_${now.toString(36)}`;
    const claudeId = req.claude_session_id ?? crypto.randomUUID?.() ?? `${id}-claude`;
    const session: Session = {
      id,
      project_id: req.project_id,
      task_id: req.task_id ?? null,
      remote_host_id: resolvedRemoteHostId,
      runner_mode: mode,
      agent_cli: agentCli,
      model,
      effort,
      fast_mode: fastMode,
      permission_mode: normalizePermissionModeForAgent(agentCli, req.permission_mode),
      group_name: req.group_name?.trim() || null,
      pinned: Boolean(req.pinned),
      archived: false,
      claude_session_id: claudeId,
      parent_session_id: req.parent_session_id ?? null,
      title: req.title?.trim() || (req.prompt ? deriveSessionTitle(req.prompt) : '新建对话'),
      cwd: req.cwd || remoteHost?.default_cwd || project?.cwd || '/home/dev/project',
      status: req.prompt ? 'running' : 'idle',
      active_subagents: 0,
      context_pct: req.prompt ? 6 : 0,
      cache_ttl_sec: mode === 'native' ? CACHE_TTL_1H_SEC : CACHE_TTL_5M_SEC,
      last_active_at: req.prompt ? now : null,
      last_cache_hit_rate: 0,
      total_input_tokens: 0,
      total_cache_read: 0,
      total_cache_create: 0,
      total_output_tokens: 0,
      total_cost_usd: 0,
      created_at: now,
      updated_at: now,
    };
    this.state.sessions.unshift(session);
    this.state.eventsBySession[id] = [];
    this.state.terminalBySession[id] = remoteHost
      ? `\x1b[36m[relay-ssh]\x1b[0m Attached via SSH ControlMaster to ${remoteHost.username}@${remoteHost.host}:${remoteHost.port} (gen #${remoteHost.lease_generation}) · ${agentCli}/${model} · session ${claudeId}\n`
      : `\x1b[36m[relay-pty]\x1b[0m Started ${agentCli}/${model} (${mode === 'native' ? 'native CLI' : 'api_sdk'}) session ${claudeId}\n`;
    this.emit({ type: 'session', data: session });

    if (req.prompt?.trim()) {
      void this.sendMessage(id, req.prompt.trim());
    }
    return { session };
  }

  updateSession(id: string, req: UpdateSessionRequest): Session {
    const idx = this.state.sessions.findIndex((s) => s.id === id);
    if (idx < 0) throw new Error('Session not found');
    const prev = this.state.sessions[idx];
    const nextAgent = req.agent_cli ?? prev.agent_cli ?? 'claude';
    const nextPerm =
      req.permission_mode !== undefined || req.agent_cli !== undefined
        ? normalizePermissionModeForAgent(nextAgent, req.permission_mode ?? prev.permission_mode)
        : prev.permission_mode;

    const updated: Session = {
      ...prev,
      title: req.title !== undefined ? req.title.trim() || prev.title : prev.title,
      group_name:
        req.group_name !== undefined ? req.group_name?.trim() || null : (prev.group_name ?? null),
      pinned: req.pinned !== undefined ? Boolean(req.pinned) : Boolean(prev.pinned),
      archived: req.archived !== undefined ? Boolean(req.archived) : Boolean(prev.archived),
      agent_cli: nextAgent,
      permission_mode: nextPerm,
      model: req.model !== undefined ? req.model : prev.model,
      effort: req.effort !== undefined ? req.effort : prev.effort,
      fast_mode: req.fast_mode !== undefined ? Boolean(req.fast_mode) : prev.fast_mode,
      updated_at: Date.now(),
    };
    this.state.sessions[idx] = updated;
    this.emit({ type: 'session', data: { ...updated } });
    return { ...updated };
  }

  deleteSession(id: string): { ok: boolean; id: string } {
    const idx = this.state.sessions.findIndex((s) => s.id === id);
    if (idx < 0) throw new Error('Session not found');
    this.state.sessions.splice(idx, 1);
    delete this.state.eventsBySession[id];
    delete this.state.artifactsBySession[id];
    delete this.state.diffBySession[id];
    delete this.state.terminalBySession[id];
    this.state.needsYou = this.state.needsYou.filter((n) => n.session_id !== id);
    this.emit({ type: 'session_deleted', data: { id } });
    return { ok: true, id };
  }

  forkSession(id: string, req?: ForkSessionRequest): CreateSessionResponse {
    const src = this.state.sessions.find((s) => s.id === id);
    if (!src) throw new Error('Session not found');

    const warmth = computeCacheWarmth(
      src.last_active_at,
      src.cache_ttl_sec,
      src.last_cache_hit_rate,
    );
    if (!warmth.isWarm && !req?.confirmColdFork) {
      return {
        cacheExpiredWarning: true,
        message:
          '源会话 Prompt Cache 已冷却（超过缓存 TTL），继续 Fork 将重新计费缓存创建。是否仍要冷分支继续？',
      };
    }

    const now = Date.now();
    const newId = `sess_${now.toString(36)}_${Math.random().toString(36).slice(2, 5)}`;
    const agentCli = req?.agent_cli ?? src.agent_cli ?? 'claude';
    const permissionMode = normalizePermissionModeForAgent(
      agentCli,
      req?.permission_mode ?? src.permission_mode,
    );
    const claudeId = crypto.randomUUID?.() ?? `${newId}-claude`;

    const forked: Session = {
      ...src,
      id: newId,
      parent_session_id: src.id,
      claude_session_id: claudeId,
      agent_cli: agentCli,
      model: req?.model !== undefined ? req.model : src.model,
      effort: req?.effort ?? src.effort ?? 'default',
      fast_mode: req?.fast_mode !== undefined ? Boolean(req.fast_mode) : Boolean(src.fast_mode),
      permission_mode: permissionMode,
      group_name:
        req?.group_name !== undefined ? req.group_name?.trim() || null : (src.group_name ?? null),
      pinned: false,
      archived: false,
      title: req?.title?.trim() || `${src.title} (分支)`,
      status: 'idle',
      active_subagents: 0,
      last_active_at: now,
      created_at: now,
      updated_at: now,
    };

    const srcEvents = this.state.eventsBySession[id] ?? [];
    let sliced = srcEvents;
    if (req?.from_event_id !== undefined) {
      const cutIdx = srcEvents.findIndex((e) => e.id === req.from_event_id);
      if (cutIdx >= 0) {
        sliced = srcEvents.slice(0, cutIdx + 1);
      }
    }

    this.state.eventsBySession[newId] = sliced.map((ev) => ({
      ...ev,
      id: ++this.nextEventId,
      session_id: newId,
      payload: { ...ev.payload },
    }));
    this.state.artifactsBySession[newId] = (this.state.artifactsBySession[id] ?? []).map((art) => ({
      ...art,
      id: ++this.nextArtifactId,
      session_id: newId,
      meta: { ...art.meta },
    }));
    this.state.terminalBySession[newId] =
      `\x1b[36m[relay-fork]\x1b[0m Forked from ${src.id} (${src.title}) · ${agentCli}/${forked.model ?? 'default'}\n`;

    this.state.sessions.unshift(forked);
    this.emit({ type: 'session', data: { ...forked } });
    return { session: { ...forked } };
  }

  rollbackSession(id: string, req?: RollbackSessionRequest): RollbackSessionResponse {
    const session = this.state.sessions.find((s) => s.id === id);
    if (!session) throw new Error('Session not found');

    const events = this.state.eventsBySession[id] ?? [];
    let cutIdx = events.length;
    let restoredPrompt: string | null = null;

    if (req?.to_event_id !== undefined) {
      const idx = events.findIndex((e) => e.id === req.to_event_id);
      if (idx >= 0) {
        if (events[idx].kind === 'user') {
          cutIdx = idx;
          const rawText = (events[idx].payload as { text?: unknown }).text;
          restoredPrompt = typeof rawText === 'string' ? rawText : null;
        } else {
          cutIdx = idx + 1;
        }
      }
    } else {
      const steps = Math.max(1, req?.steps ?? 1);
      const userIndices: number[] = [];
      events.forEach((ev, idx) => {
        if (ev.kind === 'user') userIndices.push(idx);
      });
      if (userIndices.length > 0) {
        const targetIdx = userIndices[Math.max(0, userIndices.length - steps)];
        cutIdx = targetIdx;
        const rawText = (events[targetIdx].payload as { text?: unknown }).text;
        restoredPrompt = typeof rawText === 'string' ? rawText : null;
      }
    }

    const kept = events.slice(0, cutIdx);
    const removedEventsCount = events.length - kept.length;
    this.state.eventsBySession[id] = kept;

    const revertedGit = Boolean(req?.revert_git);
    if (revertedGit && this.state.diffBySession[id]) {
      this.state.diffBySession[id] = {
        ...this.state.diffBySession[id],
        files: [],
        totalAdditions: 0,
        totalDeletions: 0,
      };
    }

    session.status = 'idle';
    session.active_subagents = 0;
    session.updated_at = Date.now();

    this.emit({ type: 'events_replaced', data: { sessionId: id, events: [...kept] } });
    this.emit({ type: 'session', data: { ...session } });

    return {
      ok: true,
      session: { ...session },
      removedEventsCount,
      revertedGit,
      restoredPrompt,
      events: [...kept],
    };
  }

  renameSessionGroup(req: RenameSessionGroupRequest): { ok: boolean; items: Session[] } {
    const nextGroup = req.new_group?.trim() || null;
    const now = Date.now();
    const updated: Session[] = [];
    for (const s of this.state.sessions) {
      if (s.project_id === req.project_id && (s.group_name ?? '') === req.old_group) {
        s.group_name = nextGroup;
        s.updated_at = now;
        const copy = { ...s };
        updated.push(copy);
        this.emit({ type: 'session', data: copy });
      }
    }
    return { ok: true, items: updated };
  }

  revertSessionFile(id: string, path: string): RevertFileResponse {
    const prevDiff = this.getDiff(id);
    const remainingFiles = prevDiff.files.filter((f) => f.path !== path);
    const totalAdditions = remainingFiles.reduce((sum, f) => sum + f.additions, 0);
    const totalDeletions = remainingFiles.reduce((sum, f) => sum + f.deletions, 0);
    const nextDiff: SessionDiffResponse = {
      ...prevDiff,
      files: remainingFiles,
      totalAdditions,
      totalDeletions,
    };
    this.state.diffBySession[id] = nextDiff;
    return { ok: true, path, diff: nextDiff };
  }

  createArtifact(sessionId: string, req: CreateArtifactRequest): Artifact {
    const art: Artifact = {
      id: ++this.nextArtifactId,
      session_id: sessionId,
      task_id: null,
      kind: req.kind,
      path_or_ref: req.path_or_ref.trim(),
      summary: req.summary ?? null,
      meta: req.meta ?? {},
      created_at: Date.now(),
    };
    if (!this.state.artifactsBySession[sessionId]) {
      this.state.artifactsBySession[sessionId] = [];
    }
    this.state.artifactsBySession[sessionId].push(art);
    this.emit({ type: 'artifact', data: { ...art } });
    return { ...art };
  }

  updateArtifact(artifactId: number, req: UpdateArtifactRequest): Artifact {
    for (const sessionId of Object.keys(this.state.artifactsBySession)) {
      const list = this.state.artifactsBySession[sessionId];
      const idx = list.findIndex((a) => a.id === artifactId);
      if (idx >= 0) {
        const prev = list[idx];
        const updated: Artifact = {
          ...prev,
          path_or_ref:
            req.path_or_ref !== undefined ? req.path_or_ref.trim() || prev.path_or_ref : prev.path_or_ref,
          summary: req.summary !== undefined ? req.summary : prev.summary,
          meta: req.meta !== undefined ? { ...prev.meta, ...req.meta } : prev.meta,
        };
        list[idx] = updated;
        this.emit({ type: 'artifact', data: { ...updated } });
        return { ...updated };
      }
    }
    throw new Error('Artifact not found');
  }

  deleteArtifact(artifactId: number): { ok: boolean; id: number } {
    for (const sessionId of Object.keys(this.state.artifactsBySession)) {
      const list = this.state.artifactsBySession[sessionId];
      const idx = list.findIndex((a) => a.id === artifactId);
      if (idx >= 0) {
        list.splice(idx, 1);
        this.emit({ type: 'artifact_deleted', data: { id: artifactId, sessionId } });
        return { ok: true, id: artifactId };
      }
    }
    throw new Error('Artifact not found');
  }

  deleteTask(id: string): { ok: boolean; id: string } {
    return { ok: true, id };
  }

  getEvents(sessionId: string, afterId?: number): EventsQueryResponse {
    const all = this.state.eventsBySession[sessionId] ?? [];
    const events = afterId ? all.filter((e) => e.id > afterId) : all;
    return { sessionId, events: [...events] };
  }

  private pushEvent(
    sessionId: string,
    kind: SessionEvent['kind'],
    payload: Record<string, unknown>,
    parentToolUseId: string | null = null,
  ): SessionEvent {
    const ev: SessionEvent = {
      id: ++this.nextEventId,
      session_id: sessionId,
      kind,
      parent_tool_use_id: parentToolUseId,
      payload,
      created_at: Date.now(),
    };
    if (!this.state.eventsBySession[sessionId]) {
      this.state.eventsBySession[sessionId] = [];
    }
    this.state.eventsBySession[sessionId].push(ev);
    this.emit({ type: 'event', data: ev });
    return ev;
  }

  sendMessage(sessionId: string, text: string): void {
    const session = this.state.sessions.find((s) => s.id === sessionId);
    if (!session) throw new Error('Session not found');

    this.pushEvent(sessionId, 'user', { text });

    const now = Date.now();
    if (session.title === '新建对话') {
      session.title = deriveSessionTitle(text);
    }
    session.status = 'running';
    session.last_active_at = now;
    session.updated_at = now;
    this.emit({ type: 'session', data: { ...session } });

    this.emit({
      type: 'terminal',
      data: { sessionId, data: `\x1b[36m>\x1b[0m ${text}\n`, stream: 'pty' },
    });

    // Simulate realistic streaming assistant response in Mock mode
    setTimeout(() => {
      if (session.status !== 'running') return;
      this.pushEvent(sessionId, 'thinking', {
        summary: '分析上下文与受影响文件',
        thinking: `正在基于当前会话上下文处理指令：「${text.slice(0, 60)}」\n保持系统前缀不变，复用已有 Prompt Cache。`,
      });
    }, 350);

    setTimeout(() => {
      if (session.status !== 'running') return;
      const responseText =
        `已收到指令：「**${text.slice(0, 80)}**」\n\n` +
        `当前处于 **Mock 演示模式**，你可以验证：\n` +
        `- 三栏布局与实时事件流\n` +
        `- 底部缓存温热灯倒计时与 \`claude --resume\` 一键复制\n` +
        `- 底部可折叠原生终端抽屉与右侧 Diff / 产物预览\n\n` +
        `如需对接真实 \`127.0.0.1:48740\` 本地守护进程，点击左下角切换回 **实时模式** 即可。`;
      this.pushEvent(sessionId, 'assistant', {
        text: responseText,
        model: session.model || 'opus',
      });

      const deltaInput = 420;
      const deltaCacheRead = 2100;
      const deltaOut = 260;
      session.status = 'idle';
      session.last_active_at = Date.now();
      session.updated_at = Date.now();
      session.total_input_tokens += deltaInput;
      session.total_cache_read += deltaCacheRead;
      session.total_output_tokens += deltaOut;
      session.last_cache_hit_rate = 0.83;
      session.context_pct = Math.min(95, Math.round(session.context_pct + 2));
      session.total_cost_usd = Number((session.total_cost_usd + 0.03).toFixed(2));
      this.emit({ type: 'session', data: { ...session } });

      this.state.insights = {
        ...this.state.insights,
        estimatedCostUsd: Number((this.state.insights.estimatedCostUsd + 0.03).toFixed(2)),
        totalTokens: this.state.insights.totalTokens + deltaInput + deltaOut,
        inputTokens: this.state.insights.inputTokens + deltaInput,
        outputTokens: this.state.insights.outputTokens + deltaOut,
        cacheReadTokens: this.state.insights.cacheReadTokens + deltaCacheRead,
        breakdown: {
          ...this.state.insights.breakdown,
          mainSessionTokens:
            this.state.insights.breakdown.mainSessionTokens + deltaInput + deltaOut,
          workbenchDispatchTokens: 0,
        },
      };
      this.emit({
        type: 'usage',
        data: {
          sessionId,
          delta: {
            inputTokens: deltaInput,
            cacheReadTokens: deltaCacheRead,
            cacheCreateTokens: 0,
            outputTokens: deltaOut,
            costUsd: 0.03,
            contextPct: session.context_pct,
          },
          today: { ...this.state.insights },
        },
      });
      this.emit({
        type: 'terminal',
        data: { sessionId, data: `\x1b[32m✓\x1b[0m Turn completed (cache hit 83%)\n`, stream: 'pty' },
      });
    }, 950);
  }

  abortSession(sessionId: string): void {
    const session = this.state.sessions.find((s) => s.id === sessionId);
    if (!session) return;
    session.status = 'interrupted';
    session.active_subagents = 0;
    session.updated_at = Date.now();
    this.emit({ type: 'session', data: { ...session } });
    this.pushEvent(sessionId, 'system', { level: 'warn', message: '已由用户手动中断当前回合。' });
    this.emit({
      type: 'terminal',
      data: { sessionId, data: `\x1b[31m^C Interrupted\x1b[0m\n`, stream: 'pty' },
    });
  }

  getSessionTerminal(sessionId: string): { sessionId: string; data: string; active: boolean } {
    const session = this.state.sessions.find((s) => s.id === sessionId);
    return {
      sessionId,
      data: this.state.terminalBySession[sessionId] ?? '',
      active: Boolean(session && session.runner_mode === 'native'),
    };
  }

  sendTerminalInput(sessionId: string, data: string): void {
    const printable =
      data === '\x03'
        ? '\x1b[31m^C\x1b[0m\n'
        : data === '\r' || data === '\n'
          ? '\n'
          : data.replace(/\r/g, '\n');
    const chunk = `\x1b[90m$ \x1b[0m${printable}${printable.endsWith('\n') ? '' : '\n'}`;
    this.state.terminalBySession[sessionId] =
      (this.state.terminalBySession[sessionId] ?? '') + chunk;
    this.emit({ type: 'terminal', data: { sessionId, data: chunk, stream: 'pty' } });
  }

  listNeedsYou(): NeedsYouListResponse {
    const pendingCount = this.state.needsYou.filter((n) => n.status === 'pending').length;
    return { items: [...this.state.needsYou], pendingCount };
  }

  resolveNeedsYou(id: string, req: ResolveNeedsYouRequest): NeedsYouItem {
    const item = this.state.needsYou.find((n) => n.id === id);
    if (!item) throw new Error('NeedsYou item not found');
    item.status = req.status ?? 'resolved';
    item.resolution = req.resolution as unknown as Record<string, unknown>;
    item.resolved_at = Date.now();
    this.emit({ type: 'needs_you', data: { ...item } });

    const session = this.state.sessions.find((s) => s.id === item.session_id);
    if (session) {
      const stillPending = this.state.needsYou.some(
        (n) => n.session_id === session.id && n.status === 'pending',
      );
      if (!stillPending && session.status === 'needs_you') {
        session.status = req.resolution.decision === 'deny' ? 'idle' : 'done';
        session.updated_at = Date.now();
        this.emit({ type: 'session', data: { ...session } });
      }
      this.pushEvent(session.id, 'system', {
        level: 'info',
        message: `待办「${item.title}」已处理：${req.resolution.decision}${
          req.resolution.answer ? ` (${req.resolution.answer})` : ''
        }`,
      });
    }
    return { ...item };
  }

  getDiff(sessionId: string): SessionDiffResponse {
    return (
      this.state.diffBySession[sessionId] ?? {
        sessionId,
        branch: 'main',
        baseRef: 'main',
        files: [],
        totalAdditions: 0,
        totalDeletions: 0,
      }
    );
  }

  getArtifacts(sessionId: string): ArtifactsListResponse {
    return {
      sessionId,
      artifacts: [...(this.state.artifactsBySession[sessionId] ?? [])],
    };
  }

  readFile(path: string): ReadFileResponse {
    const content =
      this.state.filesContent[path] ??
      `// Mock 文件预览: ${path}\n// 切换到实时模式以从本地仓库读取完整源码。\n`;
    return { path, content, truncated: false };
  }

  getInsightsToday(projectId?: string | null): InsightsResponse {
    const project = projectId
      ? this.state.projects.find((p) => p.id === projectId)
      : undefined;
    return {
      ...this.state.insights,
      dailyBudgetUsd: project?.config.dailyBudgetUsd ?? this.state.insights.dailyBudgetUsd,
    };
  }
}

export const mockBackend = new MockBackend();



export interface DirectoryPreview {
  base: string;
  directories: string[];
  truncated: boolean;
}

export class RelayApiClient {
  async previewDirectories(
    request: Omit<CreateRemoteHostRequest, 'name'> & { path: string }, signal: AbortSignal,
  ): Promise<DirectoryPreview> {
    if (this.useMock) throw new Error('模拟模式下无法读取远端目录');
    return requestJson('/api/remote-hosts/directories', {
      method: 'POST', body: JSON.stringify(request), signal,
    });
  }

  private useMock: boolean;

  constructor(useMock: boolean) {
    this.useMock = useMock;
  }

  setMockMode(useMock: boolean) {
    this.useMock = useMock;
    persistMockMode(useMock);
  }

  isMockMode(): boolean {
    return this.useMock;
  }

  async getHealth(): Promise<HealthResponse> {
    if (this.useMock) return mockBackend.getHealth();
    return requestJson<HealthResponse>('/api/health');
  }

  async listProjects(): Promise<Project[]> {
    if (this.useMock) return mockBackend.listProjects().items;
    const data = await requestJson<ProjectsListResponse | Project[]>('/api/projects');
    return Array.isArray(data) ? data : data.items ?? [];
  }

  async createProject(req: CreateProjectRequest): Promise<Project> {
    if (this.useMock) return mockBackend.createProject(req);
    const res = await requestJson<Project | { project: Project }>('/api/projects', {
      method: 'POST',
      body: JSON.stringify(req),
    });
    return 'project' in res ? res.project : res;
  }

  async updateProject(id: string, req: UpdateProjectRequest): Promise<Project> {
    if (this.useMock) return mockBackend.updateProject(id, req);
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
    if (this.useMock) return mockBackend.deleteProject(id);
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

  async installProjectHooks(
    projectId: string,
  ): Promise<{ ok: boolean; path?: string; filePath?: string; message?: string }> {
    if (this.useMock) return mockBackend.installProjectHooks(projectId);
    const res = await requestJson<{
      ok: boolean;
      path?: string;
      filePath?: string;
      message?: string;
    }>(`/api/projects/${encodeURIComponent(projectId)}/install-hooks`, {
      method: 'POST',
      body: JSON.stringify({}),
    });
    const resolvedPath = res.path ?? res.filePath;
    return {
      ok: res.ok,
      path: resolvedPath,
      filePath: res.filePath ?? resolvedPath,
      message: res.message,
    };
  }

  async listSessions(projectId?: string): Promise<Session[]> {
    if (this.useMock) return mockBackend.listSessions(projectId).items;
    const q = projectId ? `?projectId=${encodeURIComponent(projectId)}` : '';
    const data = await requestJson<SessionsListResponse | Session[]>(`/api/sessions${q}`);
    return Array.isArray(data) ? data : data.items ?? [];
  }

  async createSession(req: CreateSessionRequest): Promise<CreateSessionResponse> {
    if (this.useMock) return mockBackend.createSession(req);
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
    if (this.useMock) return mockBackend.updateSession(id, req);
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
    if (this.useMock) return mockBackend.deleteSession(id);
    const res = await requestJson<{ ok?: boolean; id?: string }>(
      `/api/sessions/${encodeURIComponent(id)}`,
      { method: 'DELETE' },
    );
    return { ok: res.ok ?? true, id: res.id ?? id };
  }

  async forkSession(id: string, req?: ForkSessionRequest): Promise<CreateSessionResponse> {
    if (this.useMock) return mockBackend.forkSession(id, req);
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
    if (this.useMock) return mockBackend.rollbackSession(id, req);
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
    if (this.useMock) return mockBackend.renameSessionGroup(req);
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
    if (this.useMock) return mockBackend.revertSessionFile(id, path);
    return requestJson<RevertFileResponse>(
      `/api/sessions/${encodeURIComponent(id)}/git/revert-file`,
      {
        method: 'POST',
        body: JSON.stringify({ path }),
      },
    );
  }

  async getSessionEvents(sessionId: string, afterId?: number): Promise<SessionEvent[]> {
    if (this.useMock) return mockBackend.getEvents(sessionId, afterId).events;
    const q = afterId ? `?afterId=${afterId}` : '';
    const res = await requestJson<EventsQueryResponse | SessionEvent[]>(
      `/api/sessions/${encodeURIComponent(sessionId)}/events${q}`,
    );
    return Array.isArray(res) ? res : res.events ?? [];
  }

  async sendMessage(sessionId: string, text: string, flow?: FlowMode): Promise<void> {
    if (this.useMock) {
      mockBackend.sendMessage(sessionId, text);
      return;
    }
    await requestJson(`/api/sessions/${encodeURIComponent(sessionId)}/messages`, {
      method: 'POST',
      body: JSON.stringify({ text, flow }),
    });
  }

  async abortSession(sessionId: string): Promise<void> {
    if (this.useMock) {
      mockBackend.abortSession(sessionId);
      return;
    }
    await requestJson(`/api/sessions/${encodeURIComponent(sessionId)}/abort`, {
      method: 'POST',
      body: JSON.stringify({}),
    });
  }

  async connectTerminal(sessionId: string): Promise<void> {
    if (this.useMock) return;
    await requestJson(`/api/sessions/${encodeURIComponent(sessionId)}/terminal/connect`, { method: 'POST' });
  }

  async getTerminalScreen(sessionId: string): Promise<{
    data: string; active: boolean; sequence: number; cols: number; rows: number;
  }> {
    if (this.useMock) return { ...mockBackend.getSessionTerminal(sessionId), sequence: 0, cols: 120, rows: 36 };
    return requestJson(`/api/sessions/${encodeURIComponent(sessionId)}/terminal?screen=1`);
  }

  async getSessionTerminal(
    sessionId: string,
  ): Promise<{ sessionId: string; data: string; active: boolean }> {
    if (this.useMock) return mockBackend.getSessionTerminal(sessionId);
    return requestJson<{ sessionId: string; data: string; active: boolean }>(
      `/api/sessions/${encodeURIComponent(sessionId)}/terminal`,
    );
  }

  async sendTerminalInput(sessionId: string, data: string): Promise<void> {
    if (this.useMock) {
      mockBackend.sendTerminalInput(sessionId, data);
      return;
    }
    await requestJson(`/api/sessions/${encodeURIComponent(sessionId)}/terminal/input`, {
      method: 'POST',
      body: JSON.stringify({ data }),
    });
  }

  async resizeTerminal(sessionId: string, cols: number, rows: number): Promise<void> {
    if (this.useMock) return;
    await requestJson(`/api/sessions/${encodeURIComponent(sessionId)}/terminal/resize`, {
      method: 'POST',
      body: JSON.stringify({ cols, rows }),
    });
  }

  async listNeedsYou(): Promise<NeedsYouListResponse> {
    if (this.useMock) return mockBackend.listNeedsYou();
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
    if (this.useMock) return mockBackend.resolveNeedsYou(id, req);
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
    if (this.useMock) return mockBackend.getDiff(sessionId);
    return requestJson<SessionDiffResponse>(
      `/api/sessions/${encodeURIComponent(sessionId)}/diff`,
    );
  }

  async getSessionArtifacts(sessionId: string): Promise<Artifact[]> {
    if (this.useMock) return mockBackend.getArtifacts(sessionId).artifacts;
    const res = await requestJson<ArtifactsListResponse | Artifact[]>(
      `/api/sessions/${encodeURIComponent(sessionId)}/artifacts`,
    );
    return Array.isArray(res) ? res : res.artifacts ?? [];
  }

  async createArtifact(sessionId: string, req: CreateArtifactRequest): Promise<Artifact> {
    if (this.useMock) return mockBackend.createArtifact(sessionId, req);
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
    if (this.useMock) return mockBackend.updateArtifact(artifactId, req);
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
    if (this.useMock) return mockBackend.deleteArtifact(artifactId);
    const res = await requestJson<{ ok?: boolean; id?: number }>(
      `/api/artifacts/${encodeURIComponent(String(artifactId))}`,
      { method: 'DELETE' },
    );
    return { ok: res.ok ?? true, id: res.id ?? artifactId };
  }

  async deleteTask(id: string): Promise<{ ok: boolean; id: string }> {
    if (this.useMock) return mockBackend.deleteTask(id);
    const res = await requestJson<{ ok?: boolean; id?: string }>(
      `/api/tasks/${encodeURIComponent(id)}`,
      { method: 'DELETE' },
    );
    return { ok: res.ok ?? true, id: res.id ?? id };
  }

  async readSessionFile(sessionId: string, filePath: string): Promise<ReadFileResponse> {
    if (this.useMock) return mockBackend.readFile(filePath);
    return requestJson<ReadFileResponse>(
      `/api/sessions/${encodeURIComponent(sessionId)}/file?path=${encodeURIComponent(filePath)}`,
    );
  }

  async getInsightsToday(projectId?: string | null): Promise<InsightsResponse> {
    if (this.useMock) return mockBackend.getInsightsToday(projectId);
    const q = projectId ? `?projectId=${encodeURIComponent(projectId)}` : '';
    return requestJson<InsightsResponse>(`/api/insights/today${q}`);
  }

  // ---- Remote SSH Hosts (Wave 4) ----

  async listRemoteHosts(): Promise<RemoteHostsListResponse> {
    if (this.useMock) return mockBackend.listRemoteHosts();
    const res = await requestJson<RemoteHostsListResponse | RemoteHost[]>('/api/remote-hosts');
    if (Array.isArray(res)) {
      return { items: res };
    }
    return { items: res.items ?? [] };
  }

  async createRemoteHost(req: CreateRemoteHostRequest): Promise<RemoteHost> {
    if (this.useMock) return mockBackend.createRemoteHost(req);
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
    if (this.useMock) return mockBackend.updateRemoteHost(id, req);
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
    if (this.useMock) return mockBackend.deleteRemoteHost(id);
    const res = await requestJson<{ ok?: boolean }>(
      `/api/remote-hosts/${encodeURIComponent(id)}`,
      { method: 'DELETE' },
    );
    return { ok: res.ok ?? true };
  }

  async probeRemoteHost(id: string): Promise<RemoteHostProbeResult> {
    if (this.useMock) return mockBackend.probeRemoteHost(id);
    const res = await requestJson<
      RemoteHostProbeResult | { result: RemoteHostProbeResult } | { probe: RemoteHostProbeResult }
    >(`/api/remote-hosts/${encodeURIComponent(id)}/probe`, {
      method: 'POST',
      body: JSON.stringify({}),
    });
    if ('result' in res && res.result) return res.result;
    if ('probe' in res && res.probe) return res.probe;
    return res as RemoteHostProbeResult;
  }

  async installRemoteHostHooks(
    id: string,
    cwd?: string,
  ): Promise<{ ok: boolean; path?: string; message?: string }> {
    if (this.useMock) return mockBackend.installRemoteHostHooks(id, cwd);
    const res = await requestJson<{
      ok: boolean;
      path?: string;
      filePath?: string;
      message?: string;
    }>(`/api/remote-hosts/${encodeURIComponent(id)}/install-hooks`, {
      method: 'POST',
      body: JSON.stringify(cwd ? { cwd } : {}),
    });
    return {
      ok: res.ok,
      path: res.path ?? res.filePath,
      message: res.message,
    };
  }

  /**
   * Subscribe to GET /api/stream with automatic reconnect backoff and connection status updates.
   * Supports both unnamed SSE JSON envelopes and named event types.
   */
  connectStream(
    onEnvelope: (env: SseEnvelope) => void,
    onStateChange: (state: SseConnectionState) => void,
  ): () => void {
    if (this.useMock) {
      onStateChange('mock');
      return mockBackend.subscribe(onEnvelope);
    }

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
      'needs_you',
      'artifact',
      'artifact_deleted',
      'usage',
      'terminal',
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

export const apiClient = new RelayApiClient(getInitialMockMode());
