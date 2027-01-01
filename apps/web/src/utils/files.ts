import type { RemoteHost } from '@relay/shared';

export const parentOf = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf('/')));
export const nameOf = (path: string) => path.slice(path.lastIndexOf('/') + 1);
export const joinPath = (dir: string, name: string) => (dir ? `${dir.replace(/\/$/, '')}/${name}` : name);

/** How much of a name to select for renaming: not the extension, and all of ".gitignore". */
export function stemLength(name: string, directory: boolean): number {
  const dot = name.lastIndexOf('.');
  return directory || dot <= 0 ? name.length : dot;
}

/** What is known by path, after `from` became `to`; or, with null, went away. */
export function movePaths<T>(known: Record<string, T>, from: string, to: string | null): Record<string, T> {
  return Object.fromEntries(Object.entries(known).flatMap(([path, value]) => {
    if (path !== from && !path.startsWith(from + '/')) return [[path, value]];
    return to === null ? [] : [[to + path.slice(from.length), value]];
  }));
}

/** Opens a file on an SSH machine in the VS Code of whoever clicks; null when only the remote shell knows the full path. */
export function vscodeRemoteLink(host: Pick<RemoteHost, 'username' | 'host' | 'port'>, absolute: string): string | null {
  if (!absolute.startsWith('/')) return null;
  const where = `${host.username}@${host.host}${host.port && host.port !== 22 ? `:${host.port}` : ''}`;
  return `vscode://vscode-remote/ssh-remote+${where}${absolute.split('/').map(encodeURIComponent).join('/')}`;
}
