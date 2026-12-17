import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import https from "node:https";
import type { AddressInfo } from "node:net";
import net from "node:net";
import { SerialPortMock } from "serialport";
// @ts-expect-error the package's exports map hides its types
import { MockBinding } from "@serialport/binding-mock";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { loadConfig, ConfigError, startDaemon, serveHttp, type PortLike, type Daemon } from "../src/index.ts";
import { TelnetFilter, BREAK } from "../src/telnet.ts";
import { SerialBridge } from "../src/bridge.ts";
import { Board } from "@board-mcp/core";

const dir = mkdtempSync(join(tmpdir(), "mcpd-"));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---- a PE4102 over real HTTPS with a self-signed certificate ----
let pduServer: https.Server;
let pduPort = 0;
const outlets = [{ id: "outlet1", name: "", status: 1 }, { id: "outlet2", name: "", status: 0 }];
const pduLog: string[] = [];
async function startPdu() {
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=pdu",
    "-keyout", join(dir, "k.pem"), "-out", join(dir, "c.pem")], { stdio: "ignore" });
  pduServer = https.createServer({ key: readFileSync(join(dir, "k.pem")), cert: readFileSync(join(dir, "c.pem")) }, (req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const path = req.url!.replace(/^\/(cors-)?api\/v4\.0/, "");
      pduLog.push(`${req.method} ${path}`);
      const send = (s: number, v: unknown = {}) => { res.writeHead(s, { "content-type": "application/json" }); res.end(JSON.stringify(v)); };
      if (path === "/auth/tokens") return send(201, { credential: "TOK" });
      if (req.headers.authorization !== "TOK") return send(401);
      if (req.method === "PATCH") {
        const t = JSON.parse(body).outlets[0];
        outlets.find((o) => o.id === t.id)!.status = [2, 4].includes(t.control.value) ? 1 : 0;
      }
      send(200, { outlets });
    });
  });
  await new Promise<void>((r) => pduServer.listen(0, "127.0.0.1", r));
  pduPort = (pduServer.address() as AddressInfo).port;
}
after(() => pduServer.close());

// ---- config ----
test("config: validation messages", () => {
  const bad = (y: string, re: RegExp) => {
    writeFileSync(join(dir, "bad.yaml"), y);
    assert.throws(() => loadConfig(join(dir, "bad.yaml"), {}), (e: Error) => e instanceof ConfigError && re.test(e.message));
  };
  bad("boards: {}", /no boards/);
  bad("boards:\n  Bad_Name: { port: COM4 }", /board name/);
  bad("boards:\n  b1: { baud: 115200 }", /port is required/);
  bad("pdus:\n  p: { driver: aten-pe4102, host: x, password_env: NOPE }\nboards:\n  b1: { port: COM4 }", /NOPE is not set/);
  bad("boards:\n  b1: { port: COM4, power: { pdu: p, outlet: outlet1 } }", /no pdu named p/);
  bad("http: { host: 0.0.0.0 }\nboards:\n  b1: { port: COM4 }", /not loopback/);
  writeFileSync(join(dir, "ok.yaml"), "pdus:\n  p: { driver: aten-pe4102, host: 1.2.3.4, password_env: PW }\nboards:\n  b1: { port: COM4, mirror_port: 4455, power: { pdu: p, outlet: outlet1 } }\n");
  const c = loadConfig(join(dir, "ok.yaml"), { PW: "x" });
  assert.equal(c.boards[0].baud, 115200);
  assert.equal(c.pdus.p.password, "x");
  assert.equal(c.pdus.p.prefix, "/cors-api");
  assert.equal(c.pdus.p.driver, "aten");
  writeFileSync(join(dir, "ok2.yaml"), "pdus:\n  p: { driver: aten, host: 1.2.3.4, password_env: PW, prefix: /api }\nboards:\n  b1: { port: COM4, power: { pdu: p, outlet: outlet8 } }\n");
  const c2 = loadConfig(join(dir, "ok2.yaml"), { PW: "x" });
  assert.equal(c2.pdus.p.prefix, "/api");
  assert.equal(c2.boards[0].power?.outlet, "outlet8");
  bad("pdus:\n  p: { driver: apc, host: x, password_env: PW }\nboards:\n  b1: { port: COM4 }", /driver must be aten/);
});

// ---- daemon end to end: mock serial board, real HTTPS PDU, MCP over HTTP ----
let d: Daemon;
let http: import("node:http").Server;
let mcpUrl = "";
let mirrorPort = 0;
const mockPath = "/dev/ROBOT";

