import headless from '@xterm/headless';
import serialization from '@xterm/addon-serialize';

// Keep the actual VT screen even while the browser drawer is closed. A raw
// tail can start halfway through a cursor movement or an alternate buffer.
export class TerminalScreen {
  private readonly term = new headless.Terminal({
    cols: 120, rows: 36, scrollback: 500, allowProposedApi: true,
  });
  private readonly serializer = new serialization.SerializeAddon();
  private sequence = 0;
  private applied = 0;
  private pending = Promise.resolve();

  constructor() {
    // The addon uses the shared xterm buffer API, without any browser DOM.
    this.term.loadAddon(this.serializer as unknown as Parameters<typeof this.term.loadAddon>[0]);
  }

  write(data: string) {
    const sequence = ++this.sequence;
    this.pending = new Promise<void>(resolve => {
      this.term.write(data, () => {
        this.applied = sequence;
        resolve();
      });
    });
    return sequence;
  }

  resize(cols: number, rows: number) {
    this.term.resize(cols, rows);
  }

  async snapshot() {
    await this.pending;
    return { cols: this.term.cols, rows: this.term.rows, sequence: this.applied,
      data: this.serializer.serialize({ scrollback: 500 }) };
  }

  /** The visible rows as text. */
  async rows(): Promise<string[]> {
    await this.pending;
    const { active } = this.term.buffer;
    return Array.from({ length: this.term.rows }, (_, i) => active.getLine(active.baseY + i)?.translateToString(true) ?? '');
  }

  dispose() {
    this.term.dispose();
  }
}
