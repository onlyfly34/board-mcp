// Line-addressed console log for one board.
//
// Line numbers start at 0 and are never reused, so an agent can hold on to
// a number ("since": 18244) across calls and across evictions. Each line is
// stamped with the arrival time of its first byte. The unterminated tail is
// exposed as a partial line once the stream has been idle for a moment,
// because prompts (`MT7988> `, `root@OpenWrt:~# `) never end in a newline
// and would otherwise be invisible to wait_for.

import { LineAssembler } from "./terminal.ts";

export type Line = { n: number; t: number; text: string; partial?: true };

/// A line number, a marker name, "boot" (latest boot), "start" or "now".
export type LineRef = number | string;

export type GrepMatch = { n: number; text: string; before?: Line[]; after?: Line[] };
export type GrepResult = { matches: GrepMatch[]; total: number; scanned: [number, number] };

export type WaitResult =
  | { status: "matched"; line: Line; head: number }
  | { status: "failed"; line: Line; head: number }
  | { status: "timeout"; head: number };

export type LogEvent = { kind: "line"; line: Line } | { kind: "partial"; line: Line };

export type LineLogOptions = {
  /// Lines kept in memory; older ones are evicted (numbers stay valid).
  maxLines?: number;
  /// Idle time before the unterminated tail counts as a partial line.
  partialIdleMs?: number;
  now?: () => number;
};

export class UnknownRef extends Error {
  constructor(ref: LineRef) {
    super(`unknown line reference: ${String(ref)}`);
    this.name = "UnknownRef";
  }
}

export class LineLog {
  private lines: Line[] = [];
  private base = 0;
  private markers = new Map<string, number>();
  private listeners = new Set<(e: LogEvent) => void>();
  private asm: LineAssembler;
  private lastRx = 0;
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly maxLines: number;
  private readonly partialIdleMs: number;
  private readonly now: () => number;

  constructor(opts: LineLogOptions = {}) {
    this.maxLines = opts.maxLines ?? 200_000;
    this.partialIdleMs = opts.partialIdleMs ?? 80;
    this.now = opts.now ?? Date.now;
    this.asm = new LineAssembler((text, t) => this.append(text, t));
  }

  /// Next line number to be assigned.
  get head(): number {
    return this.base + this.lines.length;
  }

  /// Oldest line number still in memory.
  get first(): number {
    return this.base;
  }

  push(bytes: Uint8Array, t: number = this.now()): void {
    this.lastRx = t;
    this.asm.push(bytes, t);
    clearTimeout(this.idleTimer);
    if (this.asm.pending() && this.listeners.size) {
      // The timer is cleared by every push, so firing means the stream has
      // been idle long enough. Don't re-check the clock: timer and Date.now()
      // granularity can disagree by a millisecond and drop the event for good.
      this.idleTimer = setTimeout(() => {
        const p = this.asm.pending();
        if (p) this.emit({ kind: "partial", line: { n: this.head, t: p.t, text: p.text, partial: true } });
      }, this.partialIdleMs);
    }
  }

  partial(): Line | null {
    const p = this.asm.pending();
    if (!p || this.now() - this.lastRx < this.partialIdleMs) return null;
    return { n: this.head, t: p.t, text: p.text, partial: true };
  }

  read(start: number, end: number): Line[] {
    const s = Math.max(start, this.base);
    const e = Math.min(end, this.head);
    return s < e ? this.lines.slice(s - this.base, e - this.base) : [];
  }

  /// Last n committed lines at or after `since`, plus the partial tail.
  tail(n: number, since: LineRef = "start"): Line[] {
    const from = Math.max(this.resolve(since), this.head - n);
    const out = this.read(from, this.head);
    const p = this.partial();
    return p ? [...out, p] : out;
  }

