// Write permission for agents on one board. Humans never need it.
// The holder is derived from the caller's credential by the server, never
// self-reported, so one agent can't write under another's lease.

export type LeaseGrant = { token: string; holder: string; expiresAt: number };
export type LeaseDenied = { heldBy: string; leftS: number };

export class LeaseError extends Error {
  readonly code: "lease_required" | "lease_held";
  constructor(code: "lease_required" | "lease_held", message: string) {
    super(message);
    this.name = "LeaseError";
    this.code = code;
  }
}

export class Lease {
  private cur: LeaseGrant | null = null;
  private pinned = false;
  private readonly now: () => number;
  private listeners = new Set<(holder: string | null) => void>();
  private expiry: ReturnType<typeof setTimeout> | undefined;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  /// Fires with the new holder (or null) on acquire, release, revoke and
  /// expiry, so a Hub can show the human who holds the console.
  onChange(fn: (holder: string | null) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private set(next: LeaseGrant | null): void {
    const before = this.cur?.holder ?? null;
    this.cur = next;
    clearTimeout(this.expiry);
    if (next && !this.pinned) {
      this.expiry = setTimeout(() => this.current(), Math.max(0, next.expiresAt - this.now()) + 1);
      (this.expiry as { unref?: () => void }).unref?.();
    }
    const after = next?.holder ?? null;
    if (before !== after) for (const fn of this.listeners) fn(after);
  }

  acquire(holder: string, ttlS = 900): LeaseGrant | LeaseDenied {
    const c = this.current();
    if (c && c.holder !== holder) return { heldBy: c.holder, leftS: Math.ceil((c.expiresAt - this.now()) / 1000) };
    // Re-acquiring by the same holder renews and keeps the token.
    this.set({ token: c?.token ?? crypto.randomUUID(), holder, expiresAt: this.now() + ttlS * 1000 });
    return this.cur!;
  }

  release(token: string): void {
    if (this.cur?.token === token) { this.pinned = false; this.set(null); }
  }

  /// The human took the console back.
  revoke(): string | null {
    const holder = this.current()?.holder ?? null;
    this.pinned = false;
    this.set(null);
    return holder;
  }

  /// Returns the holder if `token` is the live lease, else throws.
  check(token: string | undefined): string {
    const c = this.current();
    if (!c) throw new LeaseError("lease_required", "acquire_console first");
    if (c.token !== token) throw new LeaseError("lease_held", `console is held by ${c.holder}`);
    return c.holder;
  }

  /// A running job keeps its lease past the TTL until unpinned.
  pin(on: boolean): void {
    this.pinned = on;
    if (this.cur) this.set(this.cur);
  }

  current(): LeaseGrant | null {
    if (this.cur && !this.pinned && this.cur.expiresAt <= this.now()) this.set(null);
    return this.cur;
  }
}
