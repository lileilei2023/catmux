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

  /**
   * Grey text on Claude's input line while nothing is typed there, and whether a turn is running.
   * What the user types is not grey, and the whole line has to be.
   */
  async inputHint(): Promise<{ text: string | null; busy: boolean }> {
    const rows = await this.rows();
    let at = rows.length - 1;
    while (at > 0 && !(/^[❯>]\u00a0/.test(rows[at]!) && /─{3,}/.test(rows[at - 1]!))) at -= 1;
    if (at < 1) return { text: null, busy: false };
    const busy = rows.slice(at).some((row) => /esc to interrupt/.test(row));
    if (!/^─{3,}/.test(rows[at + 1] ?? '')) return { text: null, busy };
    const { active } = this.term.buffer;
    const line = active.getLine(active.baseY + at)!;
    for (let x = 2; x < this.term.cols; x += 1) {
      const cell = line.getCell(x);
      // The cursor may stand on the first letter, drawn in reverse.
      if (cell?.getChars().trim() && !cell.isDim() && !(x === 2 && cell.isInverse())) return { text: null, busy };
    }
    return { text: rows[at]!.slice(2).trim() || null, busy };
  }

  /** Something typed on Claude's input line and not sent yet: text there that is not grey. */
  async typedInput(): Promise<boolean> {
    const rows = await this.rows();
    let at = rows.length - 1;
    while (at > 0 && !(/^[❯>]\u00a0/.test(rows[at]!) && /─{3,}/.test(rows[at - 1]!))) at -= 1;
    if (at < 1) return false;
    const { active } = this.term.buffer;
    // A long text wraps over more rows, up to the line under the input; without that line only the first row is sure.
    const below = rows.findIndex((row, y) => y > at && /^─{3,}/.test(row));
    for (let y = at; y < (below < 0 ? at + 1 : below); y += 1) {
      const line = active.getLine(active.baseY + y);
      for (let x = y === at ? 2 : 0; line && x < this.term.cols; x += 1) {
        const cell = line.getCell(x);
        if (cell?.getChars().trim() && !cell.isDim() && !(y === at && x === 2 && cell.isInverse())) return true;
      }
    }
    return false;
  }

  /** The last thing on the screen, such as an error. */
  async lastLine(): Promise<string> {
    return (await this.rows()).map((row) => row.trim()).filter(Boolean).at(-1) ?? '';
  }

  dispose() {
    this.term.dispose();
  }
}
