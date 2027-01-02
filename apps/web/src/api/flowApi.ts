// Requirements, lanes, trains, pull requests, runs and pipelines.
import type {
  BatchChoice,
  BatchPlan,
  BatchView,
  CommandSuggestions,
  Definition,
  DefinitionDraft,
  MyBlock,
  PlanStep,
  Departure,
  HistoryResponse,
  HomeEntry,
  IssueSync,
  Item,
  ItemDetail,
  NeedsYouItem,
  Pipeline,
  PipelineAssistRequest,
  PipelineDraft,
  PipelineUsage,
  PoolState,
  PoolLaunchRequest,
  PoolLaunchResponse,
  Priority,
  PullRequest,
  Project,
  RelaySettings,
  Trial,
  TrialResult,
  Run,
  RunLogResponse, StrayMessagesResponse,
  SuggestionsResponse,
  Task,
  ToolStatus,
  Train,
  TrainDetail,
  TrainView,
} from '@relay/shared';
import { ApiError, requestJson } from './request';

const id = encodeURIComponent;
const send = <T,>(method: string, url: string, body: unknown = {}) =>
  requestJson<T>(url, { method, body: JSON.stringify(body) });

// ---- Settings ----

export const getSettings = () => requestJson<RelaySettings>('/api/settings');
export const updateSettings = (patch: Partial<RelaySettings>) => send<RelaySettings>('PATCH', '/api/settings', patch);
export const getSuggestions = () => requestJson<SuggestionsResponse>('/api/suggestions').then(r => r.suggestions);

// ---- Requirements ----

export const getHome = () => requestJson<{ entries: HomeEntry[] }>('/api/home').then(r => r.entries);
export const getItem = (itemId: string) => requestJson<ItemDetail>(`/api/items/${id(itemId)}`);
export const markItemSeen = (itemId: string) => send<Item>('POST', `/api/items/${id(itemId)}/seen`);
export const updateItem = (itemId: string, patch: { title?: string; accept?: string[]; status?: 'cancelled' | 'todo'; priority?: Priority; confirmed?: true }) =>
  send<Item>('PATCH', `/api/items/${id(itemId)}`, patch);
/** Requirements that stop when this chat is deleted. */
export const getUnfinished = (sessionId: string) => requestJson<{ items: Item[] }>(`/api/sessions/${id(sessionId)}/unfinished`).then(r => r.items);
/** By hand. With a commit that is not in the main branch the server asks again, unless `anyway`. */
export const completeItem = (itemId: string, body: { note: string; commit?: string; anyway?: boolean }) => send<Item>('POST', `/api/items/${id(itemId)}/complete`, body);
export const releaseItem = (itemId: string, note: string) => send<Item>('POST', `/api/items/${id(itemId)}/release`, { note });
/** Its whole lane goes to that chat, or to a new one with null. */
export const handOverItem = (itemId: string, session_id: string | null, note: string) =>
  send<{ item: Item; session_id: string }>('POST', `/api/items/${id(itemId)}/handover`, { session_id, note });
export const createItem = (project_id: string, title: string, accept: string[] = [], source: 'manual' | 'chat' = 'manual') =>
  send<Item>('POST', '/api/items', { project_id, title, accept, source });
export const getPool = (projectId: string) => requestJson<PoolState>(`/api/projects/${id(projectId)}/pool`);
/** Looks at the open issues on GitHub now. */
export const syncIssues = (projectId: string) => send<IssueSync>('POST', `/api/projects/${id(projectId)}/sync-issues`);
/** How these would be spread over chats; nothing starts yet. */
export const planBatch = (ids: string[]) => send<BatchPlan>('POST', '/api/items/plan-batch', { ids });
export const startPoolDraft = (draft: PoolLaunchRequest) => send<PoolLaunchResponse>('POST', '/api/items/start-batch', draft);
/** Has a model sort the pool, in a chat of its own. Costs tokens. */
export const tidyPool = (projectId: string) => send<{ session_id: string }>('POST', `/api/projects/${id(projectId)}/tidy`);
export const applyTidy = (projectId: string, need_id: string, skip: string[]) =>
  send<{ priorities: number; merges: number }>('POST', `/api/projects/${id(projectId)}/tidy/apply`, { need_id, skip });

/** Picks an entry of a menu Claude shows in its terminal. */
export const answerMenu = (needId: string, index: number) =>
  send<NeedsYouItem>('POST', `/api/needs-you/${id(needId)}/resolve`, { answer: String(index), resolution: { decision: 'answer', answer: String(index) } });

// ---- Lanes and trains ----

