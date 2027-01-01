// Tabs above a chat, next to the chat itself.

/**
 * connecting: not there yet, or the connection dropped and is being tried again.
 * ended: the shell was left with "exit", or could not start.
 */
export type TabState = 'idle' | 'connecting' | 'open' | 'ended';

export interface ChatTab {
  id: string;
  session_id: string;
  /** browser: a web page served on the chat's machine. file: a file of its workspace, to read. */
  kind: 'terminal' | 'browser' | 'file';
  title: string;
  /** Of a browser tab, as parseLocalAddress returns it; null until one is given. */
  url: string | null;
  /** Of a file tab, from the root of the workspace. */
  path: string | null;
  state: TabState;
  /** Why it ended or is not connected, for people. */
  note: string | null;
  created_at: number;
}

export interface TabsResponse { tabs: ChatTab[] }

export interface TabTerminal { tab: ChatTab; cols: number; rows: number; sequence: number; data: string }

const ADDRESS = /^(?:(https?):\/\/)?(?:(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\])(?::(\d{1,5}))?|:?(\d{1,5}))([/?#]\S*)?$/i;

/**
 * "3000", ":3000/a", "127.0.0.1:3000" and the like as "http://localhost:3000/a"; null for any other
 * machine. The name is always "localhost", which finds services on IPv4 and IPv6.
 */
export function parseLocalAddress(text: string): string | null {
  const m = ADDRESS.exec(text.trim());
  if (!m) return null;
  const [, scheme = 'http', , given, bare, rest = '/'] = m;
  const secure = scheme.toLowerCase() === 'https';
  const port = Number(given ?? bare ?? (secure ? 443 : 80));
  if (port < 1 || port > 65535) return null;
  return `http${secure ? 's' : ''}://localhost:${port}${rest.startsWith('/') ? '' : '/'}${rest}`;
}

/** Each preview has an origin of its own. Browsers lead every "*.localhost" to this machine without asking anyone. */
export const previewHost = (tabId: string) => `p${tabId.replace(/^tab_/, '')}.localhost`;
