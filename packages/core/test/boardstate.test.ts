import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Board } from "../src/board.ts";

const fixture = (name: string) => readFileSync(new URL(`../../../fixtures/${name}.log`, import.meta.url));

// Odd chunk size so escape sequences and UTF-8 straddle chunk boundaries,
// like real Web Serial reads.
function replay(name: string): { board: Board; phases: string[] } {
  const board = new Board("t", { partialIdleMs: 0 });
  const phases: string[] = [];
  board.log.on(() => {
    const p = board.state.snapshot().phase;
    if (phases.at(-1) !== p) phases.push(p);
  });
  const buf = fixture(name);
  for (let i = 0; i < buf.length; i += 61) board.rx(buf.subarray(i, i + 61), i);
  return { board, phases };
}

test("MT7988 RFB eMMC log: boots, versions, fingerprint, boot marker", () => {
  const { board, phases } = replay("mt7988-rfb-emmc");
  const s = board.state.snapshot();
  assert.equal(s.bootCount, 4);
  assert.equal(s.versions.bl2, "v2.15.0(release):3f2a91c07");
  assert.match(s.versions.uboot!, /^2026\.07-g5d1e8a04b2c6/);
  assert.equal(s.versions.kernel, "6.12.94");
  assert.deepEqual(s.fingerprint, { cpu: "MediaTek MT7988", model: "mt7988-rfb", dram: "8 GiB" });
  assert.equal(s.fingerprintChanged, false);
  assert.equal(board.log.resolve("boot"), s.bootLine);
  // The boot starts at the BootROM line, before BL2 prints.
  assert.match(board.log.read(s.bootLine!, s.bootLine! + 1)[0].text, /^F0: [0-9A-F]{4} [0-9A-F]{4}|NOTICE:\s+BL2: v/);
  assert.equal(s.phase, "shell");
  assert.deepEqual(s.totals, {});
  // Every boot passes bootloader > uboot > kernel in order.
  const seq = phases.join(">");
  assert.equal(seq.match(/bootloader>uboot>kernel/g)!.length, 4);
});

test("MT7988 log: the U-Boot prompt is seen as a line with a command", () => {
  const { board } = replay("mt7988-rfb-emmc");
  const g = board.log.grep(/^MT7988> /);
  assert.ok(g.total >= 5);
  assert.equal(g.matches[0].text, "MT7988> mmc info");
});

test("arm64 Oops log: call traces counted with the first line number", () => {
  const { board } = replay("arm64-oops");
  const s = board.state.snapshot();
  assert.equal(s.bootCount, 2);
  assert.equal(s.totals.call_trace, 3);
  assert.equal(s.lastFailure!.kind, "call_trace");
  assert.match(board.log.read(s.lastFailure!.n, s.lastFailure!.n + 1)[0].text, /Call trace:/);
  assert.equal(s.fingerprint.cpu, "Example ARM64 SoC");
});

test("partial prompt marks the board as waiting at a prompt", async () => {
  const board = new Board("t", { partialIdleMs: 10 });
  board.rx(new TextEncoder().encode("U-Boot 2026.07 (x)\r\nMT7988> "));
  // Generous margin over the 10 ms idle: test files run in parallel.
  await new Promise((r) => setTimeout(r, 200));
  const s = board.state.snapshot();
  assert.equal(s.phase, "uboot");
  assert.equal(s.atPrompt, true);
});

test("a model change between boots is flagged", () => {
  const board = new Board("t");
  const boot = (model: string) =>
    board.rx(new TextEncoder().encode(`NOTICE:  BL2: v2.15.0\nU-Boot 2026.07 (x)\nModel: ${model}\nStarting kernel ...\n`));
  boot("mt7988-rfb");
  boot("mt7988-rfb");
  assert.equal(board.state.snapshot().fingerprintChanged, false);
  boot("mt7987-rfb");
  assert.equal(board.state.snapshot().fingerprintChanged, true);
});

test("kernel lines containing init: do not count as userspace", () => {
  const board = new Board("t");
  board.rx(new TextEncoder().encode(
    "Starting kernel ...\n[    0.000000] Linux version 6.12.87 (x)\n" +
    "[    0.000000] mem auto-init: stack:off, heap alloc:off\n" +
    "[    0.000000] rcu: srcu_init: Setting srcu_struct sizes\n"));
  assert.equal(board.state.snapshot().phase, "kernel");
  board.rx(new TextEncoder().encode("[    5.201813] init: Console is alive\n"));
  assert.equal(board.state.snapshot().phase, "userspace");
});

test("a board-specific U-Boot prompt (NUC970 \"boot>\") is a prompt only on that board", async () => {
  const nuc = new Board("nuc", { partialIdleMs: 0, ubootPrompt: "boot>" });
  const generic = new Board("generic", { partialIdleMs: 0 });
  for (const b of [nuc, generic]) b.rx(new TextEncoder().encode("U-Boot 2016.11 (Nov 01 2026)\r\nHit any key to stop autoboot:  0 \r\nboot> "), 0);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(nuc.state.snapshot().phase, "uboot");
  assert.equal(nuc.state.snapshot().atPrompt, true);
  assert.equal(generic.state.snapshot().atPrompt, false);
  assert.ok(nuc.prompt.line.test("boot> <INTERRUPT>"));
  assert.ok(nuc.prompt.tail.test("MT7988> "), "the generic prompts still count");
});