// The fake board answers like U-Boot.
function boardReply(sent: Buffer): string {
  const s = sent.toString();
  if (s === "\x03") return "<INTERRUPT>\r\nMT7987> ";
  if (s === "version\r") return "version\r\nU-Boot 2027.01-rc1\r\nMT7987> ";
  return s;
}

before(async () => {
  await startPdu();
  MockBinding.createPort(mockPath, { echo: false, record: true });
  mirrorPort = 20000 + Math.floor(Math.random() * 20000);
  writeFileSync(join(dir, "pw"), "secret\n");
  writeFileSync(join(dir, "boards.yaml"), [
    "http: { host: 127.0.0.1, port: 0 }",
    "pdus:",
    `  bench: { driver: aten-pe4102, host: "127.0.0.1:${pduPort}", password_file: pw, tls: { insecure: true } }`,
    "boards:",
    `  mt7987: { port: ${mockPath}, mirror_port: ${mirrorPort}, power: { pdu: bench, outlet: outlet1 } }`,
  ].join("\n"));
  const cfg = loadConfig(join(dir, "boards.yaml"));
  let mock: any;
  const factory = (path: string, baud: number) => {
    mock = new SerialPortMock({ path, baudRate: baud, autoOpen: false, binding: MockBinding } as any);
    const origWrite = mock.write.bind(mock);
    mock.write = (data: Buffer, cb: any) => {
      const ok = origWrite(data, cb);
      setTimeout(() => mock.port?.emitData(Buffer.from(boardReply(data))), 5);
      return ok;
    };
    return mock as PortLike;
  };
  d = startDaemon(cfg, factory, () => {});
  http = serveHttp(d, cfg.http!, () => {});
  await new Promise((r) => setTimeout(r, 200));
  mcpUrl = `http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp`;
  mock.port.emitData(Buffer.from("U-Boot 2027.01-rc1\r\nHit any key to stop autoboot: 3 "));
  await sleep(100);
});
after(async () => { http.close(); await d.stop(); });

async function call(name: string, args: Record<string, unknown> = {}) {
  const c = new Client({ name: "t", version: "0" });
  await c.connect(new StreamableHTTPClientTransport(new URL(mcpUrl)));
  try { return (await c.callTool({ name, arguments: args })).content as { text: string }[]; } finally { await c.close(); }
}

test("board is online with all tool groups", async () => {
  const boards = JSON.parse((await call("list_boards"))[0].text);
  assert.equal(boards[0].board_id, "local/mt7987");
  assert.equal(boards[0].status, "online");
  assert.deepEqual(JSON.parse((await call("server_info"))[0].text).features, ["read", "write", "power"]);
});

test("catch_uboot and uboot over the serial bridge", async () => {
  const lease = JSON.parse((await call("acquire_console"))[0].text);
  assert.match((await call("catch_uboot", { token: lease.token, timeout_s: 5 }))[0].text, /at U-Boot prompt/);
  const v = (await call("uboot", { token: lease.token, command: "version" }))[0].text;
  assert.match(v, /U-Boot 2027\.01-rc1/);
  await call("release_console", { token: lease.token });
});

test("power over HTTPS to a self-signed PE4102", async () => {
  const st = (await call("power", { op: "status" }))[0].text;
  assert.equal(JSON.parse(st).state, "on", st);
  const lease = JSON.parse((await call("acquire_console"))[0].text);
  const off = JSON.parse((await call("power", { op: "off", token: lease.token }))[0].text);
  assert.equal(off.state, "off");
  assert.ok(pduLog.includes("PATCH /energy/outlets"));
  await call("power", { op: "on", token: lease.token });
  await call("release_console", { token: lease.token });
});

test("mirror port: a TeraTerm-like client sees output and can type", async () => {
  const sock = net.connect(mirrorPort, "127.0.0.1");
  await new Promise((r) => sock.on("connect", r));
  let got = "";
  sock.on("data", (b) => (got += b.toString()));
  sock.write("version\r");
  await sleep(150);
  sock.destroy();
  assert.match(got, /U-Boot 2027\.01-rc1/);
});

test("HTTP rejects browser origins", async () => {
  const r = await fetch(mcpUrl, { method: "POST", headers: { origin: "https://evil.example", "content-type": "application/json" }, body: "{}" });
  assert.equal(r.status, 403);
});

