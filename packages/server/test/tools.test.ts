import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Board, BridgeError } from "@board-mcp/core";
import { handleMcpRequest, HeadlessScreen, type BoardEntry } from "../src/index.ts";

const enc = (s: string) => new TextEncoder().encode(s);
const rfb = new Board("rfb", { partialIdleMs: 20 });
const other = new Board("other");
rfb.bridge = { status: () => "online", write: async () => {} };
rfb.rx(readFileSync(new URL("../../../fixtures/mt7988-rfb-emmc.log", import.meta.url)));
// A second board stopped at the first bootmenu of the capture's second boot.
const menu = new Board("menu");
menu.screen = new HeadlessScreen(menu, { cols: 80, rows: 24 });
{
  const all = readFileSync(new URL("../../../fixtures/mt7988-rfb-emmc.log", import.meta.url), "latin1");
  const start = all.indexOf("F0: ", all.indexOf("reboot: Restarting system"));
  const end = all.indexOf("Hit any key to stop autoboot", start) + 40;
  menu.rx(Buffer.from(all.slice(start, end), "latin1"));
}
const entries: BoardEntry[] = [
  { id: "alice/rfb", owner: "alice", name: "rfb", label: "MT7988 RFB", board: rfb },
  { id: "alice/menu", owner: "alice", name: "menu", board: menu },
  { id: "bob/other", owner: "bob", name: "other", board: other },
];
const dir = { list: (p: string) => entries.filter((e) => e.owner === p) };

let srv: http.Server;
let base: string;
before(async () => {
  srv = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined;
    const pinned = req.url?.startsWith("/mcp/b/") ? decodeURIComponent(req.url.slice(7)) : undefined;
    const scopes = String(req.headers["x-scopes"] ?? "read").split(",");
    await handleMcpRequest(req, res, body, { dir, principal: "alice", pinned, scopes, info: { version: "test", mode: "web-hub" } });
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
});
after(() => srv.close());

