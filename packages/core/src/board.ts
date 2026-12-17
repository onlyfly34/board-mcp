import { LineLog, type LineLogOptions } from "./linelog.ts";
import { BoardState } from "./boardstate.ts";
import { Lease } from "./lease.ts";
import { ubootPrompt, type UbootPrompt } from "./prompt.ts";

export type BridgeStatus = "online" | "port_closed" | "offline";

/// What the Hub needs from whoever owns the serial port (board-mcpd's
/// serialport handle, or a browser page using Web Serial). Writes go into the owner's own
/// queue, where human input keeps priority.
export interface BridgeLink {
  status(): BridgeStatus;
  write(bytes: Uint8Array, opts?: { paceMs?: number; signal?: AbortSignal }): Promise<void>;
  /// Hold the line in the break condition for ms (default 250), queued after
  /// earlier writes. Optional: an owner that cannot signal break leaves it
  /// out, and the break tools report no_break.
  sendBreak?(ms?: number): Promise<void>;
}

export type PowerState = "on" | "off" | "switching" | "tripped" | "unknown";

/// The board's power outlet, driven by whoever can reach the switch (the
/// switch sits on the bench LAN). Failures are
/// BridgeErrors (power_unreachable, power_auth_failed, power_failed, no_outlet, busy).
export interface PowerLink {
  status(): Promise<{ outlet: string; state: PowerState }>;
  /// cycle = off, wait offMs, on. Resolves with the settled state.
  /// onPowerOn is called right before the "on" command goes to the switch,
  /// so a caller can mark where the boot starts in the log.
  set(op: "on" | "off" | "cycle", opts?: { offMs?: number; onPowerOn?: () => void }): Promise<{ outlet: string; state: PowerState }>;
}

/// What the terminal shows right now, as text. Supplied by the Hub (it needs
/// a terminal emulator, which the core deliberately doesn't carry).
export type ScreenView = {
  cols: number;
  rows: number;
  cursor: { row: number; col: number };
  /// One string per screen row, trailing spaces trimmed.
  lines: string[];
  /// Reverse-video runs, e.g. the selected bootmenu entry.
  inverse: { row: number; start: number; end: number; text: string }[];
};

export interface ScreenSource {
  snapshot(): Promise<ScreenView>;
}

/// A write the Bridge refused or couldn't finish; `code` is a stable
/// machine-readable reason (board_port_closed, write_failed, busy, ...).
export class BridgeError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "BridgeError";
    this.code = code;
  }
}

export type BoardOptions = LineLogOptions & {
  /// Extra literal U-Boot prompt for vendor U-Boots (e.g. "boot>").
  ubootPrompt?: string;
  /// Per-character delay for agent writes to this board, in ms. Unset: the
  /// server's default. Slow consoles drop characters of long lines without it.
  paceMs?: number;
};

export const BOARD_ID_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;

export class Board {
  readonly id: string;
  readonly log: LineLog;
  readonly state: BoardState;
  readonly lease: Lease;
  bridge: BridgeLink | null = null;
  screen: ScreenSource | null = null;
  power: PowerLink | null = null;
  readonly prompt: UbootPrompt;
  readonly paceMs: number | undefined;
  private rxListeners = new Set<(bytes: Uint8Array) => void>();

  constructor(id: string, opts: BoardOptions = {}) {
    this.id = id;
    this.prompt = ubootPrompt(opts.ubootPrompt);
    this.paceMs = opts.paceMs;
    this.log = new LineLog(opts);
    this.state = new BoardState((n) => this.log.mark("boot", n), this.prompt);
    this.lease = new Lease(opts.now);
    this.log.on((e) => this.state.feed(e.line));
  }

  /// Feed bytes received from the board.
  rx(bytes: Uint8Array, t?: number): void {
    this.log.push(bytes, t);
    for (const fn of this.rxListeners) fn(bytes);
  }

  /// Raw received bytes, for consumers that need the unprocessed stream
  /// (a screen emulator).
  onRx(fn: (bytes: Uint8Array) => void): () => void {
    this.rxListeners.add(fn);
    return () => this.rxListeners.delete(fn);
  }

  status(): BridgeStatus {
    return this.bridge?.status() ?? "offline";
  }
}
