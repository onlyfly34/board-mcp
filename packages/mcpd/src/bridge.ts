// Owns one serial port: feeds received bytes to the Board, writes agent and
// human input, and reopens the port after it disappears (USB unplug, board
// power-cycle on some adapters).

import { BridgeError, type Board, type BridgeLink } from "@board-mcp/core";

export interface PortLike {
  readonly isOpen: boolean;
  open(cb: (err: Error | null) => void): void;
  write(data: Buffer, cb: (err: Error | null | undefined) => void): boolean;
  drain(cb: (err: Error | null) => void): void;
  /// Line signals; brk holds TX in the break condition (serialport's port.set).
  set?(opts: { brk?: boolean }, cb: (err: Error | null) => void): void;
  /// Change the baud rate of the open port (serialport's port.update).
  update?(opts: { baudRate: number }, cb: (err: Error | null) => void): void;
  close(cb?: (err: Error | null) => void): void;
  on(event: "data", fn: (d: Buffer) => void): this;
  on(event: "close" | "error", fn: (e?: Error) => void): this;
  removeAllListeners(): this;
}

export type PortOpts = { openBaud?: number; log?: (msg: string) => void };
export type PortFactory = (path: string, baud: number, opts?: PortOpts) => PortLike;

const HUMAN_IDLE_MS = 1500;
const BREAK_MS_DEFAULT = 250;
/// Simulated break: one NUL at this rate holds the line low for 9 bit times
/// (30 ms), far longer than a character at any console baud rate.
const SIM_BREAK_BAUD = 300;
const SIM_BREAK_MS = Math.ceil((11 * 1000) / SIM_BREAK_BAUD) + 20;
const HUMAN_WAIT_MAX_MS = 20_000;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export class SerialBridge implements BridgeLink {
  private port: PortLike | null = null;
  private open = false;
  private stopped = false;
  private retry: ReturnType<typeof setTimeout> | undefined;
  private queue: Promise<void> = Promise.resolve();
  private lastHumanKey = 0;
  private humanMidLine = false;
  private rxListeners = new Set<(d: Buffer) => void>();
  lastError = "";

  private readonly board: Board;
  private readonly path: string;
  private readonly baud: number;
  private readonly factory: PortFactory;
  private readonly log: (msg: string) => void;
  private readonly retryMs: number;

  private readonly openBaud: number | undefined;

  private readonly breakMode: "native" | "simulate";

  constructor(board: Board, path: string, baud: number, factory: PortFactory, log: (msg: string) => void = () => {}, retryMs = 2000, openBaud?: number, breakMode: "native" | "simulate" = "native") {
    this.breakMode = breakMode;
    this.board = board;
    this.path = path;
    this.baud = baud;
    this.factory = factory;
    this.log = log;
    this.retryMs = retryMs;
    this.openBaud = openBaud;
  }

  start(): void {
    this.stopped = false;
    this.connect();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.retry);
    const p = this.port;
    this.port = null;
    this.open = false;
    if (p?.isOpen) await new Promise<void>((r) => p.close(() => r()));
  }

  status() {
    return this.open ? "online" as const : "port_closed" as const;
  }

  onRx(fn: (d: Buffer) => void): () => void {
    this.rxListeners.add(fn);
    return () => this.rxListeners.delete(fn);
  }

  /// A person typing (mirror port). Never needs the lease; agents yield to it.
  async human(data: Buffer): Promise<void> {
    if (!this.open || !this.port) return;
    this.lastHumanKey = Date.now();
    this.humanMidLine = !/[\r\n]$/.test(data.toString("latin1"));
    await this.raw(data);
  }

  /// A person sent break (telnet IAC BRK on the mirror port). Not queued
  /// behind agent writes, like other human input.
  async humanBreak(ms?: number): Promise<void> {
    if (!this.open || !this.port) return;
    this.lastHumanKey = Date.now();
    await this.brk(ms);
  }

  /// Serial break, queued after earlier agent writes. Linux reads break then
  /// a key within 5 s as a magic SysRq.
  sendBreak(ms?: number): Promise<void> {
    const run = async () => {
      if (!this.open || !this.port) throw new BridgeError("board_port_closed", `${this.path} is not open${this.lastError ? ` (${this.lastError})` : ""}`);
      await this.brk(ms);
    };
    const p = this.queue.then(run, run);
    this.queue = p.catch(() => {});
    return p;
  }

  private async brk(ms = BREAK_MS_DEFAULT): Promise<void> {
    const port = this.port!;
    if (this.breakMode === "simulate") return this.simulateBreak(port);
    if (!port.set) throw new BridgeError("no_break", `${this.path}: this port cannot send break`);
    const set = (brk: boolean) => new Promise<void>((resolve, reject) =>
      port.set!({ brk }, (err) => (err ? reject(new BridgeError("write_failed", `break: ${err.message}`)) : resolve())));
    await set(true);
    try { await sleep(Math.max(10, Math.min(ms, 2000))); }
    finally { await set(false); }
  }

  /// For adapters whose break control is accepted but does nothing (a subset
  /// of CH340s; Linux's ch341 driver simulates break the same way): lower the
  /// baud rate, send a NUL, restore the rate. The length is fixed, and board
  /// output during it is received as garbage.
  private async simulateBreak(port: PortLike): Promise<void> {
    if (!port.update) throw new BridgeError("no_break", `${this.path}: this port cannot change its baud rate`);
    const update = (baudRate: number) => new Promise<Error | null>((r) => port.update!({ baudRate }, (e) => r(e)));
    const down = await update(SIM_BREAK_BAUD);
    if (down) throw new BridgeError("write_failed", `break: switching to ${SIM_BREAK_BAUD} baud: ${down.message}`);
    try {
      await this.raw(Buffer.from([0]));
      await sleep(SIM_BREAK_MS);
    } finally {
      // Some drivers report an error for a rate they did apply (see
      // open_baud), so a failed restore gets one more try and is logged.
      const up = (await update(this.baud)) && (await update(this.baud));
      if (up) this.log(`break: restoring ${this.baud} baud reported "${up.message}" (continuing)`);
    }
  }

  write(bytes: Uint8Array, opts: { paceMs?: number } = {}): Promise<void> {
    const run = async () => {
      const t0 = Date.now();
      while (this.humanMidLine && Date.now() - this.lastHumanKey < HUMAN_IDLE_MS && Date.now() - t0 < HUMAN_WAIT_MAX_MS) await sleep(100);
      if (!this.open || !this.port) throw new BridgeError("board_port_closed", `${this.path} is not open${this.lastError ? ` (${this.lastError})` : ""}`);
      const buf = Buffer.from(bytes);
      const pace = Math.max(0, Math.min(opts.paceMs ?? 0, 100));
      if (!pace || buf.length === 1) return this.raw(buf);
      for (let i = 0; i < buf.length; i++) {
        await this.raw(buf.subarray(i, i + 1));
        if (i < buf.length - 1) await sleep(pace);
      }
    };
    const p = this.queue.then(run, run);
    this.queue = p.catch(() => {});
    return p;
  }

  private raw(data: Buffer): Promise<void> {
    const port = this.port!;
    return new Promise((resolve, reject) => {
      port.write(data, (err) => {
        if (err) return reject(new BridgeError("write_failed", err.message));
        port.drain((e) => (e ? reject(new BridgeError("write_failed", e.message)) : resolve()));
      });
    });
  }

  private connect(): void {
    if (this.stopped) return;
    let port: PortLike;
    try {
      port = this.openBaud === undefined ? this.factory(this.path, this.baud) : this.factory(this.path, this.baud, { openBaud: this.openBaud, log: this.log });
    } catch (e) {
      return this.scheduleRetry((e as Error).message);
    }
    this.port = port;
    port.on("data", (d: Buffer) => {
      this.board.rx(new Uint8Array(d.buffer, d.byteOffset, d.byteLength));
      for (const fn of this.rxListeners) fn(d);
    });
    port.on("close", () => {
      if (this.port !== port) return;
      this.open = false;
      this.log(`${this.path} closed`);
      this.scheduleRetry("port closed");
    });
    port.on("error", (e) => { this.lastError = e?.message ?? "error"; });
    port.open((err) => {
      if (this.port !== port) return;
      if (err) return this.scheduleRetry(err.message);
      this.open = true;
      this.lastError = "";
      this.log(`${this.path} open at ${this.baud} baud`);
    });
  }

  private scheduleRetry(reason: string): void {
    if (this.stopped) return;
    if (reason !== this.lastError) this.log(`${this.path}: ${reason}; retrying every ${this.retryMs / 1000}s`);
    this.lastError = reason;
    this.open = false;
    try { this.port?.removeAllListeners(); } catch {}
    this.port = null;
    clearTimeout(this.retry);
    this.retry = setTimeout(() => this.connect(), this.retryMs);
    (this.retry as { unref?: () => void }).unref?.();
  }
}
