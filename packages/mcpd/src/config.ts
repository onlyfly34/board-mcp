// boards.yaml: which serial ports and power outlets this PC owns.

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { parse } from "yaml";
import { BOARD_ID_RE } from "@board-mcp/core";

export type PduConfig = {
  driver: "aten";
  host: string;
  user: string;
  password: string;
  prefix: "/cors-api" | "/api";
  insecure: boolean;
  ca?: string;
};

export type BoardConfig = {
  name: string;
  port: string;
  baud: number;
  mirrorPort?: number;
  /// Per-character delay for agent writes; unset = whole writes.
  paceMs?: number;
  /// Extra literal U-Boot prompt (e.g. "boot>") besides "=>" and "MT7988>".
  ubootPrompt?: string;
  power?: { pdu: string; outlet: string };
  /// Open the port at this baud, then switch to `baud`, tolerating a driver
  /// error on the switch (clone CH340s reject SET_BAUD_RATE >= 115200 but apply it).
  openBaud?: number;
  /// How to send a serial break. "simulate": drop the baud rate and send a
  /// NUL, for adapters whose break control does nothing (some CH340s).
  breakMode?: "native" | "simulate";
};

export type Config = {
  http?: { host: string; port: number; token?: string };
  pdus: Record<string, PduConfig>;
  boards: BoardConfig[];
};

export class ConfigError extends Error {}

const fail = (msg: string): never => { throw new ConfigError(msg); };

/// Read a file named by the config; a missing or unreadable file is a config
/// error naming the field, not a crash.
function readCfg(file: string, what: string): string {
  try { return readFileSync(file, "utf8"); }
  catch (e) { return fail(`${what}: cannot read ${file} (${(e as NodeJS.ErrnoException).code ?? (e as Error).message})`); }
}

function secret(base: string, o: Record<string, unknown>, what: string, env: NodeJS.ProcessEnv): string {
  if (typeof o.password_env === "string") return env[o.password_env] ?? fail(`${what}: environment variable ${o.password_env} is not set`);
  if (typeof o.password_file === "string") return readCfg(resolve(base, o.password_file), `${what}.password_file`).trim();
  if (typeof o.password === "string") return o.password;
  return fail(`${what}: set password_env, password_file or password`);
}

export function loadConfig(path: string, env: NodeJS.ProcessEnv = process.env): Config {
  const base = dirname(resolve(path));
  const text = readCfg(path, "config");
  let raw: any;
  try { raw = parse(text) ?? {}; } catch (e) { return fail(`config: ${(e as Error).message.split("\n")[0]}`); }
  if (typeof raw !== "object") fail("config must be a mapping");

  const pdus: Record<string, PduConfig> = {};
  for (const [name, p] of Object.entries<any>(raw.pdus ?? {})) {
    // "aten" covers every ATEN PDU on REST v4.0 (PE4102, PE8108, ...); "aten-pe4102" is the old name.
    if (p?.driver !== "aten" && p?.driver !== "aten-pe4102") fail(`pdus.${name}.driver must be aten (or the old name aten-pe4102)`);
    if (typeof p.host !== "string" || !p.host) fail(`pdus.${name}.host is required`);
    pdus[name] = {
      driver: "aten",
      host: p.host,
      user: typeof p.user === "string" ? p.user : "administrator",
      password: secret(base, p, `pdus.${name}`, env),
      prefix: p.prefix === "/api" ? "/api" : "/cors-api",
      insecure: p.tls?.insecure === true,
      ca: typeof p.tls?.ca_file === "string" ? readCfg(resolve(base, p.tls.ca_file), `pdus.${name}.tls.ca_file`) : undefined,
    };
  }

  const boards: BoardConfig[] = [];
  const mirrors = new Set<number>();
  for (const [name, b] of Object.entries<any>(raw.boards ?? {})) {
    if (!BOARD_ID_RE.test(name)) fail(`board name ${name}: lowercase letters, digits and -, max 32`);
    if (typeof b?.port !== "string" || !b.port) fail(`boards.${name}.port is required (COM4, /dev/ttyUSB0, ...)`);
    const mirrorPort = b.mirror_port === undefined ? undefined : Number(b.mirror_port);
    if (mirrorPort !== undefined) {
      if (!Number.isInteger(mirrorPort) || mirrorPort < 1024 || mirrorPort > 65535) fail(`boards.${name}.mirror_port must be 1024-65535`);
      if (mirrors.has(mirrorPort)) fail(`boards.${name}.mirror_port ${mirrorPort} is used twice`);
      mirrors.add(mirrorPort);
    }
    let power: BoardConfig["power"];
    if (b.power) {
      if (!pdus[b.power.pdu]) fail(`boards.${name}.power.pdu: no pdu named ${b.power.pdu}`);
      if (typeof b.power.outlet !== "string") fail(`boards.${name}.power.outlet is required (outlet1, outlet2, ...)`);
      power = { pdu: b.power.pdu, outlet: b.power.outlet };
    }
    let paceMs: number | undefined;
    if (b.tx_char_delay_ms !== undefined) {
      paceMs = Number(b.tx_char_delay_ms);
      if (!Number.isInteger(paceMs) || paceMs < 0 || paceMs > 100) fail(`boards.${name}.tx_char_delay_ms must be 0-100`);
    }
    if (b.prompt !== undefined && (typeof b.prompt !== "string" || !b.prompt.trim())) fail(`boards.${name}.prompt must be a non-empty string`);
    let openBaud: number | undefined;
    if (b.open_baud !== undefined) {
      openBaud = Number(b.open_baud);
      if (!Number.isInteger(openBaud) || openBaud < 300 || openBaud > 4_000_000) fail(`boards.${name}.open_baud must be a baud rate`);
    }
    if (b.break !== undefined && b.break !== "native" && b.break !== "simulate") fail(`boards.${name}.break must be native or simulate`);
    boards.push({ name, port: b.port, baud: Number(b.baud ?? 115200), mirrorPort, paceMs, ubootPrompt: b.prompt, power, openBaud, breakMode: b.break });
  }
  if (!boards.length) fail("no boards configured");

  let http: Config["http"];
  if (raw.http) {
    const host = raw.http.host ?? "127.0.0.1";
    const token = typeof raw.http.token_file === "string" ? readCfg(resolve(base, raw.http.token_file), "http.token_file").trim()
      : typeof raw.http.token_env === "string" ? env[raw.http.token_env] : undefined;
    const loopback = host === "127.0.0.1" || host === "localhost" || host === "::1";
    if (!loopback && !token) fail("http.host is not loopback: set http.token_file or http.token_env");
    http = { host, port: Number(raw.http.port ?? 8765), token };
  }
  return { http, pdus, boards };
}