/** Goes on without the step a lane or a train stopped at. */
export const skipLaneStep = (taskId: string) => send<unknown>('POST', `/api/tasks/${id(taskId)}/skip-step`);
export const skipTrainStep = (trainId: string) => send<unknown>('POST', `/api/trains/${id(trainId)}/skip-step`);
export const retryLane = (taskId: string) => send<unknown>('POST', `/api/tasks/${id(taskId)}/retry`);
/** A stopped lane goes on by another pipeline. `earlier`: branches where the work was found already written. */
export const goByNewerPipeline = (task_ids: string[]) => send<{ lanes: number }>('POST', '/api/tasks/newer-pipeline', { task_ids });
export const switchLanePipeline = (taskId: string, pipeline_id: string) => send<{ task: Task; earlier: string[] }>('POST', `/api/tasks/${id(taskId)}/pipeline`, { pipeline_id });
export const listTrains = () => requestJson<{ items: Train[] }>('/api/trains').then(r => r.items ?? []);
/** Trains under way, with where they are. */
export const listOpenTrains = () => requestJson<{ trains: TrainView[] }>('/api/trains/open').then(r => r.trains);
export const getTrain = (trainId: string) => requestJson<TrainDetail>(`/api/trains/${id(trainId)}`);
export const listHistory = (projectId: string | null, query: string, limit: number) =>
  requestJson<HistoryResponse>(`/api/history?${new URLSearchParams({ ...(projectId ? { projectId } : {}), ...(query ? { q: query } : {}), limit: String(limit) })}`);
export const getDeparture = (trainId: string) => requestJson<Departure>(`/api/trains/${id(trainId)}/departure`);
/** `release` answers "did it go out?" when the outcome of a release is not known. */
export const depart = (trainId: string, release?: 'done' | 'again') =>
  send<Train>('POST', `/api/trains/${id(trainId)}/depart`, release ? { release } : {});


// ---- Pull requests and runs ----

export const getPullRequest = (prId: string) =>
  requestJson<{ pull_request: PullRequest; diff: string }>(`/api/pull-requests/${id(prId)}`);
export const syncPullRequest = (prId: string) => send<PullRequest>('POST', `/api/pull-requests/${id(prId)}/sync`);
/** Sends CI failures and trusted comments back to the chat the work came from. */
export const fixPullRequest = (prId: string) =>
  send<{ triggered: boolean; reason?: string; message?: string }>('POST', `/api/pull-requests/${id(prId)}/fix`);
export const getRunLog = (runId: string, after: number, before?: number) =>
  requestJson<RunLogResponse>(`/api/runs/${id(runId)}/log?after=${after}${before ? `&before=${before}` : ''}`);
/** The chat passes it on: only the chat can reach its subagents. */
export const messageRun = (runId: string, text: string) => send<{ ok: true }>('POST', `/api/runs/${id(runId)}/message`, { text });
/** Messages for the chat that went to one of its subagents. */
export const getStrays = (sessionId: string) =>
  requestJson<StrayMessagesResponse>(`/api/sessions/${id(sessionId)}/strays`).then(r => r.strays);
export const listSessionRuns = (sessionId: string) =>
  requestJson<{ runs: Run[] }>(`/api/runs?sessionId=${id(sessionId)}`).then(r => r.runs);

// ---- Pipelines, commands and tools ----

export const listPipelines = (projectId: string) =>
  requestJson<{ pipelines: Pipeline[] }>(`/api/pipelines?projectId=${id(projectId)}`).then(r => r.pipelines);
export const getPipelineUsage = (pipelineId: string) => requestJson<PipelineUsage>(`/api/pipelines/${id(pipelineId)}/usage`);
export const createPipeline = (project_id: string, draft: PipelineDraft) =>
  send<Pipeline>('POST', '/api/pipelines', { project_id, ...draft });
/** Asks a model: costs tokens, once. */
export const assistPipeline = (projectId: string, body: PipelineAssistRequest) => send<{ session_id: string }>('POST', `/api/projects/${id(projectId)}/pipelines/assist`, body);
export const applyPipelines = (projectId: string, need_id: string, pick: { keep?: number[]; use?: number | null; commands: boolean }) =>
  send<{ pipeline_id: string | null; project: Project }>('POST', `/api/projects/${id(projectId)}/pipelines/apply`, { need_id, ...pick });
export const sharePipeline = (pipelineId: string) => send<Pipeline>('POST', `/api/pipelines/${id(pipelineId)}/share`);
export const useTemplateHere = (pipelineId: string, project_id: string) => send<{ pipeline: Pipeline; open: string[]; project: Project }>('POST', `/api/pipelines/${id(pipelineId)}/use`, { project_id });
export const templateSeen = (projectId: string, pipeline_id: string) => send<{ ok: true }>('POST', `/api/projects/${id(projectId)}/template-seen`, { pipeline_id });
export interface PipelineExtras {
  trial: Trial | null;
  tried: Record<string, TrialResult>;
  /** Pipelines whose template has changed since. */
  news: Record<string, { template: string; draft: PipelineDraft }>;
  asking: Array<{ session_id: string; base: string | null }>;
}
export const getPipelineExtras = (projectId: string) => requestJson<PipelineExtras>(`/api/projects/${id(projectId)}/pipeline-extras`);
export const startTrial = (projectId: string, commands: Array<{ command: string; label: string }>) => send<Trial>('POST', `/api/projects/${id(projectId)}/trial`, { commands });
export const ignoreQuota = (projectId: string) => send<{ ok: true }>('POST', `/api/projects/${id(projectId)}/quota-go`);
export const savePipeline = (pipelineId: string, draft: PipelineDraft) =>
  send<Pipeline>('PUT', `/api/pipelines/${id(pipelineId)}`, draft);