async function call(path: string, name: string, args: Record<string, unknown> = {}) {
  const client = new Client({ name: "t", version: "0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(base + path)));
  try {
    const r = await client.callTool({ name, arguments: args });
    return { text: (r.content as { text: string }[])[0].text, isError: !!r.isError };
  } finally {
    await client.close();
  }
}

test("tools are listed with read-only hints", async () => {
  const client = new Client({ name: "t", version: "0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(base + "/mcp")));
  const { tools } = await client.listTools();
  await client.close();
  assert.deepEqual(tools.map((t) => t.name).sort(),
    ["board_state", "grep", "list_boards", "mark", "read", "screen", "server_info", "tail", "wait_for"]);
  assert.equal(tools.find((t) => t.name === "tail")!.annotations!.readOnlyHint, true);
});

test("list_boards shows only the caller's boards", async () => {
  const boards = JSON.parse((await call("/mcp", "list_boards")).text);
  assert.deepEqual(boards.map((b: { board_id: string }) => b.board_id).slice(0, 2), ["alice/rfb", "alice/menu"]);
  assert.equal(boards[0].status, "online");
  assert.equal(boards[0].phase, "shell");
});

test("board_id is required when several boards are visible; pinned endpoint needs none", async () => {
  assert.equal(JSON.parse((await call("/mcp", "board_state")).text).error, "board_id_required");
  const s = JSON.parse((await call("/mcp/b/alice/rfb", "board_state")).text);
  assert.equal(s.versions.kernel, "6.12.94");
  assert.equal(s.bootCount, 4);
  assert.equal(typeof s.markers.boot, "number");
});

test("someone else's board is unknown, by full or short name", async () => {
  for (const id of ["bob/other", "other"]) {
    const r = await call("/mcp", "tail", { board_id: id });
    assert.equal(r.isError, true);
    assert.equal(JSON.parse(r.text).error, "unknown_board");
  }
});

test("pinned endpoint hides every other board", async () => {
  const r = await call("/mcp/b/alice/nope", "list_boards");
  assert.deepEqual(JSON.parse(r.text), []);
});

test("grep returns numbered hits and the total", async () => {
  const r = await call("/mcp/b/alice/rfb", "grep", { pattern: "^MT7988> ", limit: 2 });
  assert.match(r.text, /^board alice\/rfb · \d+ matches in lines 0-\d+ · showing first 2/);
  assert.match(r.text, /\n145\| MT7988> mmc info/);
});

test("bad regex is a structured error", async () => {
  const r = await call("/mcp/b/alice/rfb", "grep", { pattern: "(" });
  assert.equal(JSON.parse(r.text).error, "bad_pattern");
});

test("read caps at 80 lines and supports the boot marker", async () => {
  const r = await call("/mcp/b/alice/rfb", "read", { start: 0, end: 500 });
  assert.equal(r.text.split("\n").length, 81);
  const b = await call("/mcp/b/alice/rfb", "read", { start: "boot", end: "boot" });
  assert.match(b.text, /no lines/);
});

test("tail with timestamps and partial prompt", async () => {
  rfb.rx(enc("\r\nMT7988> "));
  await new Promise((r) => setTimeout(r, 30));
  const r = await call("/mcp/b/alice/rfb", "tail", { n: 3, timestamps: "delta" });
  assert.match(r.text.split("\n").at(-1)!, /^\d+~ Δ[\d.]+s MT7988>$/);
});

test("wait_for sees a line that arrives during the call", async () => {
  const p = call("/mcp/b/alice/rfb", "wait_for", { pattern: "Starting kernel", timeout_s: 5 });
  setTimeout(() => rfb.rx(enc("Starting kernel ...\r\n")), 100);
  const r = await p;
  assert.match(r.text, /matched at line \d+/);
  assert.match(r.text, /Starting kernel/);
});

test("wait_for stops on a kernel panic by default, and times out", async () => {
  const p = call("/mcp/b/alice/rfb", "wait_for", { pattern: "login:", timeout_s: 5 });
  setTimeout(() => rfb.rx(enc("Kernel panic - not syncing: VFS\r\n")), 100);
  assert.match((await p).text, /failed at line/);
  const t = JSON.parse((await call("/mcp/b/alice/rfb", "wait_for", { pattern: "never-appears", timeout_s: 0.2 })).text);
  assert.equal(t.status, "timeout");
});

test("mark: name the current line, reject reserved names", async () => {
  const m = JSON.parse((await call("/mcp/b/alice/rfb", "mark", { name: "before-flash" })).text);
  assert.equal(m.line, rfb.log.head);
  assert.equal(JSON.parse((await call("/mcp/b/alice/rfb", "mark", { name: "boot" })).text).error, "bad_marker");
  assert.equal(rfb.log.resolve("before-flash"), m.line);
});

test("screen shows the bootmenu with its selected entry in reverse video", async () => {
  const r = await call("/mcp", "screen", { board_id: "menu" });
  assert.match(r.text, /screen 80x24/);
  assert.match(r.text, /\*\*\* U-Boot Boot Menu \*\*\*/);
  assert.match(r.text, /reverse video:\n  row \d+ col \d+-\d+: "1\. Startup system \(Default\)"/);
  assert.match(r.text, /Hit any key to stop autoboot/);
});

test("screen without a replica is a structured error", async () => {
  assert.equal(JSON.parse((await call("/mcp/b/alice/rfb", "screen")).text).error, "screen_unavailable");
});

// ---- write tools ----
// A board whose Bridge echoes writes like a U-Boot console: the typed line
// comes back, then output, then the prompt again.
const wb = new Board("wb", { partialIdleMs: 20 });
const typed: string[] = [];
wb.bridge = {
  status: () => "online",
  write: async (bytes) => {
    const s = new TextDecoder().decode(bytes);
    typed.push(s);
    const reply = s === "\x03" ? "\r\nMT7987> "
      : s === "version\r" ? "version\r\nU-Boot 2026.10\r\nMT7987> "
      : s === "badcmd\r" ? "badcmd\r\nUnknown command 'badcmd' - try 'help'\r\nMT7987> "
      : s.startsWith("uname -r; echo") ? `${s.slice(0, -1)}\r\n6.12.87\r\n__BMCP_${/__BMCP_(\w+)_/.exec(s)![1]}_0__\r\nroot@OpenWrt:~# `
      // busybox wraps a long echoed line at the terminal width
      : s.startsWith("cat /etc/openwrt_release; echo") ? `root@OpenWrt:~# ${s.slice(0, 40)}\r\n${s.slice(40, -1)}\r\nDISTRIB_ID='OpenWrt'\r\n__BMCP_${/__BMCP_(\w+)_/.exec(s)![1]}_0__\r\nroot@OpenWrt:~# `
      : "";
    setTimeout(() => wb.rx(new TextEncoder().encode(reply)), 5);
  },
};
wb.rx(new TextEncoder().encode("Hit any key to stop autoboot: 3 "));
entries.push({ id: "alice/wb", owner: "alice", name: "wb", board: wb });

async function wcall(name: string, args: Record<string, unknown>, scopes = ["read", "write"]) {
  const client = new Client({ name: "w", version: "0" });
  const tr = new StreamableHTTPClientTransport(new URL(base + "/mcp/b/alice/wb"), { requestInit: { headers: { "x-scopes": scopes.join(",") } } });
  await client.connect(tr);
  try {
    const r = await client.callTool({ name, arguments: args });
    return { text: (r.content as { text: string }[])[0].text, isError: !!r.isError };
  } finally { await client.close(); }
}

test("write tools exist only with the write scope", async () => {
  const listed = async (scopes: string) => {
    const client = new Client({ name: "w", version: "0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(base + "/mcp"), { requestInit: { headers: { "x-scopes": scopes } } }));
    const { tools } = await client.listTools();
    await client.close();
    return tools.map((t) => t.name);
  };
  assert.ok(!(await listed("read")).includes("send"));
  assert.ok((await listed("read,write")).includes("catch_uboot"));
});

test("writing needs the lease; catch_uboot, uboot and errors", async () => {
  assert.equal(JSON.parse((await wcall("send", { token: "x", text: "help" })).text).error, "lease_required");
  const lease = JSON.parse((await wcall("acquire_console", {})).text);
  assert.equal(lease.holder, "alice");
  const c = await wcall("catch_uboot", { token: lease.token, timeout_s: 5 });
  assert.match(c.text, /at U-Boot prompt after/);
  const v = await wcall("uboot", { token: lease.token, command: "version" });
  assert.match(v.text, /prompt back · error false/);
  assert.match(v.text, /U-Boot 2026\.10/);
  const bad = await wcall("uboot", { token: lease.token, command: "badcmd" });
  assert.match(bad.text, /error true/);
  assert.equal(JSON.parse((await wcall("run", { token: lease.token, command: "uname -r" })).text).error, "wrong_stage");
  await wcall("release_console", { token: lease.token });
  assert.equal(wb.lease.current(), null);
});

test("run returns exit code and output without the echo", async () => {
  wb.rx(new TextEncoder().encode("\r\nroot@OpenWrt:~# "));
  await new Promise((r) => setTimeout(r, 40));
  const lease = JSON.parse((await wcall("acquire_console", {})).text);
  const r = await wcall("run", { token: lease.token, command: "uname -r" });
  assert.match(r.text, /exit 0/);
  assert.match(r.text, /6\.12\.87/);
  assert.doesNotMatch(r.text, /__BMCP_/);
  const w = await wcall("run", { token: lease.token, command: "cat /etc/openwrt_release" });
  assert.match(w.text, /exit 0/);
  assert.match(w.text, /DISTRIB_ID='OpenWrt'/);
  assert.doesNotMatch(w.text, /\$\?__|echo/);
  await wcall("release_console", { token: lease.token });
});

test("lease held by another agent is refused", async () => {
  wb.lease.acquire("bob", 60);
  const r = JSON.parse((await wcall("acquire_console", {})).text);
  assert.equal(r.error, "lease_held");
  wb.lease.revoke();
});

test("catch_uboot holds its keys until U-Boot's countdown appears", async () => {
  const cb = new Board("cb", { partialIdleMs: 20 });
  const sent: number[] = [];
  cb.bridge = {
    status: () => "online",
    write: async (bytes) => {
      sent.push(Date.now());
      if (bytes[0] === 3) setTimeout(() => cb.rx(new TextEncoder().encode("\r\nMT7987> ")), 5);
    },
  };
  entries.push({ id: "alice/cb", owner: "alice", name: "cb", board: cb });
  const lease = cb.lease.acquire("alice", 60);
  assert.ok("token" in lease);
  const client = new Client({ name: "w", version: "0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(base + "/mcp/b/alice/cb"), { requestInit: { headers: { "x-scopes": "read,write" } } }));
  const p = client.callTool({ name: "catch_uboot", arguments: { token: lease.token, timeout_s: 10 } });
  // Boot output for 600 ms with no countdown: no key may be sent yet.
  for (const line of ["NOTICE:  BL2: v2.15.0\r\n", "NOTICE:  BL31: v2.15.0\r\n", "U-Boot 2027.01-rc1\r\n", "DRAM:  1 GiB\r\n"]) {
    cb.rx(new TextEncoder().encode(line));
    await new Promise((r) => setTimeout(r, 150));
  }
  assert.equal(sent.length, 0);
  const armedAt = Date.now();
  cb.rx(new TextEncoder().encode("Hit any key to stop autoboot: 3 "));
  const r = await p;
  await client.close();
  assert.match((r.content as { text: string }[])[0].text, /at U-Boot prompt/);
  assert.ok(sent.length >= 1 && sent.length <= 3, `sent ${sent.length}`);
  assert.ok(sent[0] >= armedAt);
});

test("power tool: scope, lease, cycle marks power-on, bridge errors pass through", async () => {
  const pb = new Board("pb", { partialIdleMs: 20 });
  const calls: string[] = [];
  let state: "on" | "off" = "on";
  pb.bridge = { status: () => "online", write: async () => {} };
  pb.power = {
    status: async () => ({ outlet: "outlet1", state }),
    set: async (op, opts) => {
      calls.push(`${op}:${opts?.offMs}`);
      if (op === "off") state = "off";
      else { state = "on"; setTimeout(() => pb.rx(new TextEncoder().encode("F0: 102B 0000\r\n")), 5); }
      return { outlet: "outlet1", state };
    },
  };
  entries.push({ id: "alice/pb", owner: "alice", name: "pb", board: pb });
  const listed = async (scopes: string) => {
    const client = new Client({ name: "w", version: "0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(base + "/mcp/b/alice/pb"), { requestInit: { headers: { "x-scopes": scopes } } }));
    const { tools } = await client.listTools();
    await client.close();
    return tools.map((t) => t.name);
  };
  const powerOnly = await listed("read,power");
  assert.ok(powerOnly.includes("power") && powerOnly.includes("acquire_console") && !powerOnly.includes("send"));
  assert.ok(!(await listed("read,write")).includes("power"));
  const pcall = async (name: string, args: Record<string, unknown>) => {
    const client = new Client({ name: "w", version: "0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(base + "/mcp/b/alice/pb"), { requestInit: { headers: { "x-scopes": "read,power" } } }));
    try { return (await client.callTool({ name, arguments: args })).content as { text: string }[]; } finally { await client.close(); }
  };
  assert.equal(JSON.parse((await pcall("power", { op: "status" }))[0].text).state, "on");
  assert.equal(JSON.parse((await pcall("power", { op: "off" }))[0].text).error, "lease_required");
  const lease = JSON.parse((await pcall("acquire_console", {}))[0].text);
  const cyc = JSON.parse((await pcall("power", { op: "cycle", token: lease.token, off_s: 2 }))[0].text);
  assert.equal(cyc.state, "on");
  assert.equal(cyc.marker, "power-on");
  assert.deepEqual(calls, ["cycle:2000"]);
  await new Promise((r) => setTimeout(r, 30));
  assert.match(pb.log.read(pb.log.resolve("power-on"), pb.log.head)[0].text, /^F0:/);
  pb.power.set = async () => { throw new BridgeError("power_unreachable", "PDU did not answer"); };
  assert.equal(JSON.parse((await pcall("power", { op: "on", token: lease.token }))[0].text).error, "power_unreachable");
});

test("per-board prompt, pace and line ending; single keys keep their case", async () => {
  const nb = new Board("nb", { partialIdleMs: 20, ubootPrompt: "boot>", paceMs: 7 });
  const writes: { s: string; pace?: number }[] = [];
  nb.bridge = {
    status: () => "online",
    write: async (bytes, opts) => {
      const s = new TextDecoder().decode(bytes);
      writes.push({ s, pace: opts?.paceMs });
      const reply = s === "\x03" ? "\r\nboot> " : s === "version\r" ? "version\r\nU-Boot 2016.11\r\nboot> " : "";
      if (reply) setTimeout(() => nb.rx(new TextEncoder().encode(reply)), 5);
    },
  };
  nb.rx(new TextEncoder().encode("U-Boot 2016.11\r\nHit any key to stop autoboot:  1 "));
  entries.push({ id: "alice/nb", owner: "alice", name: "nb", board: nb });
  const lease = nb.lease.acquire("alice", 60);
  assert.ok("token" in lease);
  const client = new Client({ name: "w", version: "0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(base + "/mcp/b/alice/nb"), { requestInit: { headers: { "x-scopes": "read,write" } } }));
  const tool = async (name: string, args: Record<string, unknown>) =>
    (((await client.callTool({ name, arguments: { token: lease.token, ...args } })).content) as { text: string }[])[0].text;
  try {
    assert.match(await tool("catch_uboot", { timeout_s: 5 }), /at U-Boot prompt/);
    assert.match(await tool("uboot", { command: "version" }), /prompt back · error false/);
    assert.ok(writes.every((w) => w.pace === 7), "the board's own pace is used");
    await tool("send", { text: "a", newline: "lf", timeout_s: 0 });
    await tool("send", { text: "b", newline: false, timeout_s: 0 });
    await tool("send", { text: "c", newline: "crlf", timeout_s: 0 });
    await tool("send_key", { key: "A" });
    assert.deepEqual(writes.slice(-4).map((w) => w.s), ["a\n", "b", "c\r\n", "A"]);
  } finally { await client.close(); }
});

test("power-on marker lands where power returned, before the first boot line", async () => {
  const qb = new Board("qb", { partialIdleMs: 20 });
  qb.bridge = { status: () => "online", write: async () => {} };
  qb.power = {
    status: async () => ({ outlet: "outlet1", state: "on" }),
    set: async (_op, opts) => {
      qb.rx(new TextEncoder().encode("old line before power-on\r\n"));
      opts?.onPowerOn?.();
      // The board boots while the switch is still confirming "on".
      qb.rx(new TextEncoder().encode("F0: 102B 0000\r\nNOTICE:  BL2: v2.14.0\r\n"));
      await new Promise((r) => setTimeout(r, 20));
      return { outlet: "outlet1", state: "on" };
    },
  };
  entries.push({ id: "alice/qb", owner: "alice", name: "qb", board: qb });
  const lease = qb.lease.acquire("alice", 60);
  assert.ok("token" in lease);
  const client = new Client({ name: "w", version: "0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(base + "/mcp/b/alice/qb"), { requestInit: { headers: { "x-scopes": "read,power" } } }));
  try {
    const r = JSON.parse(((await client.callTool({ name: "power", arguments: { op: "cycle", token: lease.token, off_s: 1 } })).content as { text: string }[])[0].text);
    assert.equal(r.marker, "power-on");
    assert.match(qb.log.read(qb.log.resolve("power-on"), qb.log.head)[0].text, /^F0:/);
  } finally { await client.close(); }
});

test("catch_uboot sends one probe to a silent board, then waits for U-Boot before pressing again", async () => {
  const sb = new Board("sb", { partialIdleMs: 20 });
  const sent: number[] = [];
  sb.bridge = {
    status: () => "online",
    write: async (bytes) => {
      sent.push(Date.now());
      // Only a running U-Boot answers; while "off", keys vanish.
      if (bytes[0] === 3 && bootedAt && Date.now() > bootedAt) setTimeout(() => sb.rx(new TextEncoder().encode("\r\nMT7988> ")), 5);
    },
  };
  let bootedAt = 0;
  entries.push({ id: "alice/sb", owner: "alice", name: "sb", board: sb });
  const lease = sb.lease.acquire("alice", 60);
  assert.ok("token" in lease);
  const client = new Client({ name: "w", version: "0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(base + "/mcp/b/alice/sb"), { requestInit: { headers: { "x-scopes": "read,write" } } }));
  const p = client.callTool({ name: "catch_uboot", arguments: { token: lease.token, timeout_s: 10 } });
  // Board is off for 3 s: exactly one probe key may go out.
  await new Promise((r) => setTimeout(r, 3000));
  assert.equal(sent.length, 1, `sent ${sent.length} while off`);
  bootedAt = Date.now();
  sb.rx(new TextEncoder().encode("U-Boot 2026.01\r\n  *** U-Boot Boot Menu ***\r\n  Press UP/DOWN to move, ENTER to select, ESC to quit\r\n"));
  const r = await p;
  await client.close();
  assert.match((r.content as { text: string }[])[0].text, /at U-Boot prompt/);
  assert.ok(sent.length <= 3, `sent ${sent.length}`);
});

test("uboot: ubi info's 'bad PEBs: 0' is not an error, 'Bad Magic Number' is", async () => {
  const ub = new Board("ub", { partialIdleMs: 20 });
  ub.bridge = {
    status: () => "online",
    write: async (bytes) => {
      const s = new TextDecoder().decode(bytes);
      const reply = s === "ubi info\r" ? "ubi info\r\nUBI: number of bad PEBs:         0\r\nMT7988> "
        : s === "bootm\r" ? "bootm\r\nBad Magic Number\r\nMT7988> " : "";
      if (reply) setTimeout(() => ub.rx(new TextEncoder().encode(reply)), 5);
    },
  };
  ub.rx(new TextEncoder().encode("\r\nMT7988> "));
  await new Promise((r) => setTimeout(r, 40));
  entries.push({ id: "alice/ub", owner: "alice", name: "ub", board: ub });
  const lease = ub.lease.acquire("alice", 60);
  assert.ok("token" in lease);
  const client = new Client({ name: "w", version: "0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(base + "/mcp/b/alice/ub"), { requestInit: { headers: { "x-scopes": "read,write" } } }));
  const call = async (command: string) => ((await client.callTool({ name: "uboot", arguments: { token: lease.token, command } })).content as { text: string }[])[0].text;
  try {
    assert.match(await call("ubi info"), /error false/);
    assert.match(await call("bootm"), /error true/);
  } finally { await client.close(); }
});

test("sysrq sends break then the key; send_key break; no_break without a link that can", async () => {
  const sb2 = new Board("sq", { partialIdleMs: 20 });
  const seen: string[] = [];
  sb2.bridge = {
    status: () => "online",
    write: async (bytes) => {
      const s = new TextDecoder().decode(bytes);
      seen.push(s);
      if (s === "w") setTimeout(() => sb2.rx(enc("[  99.1] sysrq: Show Blocked State\r\n[  99.2] task:procd state:D\r\n")), 5);
    },
    sendBreak: async () => { seen.push("<break>"); },
  };
  const nob = new Board("nob", { partialIdleMs: 20 });
  nob.bridge = { status: () => "online", write: async () => {} };
  entries.push({ id: "alice/sq", owner: "alice", name: "sq", board: sb2 }, { id: "alice/nob", owner: "alice", name: "nob", board: nob });
  const l1 = sb2.lease.acquire("alice", 60);
  const l2 = nob.lease.acquire("alice", 60);
  assert.ok("token" in l1 && "token" in l2);
  const client = new Client({ name: "w", version: "0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(base + "/mcp"), { requestInit: { headers: { "x-scopes": "read,write" } } }));
  const call = async (name: string, args: Record<string, unknown>) => {
    const r = await client.callTool({ name, arguments: args });
    return { error: !!r.isError, text: (r.content as { text: string }[])[0].text };
  };
  try {
    const r = await call("sysrq", { board_id: "sq", token: l1.token, key: "w", timeout_s: 2 });
    assert.equal(r.error, false);
    assert.match(r.text, /sysrq w · kernel answered/);
    assert.match(r.text, /task:procd state:D/);
    assert.deepEqual(seen, ["<break>", "w"]);
    await call("send_key", { board_id: "sq", token: l1.token, key: "break" });
    assert.deepEqual(seen.slice(-1), ["<break>"]);
    assert.equal((await call("sysrq", { board_id: "sq", token: l1.token, key: "W" })).error, true, "only a-z / 0-9");
    const nb = await call("sysrq", { board_id: "nob", token: l2.token, key: "h" });
    assert.equal(nb.error, true);
    assert.match(nb.text, /no_break/);
  } finally { await client.close(); }
});
