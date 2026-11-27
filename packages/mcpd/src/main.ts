#!/usr/bin/env node
// board-mcpd: owns this PC's serial ports and power outlets and serves the
// board-mcp tools. Logs go to stderr: in --stdio mode stdout is the MCP channel.

import { parseArgs } from "node:util";
import { SerialPort } from "serialport";
import { loadConfig, ConfigError } from "./config.ts";
import { startDaemon, serveHttp, serveStdio, VERSION } from "./daemon.ts";
import type { PortLike, PortOpts } from "./bridge.ts";

const log = (m: string) => process.stderr.write(`${new Date().toISOString().slice(11, 19)} ${m}\n`);

const { values } = parseArgs({
  options: {
    config: { type: "string", short: "c" },
    stdio: { type: "boolean" },
    http: { type: "boolean" },
    "list-ports": { type: "boolean" },
    version: { type: "boolean", short: "v" },
    help: { type: "boolean", short: "h" },
  },
});

const HELP = `board-mcpd ${VERSION}

  board-mcpd --list-ports                 show serial ports (COM4, /dev/ttyUSB0, ...)
  board-mcpd -c boards.yaml --stdio       MCP over stdio (one agent spawns the daemon)
  board-mcpd -c boards.yaml --http        MCP over HTTP (config "http:"; several agents share it)
  board-mcpd -c boards.yaml --stdio --http  both

Without --stdio/--http it serves HTTP if the config has "http:", else stdio.`;

if (values.help) { console.log(HELP); process.exit(0); }
if (values.version) { console.log(VERSION); process.exit(0); }
if (values["list-ports"]) {
  for (const p of await SerialPort.list()) {
    console.log(`${p.path}\t${[p.manufacturer, p.vendorId && p.productId ? `${p.vendorId}:${p.productId}` : "", p.serialNumber].filter(Boolean).join("  ")}`);
  }
  process.exit(0);
}
if (!values.config) { console.error(HELP); process.exit(2); }

let cfg;
try { cfg = loadConfig(values.config); } catch (e) {
  if (e instanceof ConfigError) { log(`config: ${e.message}`); process.exit(2); }
  throw e;
}
const wantHttp = values.http || (!values.stdio && !!cfg.http);
const wantStdio = values.stdio || (!values.http && !cfg.http);
if (wantHttp && !cfg.http) { log('config: --http needs an "http:" section'); process.exit(2); }

const factory = (path: string, baud: number, opts: PortOpts = {}): PortLike => {
  if (opts.openBaud === undefined || opts.openBaud === baud) return new SerialPort({ path, baudRate: baud, autoOpen: false }) as unknown as PortLike;
  // Quirk mode (open_baud): open at a rate the driver accepts, then switch.
  // A failed switch is logged, not fatal: the driver may still apply the rate.
  const sp = new SerialPort({ path, baudRate: opts.openBaud, autoOpen: false });
  const open = sp.open.bind(sp);
  (sp as any).open = (cb: (err: Error | null) => void) => open((err) => {
    if (err) return cb(err);
    sp.update({ baudRate: baud }, (e) => {
      if (e) opts.log?.(`switch ${opts.openBaud}->${baud} baud reported "${e.message}" (open_baud quirk: continuing)`);
      cb(null);
    });
  });
  return sp as unknown as PortLike;
};
const d = startDaemon(cfg, factory, log);
log(`${VERSION}: ${cfg.boards.map((b) => `${b.name}=${b.port}${b.power ? ` (power ${b.power.pdu}/${b.power.outlet})` : ""}`).join(", ")}`);
if (wantHttp) serveHttp(d, cfg.http!, log);
if (wantStdio) await serveStdio(d);

const quit = async () => { await d.stop(); process.exit(0); };
process.on("SIGINT", quit);
process.on("SIGTERM", quit);
if (wantStdio) process.stdin.on("end", quit);
