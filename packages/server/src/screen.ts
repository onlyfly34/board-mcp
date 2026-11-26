// Server-side replica of the board's terminal screen, fed the same bytes as
// the user's terminal. Lets the `screen` tool answer "what is on screen
// now" (a bootmenu with its selected entry, a full-screen prompt) without
// asking the terminal for a picture.

import xtermHeadless from "@xterm/headless";
import type { Board, ScreenSource, ScreenView } from "@board-mcp/core";

const { Terminal } = xtermHeadless;

export class HeadlessScreen implements ScreenSource {
  private term: InstanceType<typeof Terminal>;
  private off: () => void;

  /// convertEol must match the user's terminal (xterm.js in a browser uses true), or bare
  /// \n moves down without returning and the replica drifts.
  constructor(board: Board, opts: { cols?: number; rows?: number; convertEol?: boolean } = {}) {
    this.term = new Terminal({
      cols: opts.cols ?? 80,
      rows: opts.rows ?? 24,
      convertEol: opts.convertEol ?? true,
      scrollback: 0,
      allowProposedApi: true,
    });
    this.off = board.onRx((bytes) => this.term.write(bytes));
  }

  resize(cols: number, rows: number): void {
    if (cols !== this.term.cols || rows !== this.term.rows) this.term.resize(cols, rows);
  }

  async snapshot(): Promise<ScreenView> {
    await new Promise<void>((r) => this.term.write("", r));
    const buf = this.term.buffer.active;
    const lines: string[] = [];
    const inverse: ScreenView["inverse"] = [];
    for (let row = 0; row < this.term.rows; row++) {
      const line = buf.getLine(buf.viewportY + row);
      if (!line) { lines.push(""); continue; }
      lines.push(line.translateToString(true));
      let start = -1;
      for (let col = 0; col <= this.term.cols; col++) {
        const cell = col < this.term.cols ? line.getCell(col) : undefined;
        const inv = !!cell && cell.isInverse() !== 0;
        if (inv && start < 0) start = col;
        if (!inv && start >= 0) {
          const text = line.translateToString(false, start, col).trimEnd();
          if (text) inverse.push({ row, start, end: col, text });
          start = -1;
        }
      }
    }
    return {
      cols: this.term.cols,
      rows: this.term.rows,
      cursor: { row: buf.cursorY, col: buf.cursorX },
      lines,
      inverse,
    };
  }

  dispose(): void {
    this.off();
    this.term.dispose();
  }
}
