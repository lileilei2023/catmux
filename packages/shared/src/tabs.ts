// Tabs above a chat, next to the chat itself.

/**
 * connecting: not there yet, or the connection dropped and is being tried again.
 * ended: the shell was left with "exit", or could not start.
 */
export type TabState = 'idle' | 'connecting' | 'open' | 'ended';

export interface ChatTab {
  id: string;
  session_id: string;
  kind: 'terminal';
  title: string;
  state: TabState;
  /** Why it ended or is not connected, for people. */
  note: string | null;
  created_at: number;
}

export interface TabsResponse { tabs: ChatTab[] }

export interface TabTerminal { tab: ChatTab; cols: number; rows: number; sequence: number; data: string }
