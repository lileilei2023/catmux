// Tabs above a chat.
import type { ChatTab, TabsResponse, TabTerminal } from '@relay/shared';
import { requestJson } from './request';

const id = encodeURIComponent;
const send = <T,>(method: string, url: string, body: unknown = {}) => requestJson<T>(url, { method, body: JSON.stringify(body) });

export const listTabs = (sessionId: string) => requestJson<TabsResponse>(`/api/sessions/${id(sessionId)}/tabs`).then(r => r.tabs);
export const addTab = (sessionId: string, tab: { kind: ChatTab['kind']; path?: string }) => send<ChatTab>('POST', `/api/sessions/${id(sessionId)}/tabs`, tab);
export const setTabUrl = (tabId: string, url: string) => send<ChatTab>('PATCH', `/api/tabs/${id(tabId)}`, { url });
/** An empty title takes the given name away. */
export const renameTab = (tabId: string, title: string) => send<ChatTab>('PATCH', `/api/tabs/${id(tabId)}`, { title });
export const closeTab = (tabId: string) => send<{ ok: true }>('DELETE', `/api/tabs/${id(tabId)}`);
/** Best first. A server without the search, or a machine out of reach, finds nothing. */
export const findFiles = (sessionId: string, query: string): Promise<string[]> =>
  requestJson<{ items: string[] }>(`/api/sessions/${id(sessionId)}/file-search?q=${id(query)}`).then(r => (Array.isArray(r.items) ? r.items : []), () => []);
export const connectTab = (tabId: string, options: { cols: number; rows: number; anew?: boolean }) =>
  send<TabTerminal>('POST', `/api/tabs/${id(tabId)}/connect`, options);
export const typeInTab = (tabId: string, data: string) => send<unknown>('POST', `/api/tabs/${id(tabId)}/input`, { data });
export const resizeTab = (tabId: string, cols: number, rows: number) => send<unknown>('POST', `/api/tabs/${id(tabId)}/resize`, { cols, rows });