export const deletePipeline = (pipelineId: string) =>
  requestJson<unknown>(`/api/pipelines/${id(pipelineId)}`, { method: 'DELETE' });
export const getSuggestedCommands = (projectId: string) =>
  requestJson<CommandSuggestions>(`/api/projects/${id(projectId)}/suggested-commands`);
export const getTools = (hostId: string | null, refresh: boolean) =>
  requestJson<{ tools: ToolStatus[]; checked_at: number }>(`/api/tools?${new URLSearchParams({ ...(hostId ? { hostId } : {}), ...(refresh ? { refresh: '1' } : {}) })}`);

// ---- Tasks waiting for a schedule ----

export const listTasks = (projectId: string) =>
  requestJson<{ items: Task[] }>(`/api/tasks?projectId=${id(projectId)}`).then(r => r.items ?? []);
/** Only an API key may work unattended, so what a schedule picks up is marked for it. */
export const queueForSchedule = (project_id: string, title: string) =>
  send<unknown>('POST', '/api/tasks', { project_id, title, description: '', runner_mode: 'api_sdk', status: 'ready' });

// ---- Pipelines in three parts, behind the server's test switch ----

export const getPipelinePreview = () => requestJson<{ open: boolean }>('/api/pipeline-preview').then(r => r.open);
export const listDefinitions = (projectId: string) =>
  requestJson<{ definitions: Definition[] }>(`/api/definitions?projectId=${id(projectId)}`).then(r => r.definitions);
export const listMyBlocks = (projectId: string) =>
  requestJson<{ blocks: MyBlock[] }>(`/api/my-blocks?projectId=${id(projectId)}`).then(r => r.blocks);
export const deleteMyBlock = (blockId: string) => requestJson<unknown>(`/api/my-blocks/${id(blockId)}`, { method: 'DELETE' });
export const getProjectDefinition = (projectId: string) =>
  requestJson<{ definition_id: string | null }>(`/api/projects/${id(projectId)}/definition`).then(r => r.definition_id);
export const setProjectDefinition = (projectId: string, definition_id: string | null) =>
  send<{ definition_id: string | null }>('PUT', `/api/projects/${id(projectId)}/definition`, { definition_id });

/** Saved by name. With several of that name the server changes none, and says which there are. */
export type SavedByName<T> = { saved: T; created: boolean; choices?: never } | { choices: T[]; saved?: never };
async function saveByName<T>(url: string, body: object): Promise<SavedByName<T>> {
  const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const data = await res.json().catch(() => ({})) as { choices?: T[]; problems?: string[]; error?: string };
  if (res.status === 409 && data.choices) return { choices: data.choices };
  if (!res.ok) throw new ApiError(data.problems?.join('；') || data.error || `${res.status} ${res.statusText}`, res.status);
  return { saved: data as T, created: res.status === 201 };
}
/** `project_id` null: for every project. `id` says which one is meant. */
export const saveDefinition = (project_id: string | null, draft: DefinitionDraft, definitionId?: string) =>
  saveByName<Definition>('/api/definitions', { ...draft, project_id, ...(definitionId ? { id: definitionId } : {}) });
export const saveMyBlock = (name: string, block: PlanStep, blockId?: string, project_id: string | null = null) =>
  saveByName<MyBlock>('/api/my-blocks', { name, block, project_id, ...(blockId ? { id: blockId } : {}) });

// ---- The steps before requirements are split ----

export const listBatches = (match: { sessionId?: string; open?: boolean }) =>
  requestJson<{ batches: BatchView[] }>(`/api/batches?${new URLSearchParams({ ...(match.sessionId ? { sessionId: match.sessionId } : {}), ...(match.open ? { open: '1' } : {}) })}`).then(r => r.batches);
export const getBatch = (batchId: string) => requestJson<BatchView>(`/api/batches/${id(batchId)}`);
export const cancelBatch = (batchId: string) => send<BatchView>('POST', `/api/batches/${id(batchId)}/cancel`);
export const retryBatchStep = (batchId: string, stepId: string) => send<BatchView>('POST', `/api/batches/${id(batchId)}/retry`, { stepId });
/** For the try it was picked for; picking the same again does nothing more. */
export const chooseBatchStep = (batchId: string, stepId: string, attempt: number, choice: BatchChoice) =>
  send<BatchView>('POST', `/api/batches/${id(batchId)}/choose`, { stepId, attempt, choice });
