import type { CreateScheduleRequest, Schedule, ScheduleDryRunResult, UpdateScheduleRequest } from '@relay/shared';
import { requestJson } from './request';

const url = (id: string, action = '') => `/api/schedules/${encodeURIComponent(id)}${action}`;
const send = <T,>(method: string, path: string, body: unknown = {}) =>
  requestJson<T>(path, { method, body: JSON.stringify(body) });

export const listSchedules = (projectId: string) =>
  requestJson<{ items: Schedule[] }>(`/api/schedules?projectId=${encodeURIComponent(projectId)}`).then(r => r.items ?? []);
export const createSchedule = (req: CreateScheduleRequest) => send<Schedule>('POST', '/api/schedules', req);
export const updateSchedule = (id: string, req: UpdateScheduleRequest) => send<Schedule>('PATCH', url(id), req);
export const deleteSchedule = (id: string) => requestJson<unknown>(url(id), { method: 'DELETE' });
export const dryRunSchedule = (id: string) => send<ScheduleDryRunResult>('POST', url(id, '/dry-run'));
export const runScheduleNow = (id: string) =>
  send<{ startedTaskIds?: string[]; message?: string }>('POST', url(id, '/run-now'));
