// Quotas of the agents and the state of a checkout.
import type { AgentLimits, DeviceModels, GitState, RemoteHost } from '@relay/shared';
import { requestJson } from './request';

export const getLimits = () => requestJson<{ limits: AgentLimits[] }>('/api/limits').then(r => r.limits);
export const getDeviceModels = (hostId: string | null, refresh = false) =>
  requestJson<DeviceModels>(`/api/models?${new URLSearchParams({ ...(hostId ? { hostId } : {}), ...(refresh ? { refresh: '1' } : {}) })}`);
export const getGit = (scope: 'sessions' | 'projects', id: string, refresh = false) =>
  requestJson<GitState>(`/api/${scope}/${encodeURIComponent(id)}/git${refresh ? '?refresh=1' : ''}`);
export const getHostStatus = (id: string) => requestJson<RemoteHost>(`/api/remote-hosts/${encodeURIComponent(id)}/status`);