test("config: unreadable files and bad YAML are config errors naming the field", () => {
  const bad = (y: string, re: RegExp) => {
    writeFileSync(join(dir, "f.yaml"), y);
    assert.throws(() => loadConfig(join(dir, "f.yaml"), {}), (e: Error) => e instanceof ConfigError && re.test(e.message));
  };
  bad("pdus:\n  p: { driver: aten-pe4102, host: x, password_file: nope.txt }\nboards:\n  b1: { port: COM4 }", /pdus\.p\.password_file: cannot read .*ENOENT/);
  bad("http: { host: 127.0.0.1, token_file: nope.txt }\nboards:\n  b1: { port: COM4 }", /http\.token_file: cannot read/);
  bad("boards: [unclosed", /^config: /);
  assert.throws(() => loadConfig(join(dir, "missing.yaml"), {}), (e: Error) => e instanceof ConfigError && /^config: cannot read/.test(e.message));
});

test("config: per-board prompt and pace", () => {
  writeFileSync(join(dir, "pp.yaml"), "boards:\n  r4pro: { port: COM3, tx_char_delay_ms: 12 }\n  pe4102: { port: COM4, prompt: \"boot>\" }\n");
  const c = loadConfig(join(dir, "pp.yaml"), {});
  assert.equal(c.boards[0].paceMs, 12);
  assert.equal(c.boards[0].ubootPrompt, undefined);
  assert.equal(c.boards[1].paceMs, undefined);
  assert.equal(c.boards[1].ubootPrompt, "boot>");
  writeFileSync(join(dir, "pp-bad.yaml"), "boards:\n  b1: { port: COM4, tx_char_delay_ms: 500 }\n");
  assert.throws(() => loadConfig(join(dir, "pp-bad.yaml"), {}), /tx_char_delay_ms must be 0-100/);
});

test("config: open_baud is optional and validated", () => {
  writeFileSync(join(dir, "ob.yaml"), "boards:\n  b1: { port: COM4 }\n  b2: { port: COM14, open_baud: 57600 }\n");
  const c = loadConfig(join(dir, "ob.yaml"), {});
  assert.equal(c.boards[0].openBaud, undefined);
  assert.equal(c.boards[1].openBaud, 57600);
  assert.equal(c.boards[1].baud, 115200);
  writeFileSync(join(dir, "ob-bad.yaml"), "boards:\n  b1: { port: COM4, open_baud: fast }\n");
  assert.throws(() => loadConfig(join(dir, "ob-bad.yaml"), {}), /open_baud must be a baud rate/);
});

test("telnet filter: decided at connect; raw stays byte-exact, telnet Ctrl+C (IAC IP) becomes 0x03", () => {
  const raw = new TelnetFilter();
  assert.deepEqual([...raw.push(Buffer.from([0x03, 0xff, 0x00, 0x0d, 0x00]))], [0x03, 0xff, 0x00, 0x0d, 0x00]);
  // A raw binary transfer whose data later contains IAC WILL / IAC IAC / CR NUL stays untouched.
  const bin = [0xff, 0xfb, 0x18, 0xff, 0xff, 0x0d, 0x00, 0xff, 0xf4];
  assert.deepEqual([...raw.push(Buffer.from(bin))], bin);
  assert.equal(raw.telnet, false);
  // TeraTerm's opening negotiation, with the first IAC alone in its own read.
  const t = new TelnetFilter();
  assert.deepEqual([...t.push(Buffer.from([0xff]))], []);
  assert.deepEqual([...t.push(Buffer.from([0xfb, 0x18, 0xff, 0xfd, 0x03]))], []);
  assert.equal(t.telnet, true);
  assert.deepEqual([...t.push(Buffer.from([0x41, 0xff, 0xfa, 0x18, 0x00, 0x58, 0xff, 0xff, 0xff, 0xf0]))], [0x41]);
  assert.deepEqual([...t.push(Buffer.from([0xff]))], []);
  assert.deepEqual([...t.push(Buffer.from([0xf4, 0x03, 0xff, 0xff, 0x6c, 0x73, 0x0d]))], [0x03, 0x03, 0xff, 0x6c, 0x73, 0x0d]);
  assert.deepEqual([...t.push(Buffer.from([0x00, 0x0d, 0x0a]))], [0x0d, 0x0a]);
  // A connection that opens with IAC followed by a non-negotiation byte is raw.
  const odd = new TelnetFilter();
  assert.deepEqual([...odd.push(Buffer.from([0xff, 0xf4]))], [0xff, 0xf4]);
  assert.equal(odd.telnet, false);
});

