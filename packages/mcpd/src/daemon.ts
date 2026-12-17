// Wires boards.yaml to Boards, serial bridges, power links, mirrors and the
// MCP front ends (stdio for one agent, HTTP for several).

import http from "node:http";
import { timingSafeEqual } from "node:crypto";
import { Board } from "@board-mcp/core";
import { createMcpServer, handleMcpRequest, HeadlessScreen, type BoardEntry, type ServerOptions } from "@board-mcp/server";
import { AtenPdu, atenPower } from "@board-mcp/drivers";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { Config } from "./config.ts";
import { SerialBridge, type PortFactory } from "./bridge.ts";
import { startMirror } from "./mirror.ts";
import { nodeHttps } from "./https.ts";

export const OWNER = "local";
export const VERSION = "board-mcpd-0.6.0";

export type Daemon = {
  entries: BoardEntry[];
  bridges: SerialBridge[];
  serverOptions: (principal: string, pinned?: string) => ServerOptions;
  stop(): Promise<void>;
};

export function startDaemon(cfg: Config, factory: PortFactory, log: (m: string) => void, opts: { mirrors?: boolean } = {}): Daemon {
  const entries: BoardEntry[] = [];
  const bridges: SerialBridge[] = [];
  const mirrors: { close(): void }[] = [];
  const pdus = new Map<string, AtenPdu>();
  for (const [name, p] of Object.entries(cfg.pdus)) {
    pdus.set(name, new AtenPdu({ host: p.host, user: p.user, password: p.password, prefix: p.prefix, request: nodeHttps({ insecure: p.insecure, ca: p.ca }) }));
  }
  for (const b of cfg.boards) {
    const board = new Board(b.name, { ubootPrompt: b.ubootPrompt, paceMs: b.paceMs });
    const bridge = new SerialBridge(board, b.port, b.baud, factory, (m) => log(`[${b.name}] ${m}`), 2000, b.openBaud, b.breakMode);
    board.bridge = bridge;
    board.screen = new HeadlessScreen(board, { cols: 120, rows: 40, convertEol: false });
    if (b.power) board.power = atenPower(pdus.get(b.power.pdu)!, b.power.outlet);
    bridge.start();
    if (b.mirrorPort && opts.mirrors !== false) mirrors.push(startMirror(bridge, b.mirrorPort, (m) => log(`[${b.name}] ${m}`)));
    entries.push({ id: `${OWNER}/${b.name}`, owner: OWNER, name: b.name, label: b.port, board });
    bridges.push(bridge);
  }
  return {
    entries,
    bridges,
    serverOptions: (principal, pinned) => ({
      dir: { list: () => entries },
      principal,
      pinned,
      scopes: ["read", "write", "power"],
      agentName: principal === OWNER ? undefined : principal,
      // Boards without tx_char_delay_ms get whole writes; each board's own
      // pace (Board.paceMs) wins.
      paceMs: 0,
      audit: (e) => log(`audit ${e.board} ${e.tool} ${e.summary}`),
      info: { version: VERSION, mode: "local" },
    }),
    async stop() {
      for (const m of mirrors) m.close();
      await Promise.all(bridges.map((b) => b.stop()));
    },
  };
}

export async function serveStdio(d: Daemon): Promise<void> {
  const server = createMcpServer(d.serverOptions(OWNER));
  await server.connect(new StdioServerTransport());
}

function tokenOk(header: string | undefined, token: string): boolean {
  const m = /^Bearer\s+(\S+)$/i.exec(header ?? "");
  if (!m) return false;
  const a = Buffer.from(m[1]), b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function serveHttp(d: Daemon, h: NonNullable<Config["http"]>, log: (m: string) => void): http.Server {
  const srv = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    const pinned = /^\/mcp\/b\/([^/]+)\/([^/]+)$/.exec(url.pathname);
    if (url.pathname !== "/mcp" && !pinned) { res.writeHead(404).end(); return; }
    // A web page must not reach the daemon through the user's browser
    // (DNS rebinding, drive-by POSTs): MCP clients send no Origin.
    if (req.headers.origin) { res.writeHead(403, { "Content-Type": "application/json" }).end('{"error":"browser requests are not allowed"}'); return; }
    if (h.token && !tokenOk(req.headers.authorization, h.token)) {
      res.writeHead(401, { "Content-Type": "application/json", "WWW-Authenticate": 'Bearer realm="board-mcpd"' }).end('{"error":"invalid token"}');
      return;
    }
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    let body: unknown;
    try { body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : undefined; }
    catch { res.writeHead(400).end(); return; }
    await handleMcpRequest(req, res, body, d.serverOptions(OWNER, pinned ? `${decodeURIComponent(pinned[1])}/${decodeURIComponent(pinned[2])}` : undefined));
  });
  srv.listen(h.port, h.host, () => log(`MCP over HTTP: http://${h.host}:${h.port}/mcp${h.token ? " (bearer token required)" : ""}`));
  return srv;
}
