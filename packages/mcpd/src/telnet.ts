// Client input on the mirror port, for terminals that connect with the
// Telnet service instead of raw.
//
// The mode is decided once, from the first bytes of the connection: a
// telnet client starts by negotiating (IAC WILL/WONT/DO/DONT/SB) before any
// user input, a raw client does not. A raw connection then passes through
// byte for byte for good, so binary transfers (loady, loadx) are safe even
// when their data happens to contain IAC sequences. In telnet mode:
// - option negotiation and subnegotiation are dropped, never sent to the board;
// - IAC IAC is one 0xff byte;
// - IAC IP ("interrupt process", what some clients send for Ctrl+C) is 0x03,
//   IAC EC is a backspace (0x7f), IAC BRK is a serial break (pushParts),
//   other commands are dropped;
// - CR NUL (a telnet Enter) is CR.

const IAC = 0xff, SB = 0xfa, SE = 0xf0, IP = 0xf4, EC = 0xf7, BRK = 0xf3;

/// In pushParts output: send a serial break here.
export const BREAK = Symbol("break");
export type Part = Buffer | typeof BREAK;
const WILL = 0xfb, DONT = 0xfe;

type St = "data" | "iac" | "opt" | "sb" | "sb_iac" | "cr";

export class TelnetFilter {
  private st: St = "data";
  private mode: "undecided" | "raw" | "telnet" = "undecided";
  /// A lone IAC that opened the connection, held until the next byte decides.
  private held: Buffer | null = null;

  /// The client spoke telnet.
  get telnet(): boolean { return this.mode === "telnet"; }

  /// Console input only (breaks dropped).
  push(chunk: Uint8Array): Buffer {
    return Buffer.concat(this.pushParts(chunk).filter((x): x is Buffer => x !== BREAK));
  }

  /// Console input in order, with BREAK where the client sent IAC BRK.
  pushParts(chunk: Uint8Array): Part[] {
    let buf = Buffer.from(chunk);
    if (this.mode === "undecided") {
      if (this.held) { buf = Buffer.concat([this.held, buf]); this.held = null; }
      if (!buf.length) return [];
      if (buf[0] !== IAC) this.mode = "raw";
      else if (buf.length === 1) { this.held = buf; return []; }
      else this.mode = buf[1] === SB || (buf[1] >= WILL && buf[1] <= DONT) ? "telnet" : "raw";
    }
    return this.mode === "raw" ? [buf] : this.filter(buf);
  }

  private filter(buf: Uint8Array): Part[] {
    const parts: Part[] = [];
    let out: number[] = [];
    for (const b of buf) {
      if (this.st === "cr") {
        this.st = "data";
        if (b === 0) continue;
      }
      switch (this.st) {
        case "data":
          if (b === IAC) this.st = "iac";
          else { out.push(b); if (b === 0x0d) this.st = "cr"; }
          break;
        case "iac":
          this.st = "data";
          if (b === IAC) out.push(IAC);
          else if (b === IP) out.push(0x03);
          else if (b === EC) out.push(0x7f);
          else if (b === BRK) {
            if (out.length) parts.push(Buffer.from(out));
            parts.push(BREAK);
            out = [];
          }
          else if (b >= WILL && b <= DONT) this.st = "opt";
          else if (b === SB) this.st = "sb";
          break;
        case "opt":
          this.st = "data";
          break;
        case "sb":
          if (b === IAC) this.st = "sb_iac";
          break;
        case "sb_iac":
          this.st = b === SE ? "data" : "sb";
          break;
      }
    }
    if (out.length) parts.push(Buffer.from(out));
    return parts;
  }
}
