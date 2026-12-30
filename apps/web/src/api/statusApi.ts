// Quotas of the agents and the state of a checkout.
import type { AgentLimits, GitState } from '@relay/shared';
import { requestJson } from './request';

export const getLimits = () => requestJson<{ limits: AgentLimits[] }>('/api/limits').then(r => r.limits);
export const getGit = (scope: 'sessions' | 'projects', id: string, refresh = false) =>
  requestJson<GitState>(`/api/${scope}/${encodeURIComponent(id)}/git${refresh ? '?refresh=1' : ''}`);
