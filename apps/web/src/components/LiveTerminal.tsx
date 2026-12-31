import { useEffect, useRef, type RefObject } from 'react';
import type { Terminal } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';
import { useRelay } from '../store/RelayContext';

export interface TerminalSource {
  /** Its output on the stream carries this id. */
  id: string;
  /** The screen as it is now; `active` when it takes input. The size is what fits here. */
  load: (size: { cols: number; rows: number }) => Promise<{ data: string; active: boolean; sequence: number; cols: number; rows: number }>;
  send: (data: string) => Promise<void>;
  resize: (cols: number, rows: number) => Promise<void>;
}

export type TerminalStatus = 'connecting' | 'live' | 'readonly' | 'failed';

const FONT = 13;
const LINE = 1.2;

/**
 * A terminal that runs on the server. It is drawn from a snapshot and then from the stream;
 * leaving it, or a reload, changes nothing for what runs in it.
 */
export function LiveTerminal({ source, ended = false, attempt = 0, onStatus, terminalRef }: {
  source: TerminalSource; ended?: boolean; attempt?: number;
  onStatus: (status: TerminalStatus) => void; terminalRef?: RefObject<Terminal | null>;
}) {
  const { subscribeTerminal, sseStatus } = useRelay();
  const container = useRef<HTMLDivElement>(null);
  const own = useRef<Terminal | null>(null);
  const terminal = (terminalRef ?? own) as { current: Terminal | null };
  const now = useRef({ source, onStatus });
  now.current = { source, onStatus };
  const { id } = source;

  useEffect(() => {
    const el = container.current;
    if (!el) return;
    let disposed = false;
    let observer: ResizeObserver | undefined;
    let lastSeq = 0;
    let ready = false;
    let queue: Promise<void> = Promise.resolve();
    const buffered: { sequence?: number; data: string }[] = [];
    const say = (status: TerminalStatus) => now.current.onStatus(status);
    function output(chunk: { sequence?: number; data: string }) {
      if (chunk.sequence !== undefined && chunk.sequence <= lastSeq) return;
      lastSeq = chunk.sequence ?? lastSeq;
      terminal.current?.write(chunk.data);
    }
    const unsubscribe = subscribeTerminal(chunk => {
      if (chunk.sessionId !== id) return;
      if (!ready) buffered.push(chunk);
      else output(chunk);
    });
    say('connecting');
    async function connect() {
      const fits = {
        cols: Math.min(500, Math.max(20, Math.floor(el!.clientWidth / (FONT * 0.602)) || 120)),
        rows: Math.min(250, Math.max(6, Math.floor(el!.clientHeight / (FONT * LINE)) || 36)),
      };
      const [{ Terminal }, { FitAddon }, snapshot] = await Promise.all([
        import('@xterm/xterm'), import('@xterm/addon-fit'), now.current.source.load(fits),
      ]);
      if (disposed || !el) return;
      const active = snapshot.active && !ended && sseStatus === 'connected';
      const term = new Terminal({
        cols: snapshot.cols, rows: snapshot.rows, scrollback: 3000,
        fontFamily: 'Menlo, Monaco, Consolas, monospace', fontSize: FONT, lineHeight: LINE,
        cursorBlink: active, disableStdin: !active,
        theme: { background: '#1f1e1c', foreground: '#edebe3', cursor: '#c5bcff', selectionBackground: '#444874' },
      });
      terminal.current = term;
      const fit = new FitAddon();
      term.loadAddon(fit);
      term.open(el);
      lastSeq = snapshot.sequence;
      // Restore the VT state before processing live deltas or accepting input.
      term.write(snapshot.data, () => {
        if (disposed) return;
        ready = true;
        buffered.forEach(output);
        buffered.length = 0;
        say(active ? 'live' : 'readonly');
        if (active) {
          term.onData(data => {
            // Serialize HTTP writes so arrow keys, IME text and paste stay ordered.
            queue = queue.then(() => now.current.source.send(data));
          });
          if (el.clientWidth) term.focus();
        }
        let previous = '';
        const sync = () => {
          if (disposed || !el.clientWidth || !el.clientHeight) return;
          fit.fit();
          const size = term.cols + 'x' + term.rows;
          if (active && size !== previous) {
            previous = size;
            queue = queue.then(() => now.current.source.resize(term.cols, term.rows));
          }
        };
        observer = new ResizeObserver(sync);
        observer.observe(el);
        sync();
      });
    }
    void connect().catch(() => { if (!disposed) say('failed'); });
    return () => {
      disposed = true;
      unsubscribe();
      observer?.disconnect();
      terminal.current?.dispose();
      terminal.current = null;
    };
  }, [id, ended, attempt, sseStatus, subscribeTerminal]);

  return <div className="term-output" ref={container} />;
}