  grep(re: RegExp, opts: { since?: LineRef; until?: LineRef; limit?: number; context?: number } = {}): GrepResult {
    const from = Math.max(this.resolve(opts.since ?? "start"), this.base);
    const to = Math.min(this.resolve(opts.until ?? "now"), this.head);
    const limit = opts.limit ?? 50;
    const ctx = opts.context ?? 0;
    const matches: GrepMatch[] = [];
    let total = 0;
    for (let n = from; n < to; n++) {
      const line = this.lines[n - this.base];
      if (!test(re, line.text)) continue;
      total++;
      if (matches.length >= limit) continue;
      const m: GrepMatch = { n, text: line.text };
      if (ctx) {
        m.before = this.read(n - ctx, n);
        m.after = this.read(n + 1, Math.min(n + 1 + ctx, to));
      }
      matches.push(m);
    }
    return { matches, total, scanned: [from, to] };
  }

  /// Resolve when a line (or the idle partial tail) at or after `since`
  /// matches `re`, or `failRe` first, or the timeout passes. Lines already
  /// in the log count, so a caller can wait from an older line number
  /// without racing the board.
  waitFor(
    re: RegExp,
    opts: { since?: LineRef; timeoutMs?: number; failRe?: RegExp; signal?: AbortSignal } = {},
  ): Promise<WaitResult> {
    const since = this.resolve(opts.since ?? "now");
    const check = (line: Line): WaitResult | null => {
      if (opts.failRe && test(opts.failRe, line.text)) return { status: "failed", line, head: this.head };
      if (test(re, line.text)) return { status: "matched", line, head: this.head };
      return null;
    };
    for (const line of this.read(since, this.head)) {
      const r = check(line);
      if (r) return Promise.resolve(r);
    }
    const p = this.partial();
    if (p && p.n >= since) {
      const r = check(p);
      if (r) return Promise.resolve(r);
    }
    return new Promise((resolve, reject) => {
      const done = (r: WaitResult) => { cleanup(); resolve(r); };
      const off = this.on((e) => {
        if (e.line.n < since) return;
        const r = check(e.line);
        if (r) done(r);
      });
      const timer = setTimeout(() => done({ status: "timeout", head: this.head }), opts.timeoutMs ?? 30_000);
      // A tail that is pending but not yet idle gets no further push to
      // trigger the idle check, so schedule one.
      const settle = this.asm.pending()
        ? setTimeout(() => {
            const q = this.partial();
            if (q && q.n >= since) { const r = check(q); if (r) done(r); }
          }, Math.max(0, this.partialIdleMs - (this.now() - this.lastRx)) + 5)
        : undefined;
      const onAbort = () => { cleanup(); reject(opts.signal!.reason); };
      opts.signal?.addEventListener("abort", onAbort, { once: true });
      const cleanup = () => {
        off();
        clearTimeout(timer);
        clearTimeout(settle);
        opts.signal?.removeEventListener("abort", onAbort);
      };
    });
  }

  mark(name: string, n: number = this.head): number {
    this.markers.set(name, n);
    return n;
  }

  markersView(): Record<string, number> {
    return Object.fromEntries(this.markers);
  }

  resolve(ref: LineRef): number {
    if (typeof ref === "number") return ref;
    if (ref === "now") return this.head;
    if (ref === "start") return this.base;
    if (/^\d+$/.test(ref)) return parseInt(ref, 10);
    const m = this.markers.get(ref);
    if (m === undefined) throw new UnknownRef(ref);
    return m;
  }

  on(fn: (e: LogEvent) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private append(text: string, t: number): void {
    const line: Line = { n: this.head, t, text };
    this.lines.push(line);
    if (this.lines.length > this.maxLines) {
      const drop = this.lines.length - this.maxLines;
      this.lines.splice(0, drop);
      this.base += drop;
    }
    this.emit({ kind: "line", line });
  }

  private emit(e: LogEvent): void {
    for (const fn of this.listeners) fn(e);
  }
}

function test(re: RegExp, s: string): boolean {
  re.lastIndex = 0;
  return re.test(s);
}