test("telnet filter: IAC BRK becomes a break between the bytes around it; raw keeps 0xff 0xf3", () => {
  const t = new TelnetFilter();
  t.push(Buffer.from([0xff, 0xfb, 0x18]));
  const parts = t.pushParts(Buffer.from([0x61, 0xff, 0xf3, 0x77, 0xff, 0xf3]));
  assert.deepEqual(parts.map((p) => (p === BREAK ? "BRK" : p.toString())), ["a", "BRK", "w", "BRK"]);
  assert.deepEqual([...t.push(Buffer.from([0x62, 0xff, 0xf3, 0x63]))], [0x62, 0x63], "push drops breaks");
  const raw = new TelnetFilter();
  assert.deepEqual(raw.pushParts(Buffer.from([0x61, 0xff, 0xf3])).map((p) => (p === BREAK ? "BRK" : [...p])), [[0x61, 0xff, 0xf3]]);
});

test("serial bridge: sendBreak sets and clears brk in order with writes; a port without set gives no_break", async () => {
  const ev: string[] = [];
  const fake = (withSet: boolean) => {
    const p: any = {
      isOpen: false,
      open(cb: (e: Error | null) => void) { p.isOpen = true; cb(null); },
      write(d: Buffer, cb: (e?: Error | null) => void) { ev.push(`w:${d.toString()}`); cb(null); return true; },
      drain(cb: (e: Error | null) => void) { cb(null); },
      close(cb?: (e: Error | null) => void) { p.isOpen = false; cb?.(null); },
      on() { return p; },
      removeAllListeners() { return p; },
    };
    if (withSet) p.set = (o: { brk?: boolean }, cb: (e: Error | null) => void) => { ev.push(`brk:${o.brk}`); cb(null); };
    return p as PortLike;
  };
  const b = new SerialBridge(new Board("x"), "COMX", 115200, () => fake(true));
  b.start();
  await Promise.all([b.write(Buffer.from("a")), b.sendBreak(20), b.write(Buffer.from("w"))]);
  assert.deepEqual(ev, ["w:a", "brk:true", "brk:false", "w:w"]);
  await b.stop();
  const n = new SerialBridge(new Board("y"), "COMY", 115200, () => fake(false));
  n.start();
  await assert.rejects(n.sendBreak(), (e: any) => e.code === "no_break");
  await n.stop();
  const closed = new SerialBridge(new Board("z"), "COMZ", 115200, () => fake(true));
  await assert.rejects(closed.sendBreak(), (e: any) => e.code === "board_port_closed");
});

test("serial bridge: break: simulate drops the baud rate, sends a NUL and restores; config validates it", async () => {
  const ev: string[] = [];
  let failUp = 1;
  const p: any = {
    isOpen: false,
    open(cb: (e: Error | null) => void) { p.isOpen = true; cb(null); },
    write(d: Buffer, cb: (e?: Error | null) => void) { ev.push(`w:${[...d]}`); cb(null); return true; },
    drain(cb: (e: Error | null) => void) { cb(null); },
    close(cb?: (e: Error | null) => void) { p.isOpen = false; cb?.(null); },
    on() { return p; },
    removeAllListeners() { return p; },
    set(_o: unknown, cb: (e: Error | null) => void) { ev.push("set"); cb(null); },
    // The first restore reports an error, like the CH340 driver quirk.
    update(o: { baudRate: number }, cb: (e: Error | null) => void) { ev.push(`baud:${o.baudRate}`); cb(o.baudRate === 115200 && failUp-- > 0 ? new Error("err 31") : null); },
  };
  const b = new SerialBridge(new Board("s"), "COMS", 115200, () => p as PortLike, () => {}, 2000, undefined, "simulate");
  b.start();
  await Promise.all([b.sendBreak(), b.write(Buffer.from("w"))]);
  assert.deepEqual(ev, ["baud:300", "w:0", "baud:115200", "baud:115200", "w:119"]);
  await b.stop();
  writeFileSync(join(dir, "brk.yaml"), "boards:\n  b1: { port: COM4 }\n  b2: { port: COM9, break: simulate }\n");
  const c = loadConfig(join(dir, "brk.yaml"), {});
  assert.equal(c.boards[0].breakMode, undefined);
  assert.equal(c.boards[1].breakMode, "simulate");
  writeFileSync(join(dir, "brk-bad.yaml"), "boards:\n  b1: { port: COM4, break: long }\n");
  assert.throws(() => loadConfig(join(dir, "brk-bad.yaml"), {}), /break must be native or simulate/);
});
