import { mediaKind } from '@relay/shared';
export type PreviewKind = 'markdown' | 'page' | 'image' | 'pdf' | 'video' | 'audio' | 'source';

export function previewKind(path: string): PreviewKind {
  if (/\.(md|markdown)$/i.test(path)) return 'markdown';
  if (/\.html?$/i.test(path)) return 'page';
  return mediaKind(path) ?? 'source';
}

/** The file a link in another file means, from the root of the workspace; null when it leaves that or is no file. */
export function linkedPath(from: string, target: string): string | null {
  let to = target.replace(/[?#].*$/, '');
  try { to = decodeURIComponent(to); } catch { return null; }
  if (!to || /^([a-z][a-z0-9+.-]*:|\/\/)/i.test(to) || /[\\\x00-\x1f]/.test(to)) return null;
  const parts = to.startsWith('/') ? [] : from.split('/').slice(0, -1);
  for (const part of to.split('/')) {
    if (part === '..') { if (!parts.length) return null; parts.pop(); } else if (part && part !== '.') parts.push(part);
  }
  return parts.join('/') || null;
}

/** The file as the composer names it, so that every agent finds it again. */
export const citePath = (path: string) =>
  `@${path.split('/').map(part => encodeURIComponent(part).replace(/[()']/g, char => '%' + char.charCodeAt(0).toString(16))).join('/')} `;

/** The address of another file of the same workspace as the one served at rawUrl. */
export function siblingUrl(rawUrl: string, path: string): string {
  const root = rawUrl.match(/^\/api\/[^/]+\/[^/]+\/raw\/[^/]+\//)?.[0] ?? '';
  return root + path.split('/').map(encodeURIComponent).join('/');
}
