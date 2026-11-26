import { test } from "node:test";
import assert from "node:assert/strict";
import { Lease, LeaseError } from "../src/lease.ts";

test("one holder at a time; renew keeps the token; expiry frees it", () => {
  let now = 0;
  const l = new Lease(() => now);
  const a = l.acquire("alice", 10);
  assert.ok("token" in a);
  const denied = l.acquire("bob");
  assert.deepEqual(denied, { heldBy: "alice", leftS: 10 });
  now = 5000;
  const again = l.acquire("alice", 10);
  assert.ok("token" in again && again.token === a.token);
  now = 15_001;
  assert.ok("token" in l.acquire("bob"));
});

test("check: wrong or missing token", () => {
  const l = new Lease();
  assert.throws(() => l.check("x"), (e: LeaseError) => e.code === "lease_required");
  const g = l.acquire("alice");
  assert.ok("token" in g);
  assert.equal(l.check(g.token), "alice");
  assert.throws(() => l.check("x"), (e: LeaseError) => e.code === "lease_held");
});

test("pin outlives the TTL; revoke returns the holder", () => {
  let now = 0;
  const l = new Lease(() => now);
  l.acquire("job", 1);
  l.pin(true);
  now = 60_000;
  assert.equal(l.current()?.holder, "job");
  assert.equal(l.revoke(), "job");
  assert.equal(l.current(), null);
});
