// Tabs above a chat.
import type { ChatTab, TabsResponse, TabTerminal } from '@relay/shared';
import { requestJson } from './request';

const id = encodeURIComponent;
const send = <T,>(method: string, url: string, body: unknown = {}) => requestJson<T>(url, { method, body: JSON.stringify(body) });

export const listTabs = (sessionId: string) => requestJson<TabsResponse>(`/api/sessions/${id(sessionId)}/tabs`).then(r => r.tabs);
export const addTab = (sessionId: string, tab: { kind: ChatTab['kind'] }) => send<ChatTab>('POST', `/api/sessions/${id(sessionId)}/tabs`, tab);
export const setTabUrl = (tabId: string, url: string) => send<ChatTab>('PATCH', `/api/tabs/${id(tabId)}`, { url });
export const closeTab = (tabId: string) => send<{ ok: true }>('DELETE', `/api/tabs/${id(tabId)}`);
export const connectTab = (tabId: string, options: { cols: number; rows: number; anew?: boolean }) =>
  send<TabTerminal>('POST', `/api/tabs/${id(tabId)}/connect`, options);
export const typeInTab = (tabId: string, data: string) => send<unknown>('POST', `/api/tabs/${id(tabId)}/input`, { data });
export const resizeTab = (tabId: string, cols: number, rows: number) => send<unknown>('POST', `/api/tabs/${id(tabId)}/resize`, { cols, rows });
