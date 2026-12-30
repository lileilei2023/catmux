import { describe, expect, it } from 'vitest';
import { TerminalScreen } from '../routes/terminal-screen.js';
import { RelayDatabase } from '../db/database.js';

describe('Terminal reconnect and historical events', () => {
  it('restores screen contents, not overwritten spinner frames', async () => {
    const screen = new TerminalScreen();
    try {
      screen.resize(90, 25);
      screen.write('\x1b[?1049h\x1b[Hloading 23%\r');
      screen.write('\x1b[2K完成\r\nobsolete\x1b[2;1H\x1b[Knext');
      const frame = await screen.snapshot();
      expect(frame).toMatchObject({ sequence: 2, cols: 90, rows: 25 });
      expect(frame.data).toContain('完成');
      expect(frame.data).toContain('next');
      expect(frame.data).not.toMatch(/loading|obsolete/);
    } finally {
      screen.dispose();
    }
  });

  it('preserves real messages, hides legacy API snapshots and resets the cursor for a different CLI session', () => {
    const db = new RelayDatabase(':memory:');
    try {
      const project = db.createProject({ name: 'test', cwd: '/tmp' });
      const session = db.createSession({
        project_id: project.id, runner_mode: 'native', title: 'test', cwd: '/tmp',
        claude_session_id: 'first', status: 'running',
      });
      const add = (kind: 'user' | 'assistant', text: string, extra = {}) =>
        db.appendEvent({ session_id: session.id, kind, payload: { text, ...extra } });
      add('user', '你好');
      add('user', '<system-reminder>\nAuto-memory is shown below.\n</system-reminder>');
      add('user', '你好');
      add('assistant', '# Environment\nYou have been invoked in the following environment: private');
      add('assistant', '你好！', { messageId: 'msg-one', stopReason: 'end_turn' });
      expect(db.listEvents(session.id).map(e => e.payload.text)).toEqual(['你好', '你好！']);
      db.reconcileOnStartup();
      expect(db.getSession(session.id)?.status).toBe('idle');
      db.saveTranscriptOffset(session.id, 789);
      db.updateSession(session.id, { archived: true });
      expect(db.transcriptCursor(session.id).offset).toBe(789);
      db.updateSession(session.id, { claude_session_id: 'second' });
      expect(db.transcriptCursor(session.id).offset).toBe(0);
    } finally {
      db.close();
    }
  });
});
