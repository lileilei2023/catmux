import type { CreateScheduleRequest, DeparturesResponse, DepartureTime, Schedule, ScheduleDryRunResult, UpdateScheduleRequest } from '@relay/shared';
import { requestJson } from './request';

const url = (id: string, action = '') => `/api/schedules/${encodeURIComponent(id)}${action}`;
const send = <T,>(method: string, path: string, body: unknown = {}) =>
  requestJson<T>(path, { method, body: JSON.stringify(body) });

// ---- When trains leave. No API key needed. ----

const departure = (id: string, action = '') => `/api/departures/${encodeURIComponent(id)}${action}`;
export type DepartureDraft = Pick<DepartureTime, 'cron_expr' | 'timezone' | 'missed_policy'>;
export const listDepartures = (projectId: string) => requestJson<DeparturesResponse>(`/api/departures?projectId=${encodeURIComponent(projectId)}`);
export const createDeparture = (project_id: string, draft: DepartureDraft) => send<DepartureTime>('POST', '/api/departures', { project_id, ...draft });
export const updateDeparture = (id: string, patch: Partial<DepartureDraft> & { enabled?: boolean }) => send<DepartureTime>('PATCH', departure(id), patch);
export const deleteDeparture = (id: string) => requestJson<unknown>(departure(id), { method: 'DELETE' });
export const runDepartureNow = (id: string) => send<DeparturesResponse>('POST', departure(id, '/run'));

// ---- Work that starts by the clock ----

export const listSchedules = (projectId: string) =>
  requestJson<{ items: Schedule[] }>(`/api/schedules?projectId=${encodeURIComponent(projectId)}`).then(r => r.items ?? []);
export const createSchedule = (req: CreateScheduleRequest) => send<Schedule>('POST', '/api/schedules', req);
export const updateSchedule = (id: string, req: UpdateScheduleRequest) => send<Schedule>('PATCH', url(id), req);
export const deleteSchedule = (id: string) => requestJson<unknown>(url(id), { method: 'DELETE' });
export const dryRunSchedule = (id: string) => send<ScheduleDryRunResult>('POST', url(id, '/dry-run'));
export const runScheduleNow = (id: string) =>
  send<{ startedTaskIds?: string[]; message?: string }>('POST', url(id, '/run-now'));
