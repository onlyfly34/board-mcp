import { test } from "node:test";
import assert from "node:assert/strict";
import { LineLog, UnknownRef } from "../src/linelog.ts";

const enc = (s: string) => new TextEncoder().encode(s);

function clocked() {
  let now = 1000;
  const log = new LineLog({ now: () => now, partialIdleMs: 80 });
  return { log, advance: (ms: number) => (now += ms), push: (s: string) => log.push(enc(s), now) };
}

test("line numbers are absolute and survive eviction", () => {
  const log = new LineLog({ maxLines: 3 });
  log.push(enc("a\nb\nc\nd\ne\n"));
  assert.equal(log.head, 5);
  assert.equal(log.first, 2);
  assert.deepEqual(log.read(0, 10).map((l) => [l.n, l.text]), [[2, "c"], [3, "d"], [4, "e"]]);
});

test("partial tail appears only after the idle threshold", () => {
  const { log, advance, push } = clocked();
  push("ok\nMT7988> ");
  assert.equal(log.partial(), null);
  advance(80);
  assert.deepEqual(log.partial(), { n: 1, t: 1000, text: "MT7988>", partial: true });
  assert.deepEqual(log.tail(5).map((l) => l.text), ["ok", "MT7988>"]);
});

test("grep: since/until, limit keeps counting, context", () => {
  const log = new LineLog();
  log.push(enc("x1\nerr a\nx2\nerr b\nx3\nerr c\n"));
  const r = log.grep(/^err/, { limit: 2, context: 1 });
  assert.equal(r.total, 3);
  assert.deepEqual(r.matches.map((m) => m.n), [1, 3]);
  assert.deepEqual(r.matches[0].before!.map((l) => l.text), ["x1"]);
  assert.deepEqual(r.matches[0].after!.map((l) => l.text), ["x2"]);
  assert.deepEqual(log.grep(/^err/, { since: 2, until: 5 }).matches.map((m) => m.n), [3]);
});

test("markers and refs", () => {
  const log = new LineLog();
  log.push(enc("a\nb\n"));
  log.mark("before");
  log.push(enc("c\n"));
  assert.equal(log.resolve("before"), 2);
  assert.equal(log.resolve("now"), 3);
  assert.equal(log.resolve("start"), 0);
  assert.equal(log.resolve("1"), 1);
  assert.throws(() => log.resolve("nope"), UnknownRef);
});

test("waitFor matches a line already in the log at or after since", async () => {
  const log = new LineLog();
  log.push(enc("Starting kernel ...\nfoo\n"));
  const r = await log.waitFor(/Starting kernel/, { since: 0, timeoutMs: 50 });
  assert.equal(r.status, "matched");
  assert.equal(r.status === "matched" && r.line.n, 0);
  assert.equal((await log.waitFor(/Starting kernel/, { since: 1, timeoutMs: 20 })).status, "timeout");
});

test("waitFor sees a future line", async () => {
  const log = new LineLog();
  const p = log.waitFor(/login:/, { timeoutMs: 1000 });
  log.push(enc("booting\nOpenWrt login: \n"));
  const r = await p;
  assert.equal(r.status === "matched" && r.line.text, "OpenWrt login:");
});

test("waitFor matches an unterminated prompt once the stream goes idle", async () => {
  const log = new LineLog({ partialIdleMs: 20 });
  const p = log.waitFor(/MT7988>\s*$/, { timeoutMs: 1000 });
  log.push(enc("Hit any key\r\nMT7988> "));
  const r = await p;
  assert.equal(r.status, "matched");
  assert.equal(r.status === "matched" && r.line.partial, true);
});

test("waitFor catches a prompt that arrived just before the call", async () => {
  const log = new LineLog({ partialIdleMs: 20 });
  log.push(enc("MT7988> "));
  const r = await log.waitFor(/MT7988>/, { since: 0, timeoutMs: 1000 });
  assert.equal(r.status, "matched");
});

test("waitFor failRe wins when it comes first", async () => {
  const log = new LineLog();
  const p = log.waitFor(/login:/, { failRe: /Kernel panic/, timeoutMs: 1000 });
  log.push(enc("Kernel panic - not syncing\nlogin:\n"));
  assert.equal((await p).status, "failed");
});

test("waitFor rejects on abort and stops listening", async () => {
  const log = new LineLog();
  const ac = new AbortController();
  const p = log.waitFor(/never/, { signal: ac.signal, timeoutMs: 5000 });
  ac.abort(new Error("cancelled"));
  await assert.rejects(p, /cancelled/);
});
