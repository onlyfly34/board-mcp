// Turns a raw UART byte stream into text lines the way a terminal would
// show them, so log queries see what a human saw on screen.
//
// Boards redraw with escape sequences: U-Boot's bootmenu repaints the whole
// screen with cursor positioning, shells erase typed characters with
// backspace + ESC[K / ESC[J, progress meters overwrite with a bare \r.
// Stripping escapes blindly would glue a whole bootmenu repaint into one
// line and keep every deleted character, so the few sequences that move the
// cursor or erase are interpreted; everything else (colors, modes) is dropped.

export type LineSink = (text: string, t: number) => void;

const ESC = "\x1b";

type EscState = "none" | "esc" | "csi" | "osc" | "charset";

export class LineAssembler {
  private buf: string[] = [];
  private col = 0;
  private row = 0;
  private started = false;
  private startT = 0;
  private esc: EscState = "none";
  private csi = "";
  private decoder = new TextDecoder("utf-8");
  private onLine: LineSink;

  constructor(onLine: LineSink) {
    this.onLine = onLine;
  }

  push(bytes: Uint8Array, t: number): void {
    const text = this.decoder.decode(bytes, { stream: true });
    for (const ch of text) this.feed(ch, t);
  }

  /// The unterminated tail (a prompt like `MT7988> ` never gets a newline).
  pending(): { text: string; t: number } | null {
    const text = this.text();
    return text ? { text, t: this.startT } : null;
  }

  private text(): string {
    return this.buf.join("").trimEnd();
  }

  private commit(force: boolean): void {
    const text = this.text();
    if (force || text) this.onLine(text, this.started ? this.startT : 0);
    this.buf = [];
    this.col = 0;
    this.started = false;
  }

  private feed(ch: string, t: number): void {
    if (!this.started) {
      this.started = true;
      this.startT = t;
    }
    switch (this.esc) {
      case "esc":
        if (ch === "[") { this.esc = "csi"; this.csi = ""; }
        else if (ch === "]") this.esc = "osc";
        else if (ch === "(" || ch === ")") this.esc = "charset";
        else this.esc = "none";
        return;
      case "charset":
        this.esc = "none";
        return;
      case "osc":
        if (ch === "\x07" || ch === "\\") this.esc = "none";
        return;
      case "csi": {
        const c = ch.charCodeAt(0);
        if (c >= 0x40 && c <= 0x7e) {
          this.esc = "none";
          this.applyCsi(this.csi, ch);
        } else {
          this.csi += ch;
        }
        return;
      }
    }
    switch (ch) {
      case ESC: this.esc = "esc"; return;
      case "\n": this.commit(true); return;
      case "\r": this.col = 0; return;
      case "\b": if (this.col > 0) this.col--; return;
      case "\t": {
        const next = (Math.floor(this.col / 8) + 1) * 8;
        while (this.col < next) this.put(" ");
        return;
      }
    }
    const c = ch.charCodeAt(0);
    if (c < 0x20 || c === 0x7f) return;
    this.put(ch);
  }

  private put(ch: string): void {
    while (this.buf.length < this.col) this.buf.push(" ");
    this.buf[this.col++] = ch;
  }

  private applyCsi(params: string, final: string): void {
    if (params.startsWith("?")) return;
    const p = params.split(";").map((x) => parseInt(x, 10));
    const n = (i: number, d: number) => (Number.isFinite(p[i]) ? p[i] : d);
    switch (final) {
      case "K": {
        const mode = n(0, 0);
        if (mode === 0) this.buf.length = Math.min(this.buf.length, this.col);
        else if (mode === 1) for (let i = 0; i < this.col && i < this.buf.length; i++) this.buf[i] = " ";
        else this.buf = [];
        return;
      }
      case "J": {
        const mode = n(0, 0);
        if (mode === 0) this.buf.length = Math.min(this.buf.length, this.col);
        else { this.commit(false); this.row = 1; }
        return;
      }
      case "H":
      case "f": {
        // A jump to another row ends the current line; same-row jumps
        // just move the cursor.
        const row = n(0, 1);
        if (row !== this.row) this.commit(false);
        this.row = row;
        this.col = n(1, 1) - 1;
        return;
      }
      case "G": this.col = n(0, 1) - 1; return;
      case "C": this.col += n(0, 1); return;
      case "D": this.col = Math.max(0, this.col - n(0, 1)); return;
      case "B":
      case "E": this.commit(false); return;
    }
  }
}
