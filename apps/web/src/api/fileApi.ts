import type { FileScope } from './client';
import { requestJson } from './request';

export interface FileEntry { name: string; directory: boolean }
export interface FileSearchResult { items: string[]; truncated: boolean }
export type RevealApp = 'finder' | 'vscode' | 'cursor';

const base = (scope: FileScope, id: string) => `/api/${scope}/${encodeURIComponent(id)}`;
const post = (scope: FileScope, id: string, route: 'files' | 'reveal', body: object) =>
  requestJson<{ path: string }>(`${base(scope, id)}/${route}`, { method: 'POST', body: JSON.stringify(body) });

export const listFolder = async (scope: FileScope, id: string, path: string) =>
  (await requestJson<{ items: FileEntry[] }>(`${base(scope, id)}/tree?path=${encodeURIComponent(path)}`)).items;

// Each of these answers with the path of what came out of it.
export const createFile = (scope: FileScope, id: string, path: string, directory = false) => post(scope, id, 'files', { op: 'create', path, directory });
export const renameFile = (scope: FileScope, id: string, path: string, to: string) => post(scope, id, 'files', { op: 'rename', path, to });
export const duplicateFile = (scope: FileScope, id: string, path: string) => post(scope, id, 'files', { op: 'duplicate', path });
export const trashFile = (scope: FileScope, id: string, path: string) => post(scope, id, 'files', { op: 'trash', path });
/** Opens it on the machine Saidone runs on; refused when the page is on another one. */
export const revealFile = (scope: FileScope, id: string, path: string, app: RevealApp = 'finder') => post(scope, id, 'reveal', { path, app });

export const searchFiles = (scope: FileScope, id: string, query: string, signal?: AbortSignal) =>
  requestJson<FileSearchResult>(`${base(scope, id)}/file-search?q=${encodeURIComponent(query)}`, { signal });

export const downloadUrl = (scope: FileScope, id: string, path: string) =>
  `${base(scope, id)}/raw/work/${path.split('/').map(encodeURIComponent).join('/')}?download=1`;
