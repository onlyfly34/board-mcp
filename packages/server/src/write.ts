// Tools that send bytes to a board. Registered only for callers whose
// token carries the "write" scope; every call needs the board's lease and
// goes through the Bridge, which may still refuse (a closed port, the
// owner busy with something else).

import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { BridgeError, LeaseError, type Board, type Line } from "@board-mcp/core";
import { ToolError, compileRegex, renderLines } from "./format.ts";
import type { BoardEntry } from "./tools.ts";

// U-Boot prompts come from the board (Board.prompt): the generic "=>" /
// "MT7988>" plus a vendor prompt from its config. prompt.line matches a
// committed line that starts with the prompt: U-Boot answered a key we
// sent (e.g. "MT7987> <INTERRUPT>"), so the prompt is already up.
// Keys sent while BL2 / early U-Boot run pile up in the UART receive buffer
// and all get answered once the prompt is up (one "<INTERRUPT>" each), so
// only start pressing when U-Boot is ready to take them.
const AUTOBOOT = /Hit any key to stop autoboot|Press .* to (?:stop|abort)|autoboot in \d|U-Boot Boot Menu|Press UP\/DOWN to move/i;
const UBOOT_BANNER = /^U-Boot \d{4}\.\d{2}/;
const SHELL_PROMPT = /^\S+@\S+:[^#$]*[#$]\s*$|^[^\s#$]*[#$]\s*$/;
// Error words in U-Boot output. Case-sensitive on purpose: "bad PEBs: 0"
// (ubi info) is ordinary text; "Bad Magic Number", "ERROR", "failed" are not.
const UBOOT_ERROR = /Unknown command|ERROR|Error|error:|\b[Ff]ail(?:ed|ure)?\b|Wrong|Bad |bad CRC/;

const KEYS: Record<string, string> = {
  "enter": "\r", "esc": "\x1b", "tab": "\t", "backspace": "\x7f", "space": " ",
  "up": "\x1b[A", "down": "\x1b[B", "right": "\x1b[C", "left": "\x1b[D",
};

/// Magic SysRq keys the kernel knows (drivers/tty/sysrq.c): digits set the
/// console loglevel, letters run a handler.
const SYSRQ_KEY = /^[0-9a-z]$/;

export function keyBytes(key: string): string {
  // A single character is sent as given ("A" stays upper case).
  if ([...key].length === 1) return key;
  const k = key.toLowerCase();
  if (KEYS[k]) return KEYS[k];
  const ctrl = /^ctrl-([a-z])$/.exec(k);
  if (ctrl) return String.fromCharCode(ctrl[1].charCodeAt(0) - 96);
  throw new ToolError("bad_key", `unknown key ${key}`);
}

export type WriteContext = {
  holder: string;
  pick: (boardId: string | undefined) => BoardEntry;
  fail: (e: unknown) => { content: { type: "text"; text: string }[]; isError: true };
  audit?: (e: { tool: string; board: string; summary: string }) => void;
  paceMs: number;
};

const EOL = { cr: "\r", lf: "\n", crlf: "\r\n", none: "" } as const;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/// Wait until the board has been quiet for idleMs (no new line and no change
/// to the unterminated tail), or maxMs passes.
async function settle(b: Board, idleMs: number, maxMs: number): Promise<void> {
  const t0 = Date.now();
  let sig = "";
  let since = Date.now();
  while (Date.now() - t0 < maxMs) {
    await sleep(50);
    const p = b.log.partial();
    const now = `${b.log.head}:${p?.text ?? ""}`;
    if (now !== sig) { sig = now; since = Date.now(); }
    else if (Date.now() - since >= idleMs) return;
  }
}

function since(b: Board, start: number): Line[] {
  const lines = b.log.read(start, b.log.head);
  const p = b.log.partial();
  return p ? [...lines, p] : lines;
}

export function registerPowerTools(server: McpServer, ctx: WriteContext): void {
  const audit = (tool: string, e: BoardEntry, summary: string) => ctx.audit?.({ tool, board: e.id, summary });

  async function powerLink(boardId: string | undefined, token: string | undefined, needLease: boolean) {
    const e = ctx.pick(boardId);
    if (e.board.status() === "offline") throw new ToolError("board_offline", "nothing owns this board's serial port right now");
    if (!e.board.power) throw new ToolError("no_power", "this board has no power switch attached");
    if (needLease) {
      try { e.board.lease.check(token); } catch (err) {
        if (err instanceof LeaseError) throw new ToolError(err.code, err.message);
        throw err;
      }
    }
    return e;
  }

  const bridged = async <T>(f: () => Promise<T>): Promise<T> => {
    try { return await f(); } catch (err) {
      if (err instanceof BridgeError) throw new ToolError(err.code, err.message);
      throw err;
    }
  };

  server.registerTool("power", {
    description: "The board's power outlet: status, on, off, or cycle (off, wait off_s, on). on/off/cycle need the lease. After a cycle, use wait_for or catch_uboot from the returned marker.",
    inputSchema: {
      board_id: z.string().optional(),
      op: z.enum(["status", "on", "off", "cycle"]),
      token: z.string().optional().describe("lease token; required for on/off/cycle"),
      off_s: z.number().min(1).max(30).optional().describe("cycle: seconds off, default 3"),
    },
  }, async ({ board_id, op, token, off_s }) => {
    try {
      const e = await powerLink(board_id, token, op !== "status");
      if (op === "status") {
        const st = await bridged(() => e.board.power!.status());
        return { content: [{ type: "text", text: JSON.stringify({ board_id: e.id, ...st }) }] };
      }
      const marker = op === "on" || op === "cycle" ? e.board.log.mark("power-on") : null;
      audit("power", e, op + (op === "cycle" ? ` off ${off_s ?? 3}s` : ""));
      // The boot starts the moment power returns. A PowerLink that reports it
      // (onPowerOn) gets the exact line; otherwise fall back to the line where
      // the switch confirmed "on", which can be after the first boot output.
      let markedAtOn = false;
      const onPowerOn = () => { markedAtOn = true; e.board.log.mark("power-on", e.board.log.head); };
      const st = await bridged(() => e.board.power!.set(op, { offMs: (off_s ?? 3) * 1000, onPowerOn }));
      if (marker !== null && !markedAtOn) e.board.log.mark("power-on", op === "cycle" ? e.board.log.head : marker);
      return { content: [{ type: "text", text: JSON.stringify({ board_id: e.id, op, ...st, ...(marker !== null ? { marker: "power-on", line: e.board.log.resolve("power-on") } : {}) }) }] };
    } catch (err) { return ctx.fail(err); }
  });
}

export function registerLeaseTools(server: McpServer, ctx: WriteContext): void {
  const boardIdArg = { board_id: z.string().optional() };
  const tokenArg = { token: z.string().describe("lease token from acquire_console") };
  const audit = (tool: string, e: BoardEntry, summary: string) => ctx.audit?.({ tool, board: e.id, summary });

  server.registerTool("acquire_console", {
    description: "Take the write lease for a board (one agent writer at a time; humans can always type and can revoke). Returns the token the write tools need.",
    inputSchema: { ...boardIdArg, ttl_s: z.number().int().min(60).max(3600).optional().describe("default 900; call again to renew") },
  }, async ({ board_id, ttl_s }) => {
    try {
      const e = ctx.pick(board_id);
      const r = e.board.lease.acquire(ctx.holder, ttl_s ?? 900);
      if ("heldBy" in r) throw new ToolError("lease_held", `held by ${r.heldBy} for another ${r.leftS}s`);
      audit("acquire_console", e, `ttl ${ttl_s ?? 900}s`);
      return { content: [{ type: "text", text: JSON.stringify({ board_id: e.id, token: r.token, holder: r.holder, expires_in_s: ttl_s ?? 900 }) }] };
    } catch (err) { return ctx.fail(err); }
  });

  server.registerTool("release_console", {
    description: "Give the write lease back.",
    inputSchema: { ...boardIdArg, ...tokenArg },
  }, async ({ board_id, token }) => {
    try {
      const e = ctx.pick(board_id);
      e.board.lease.release(token);
      audit("release_console", e, "");
      return { content: [{ type: "text", text: JSON.stringify({ board_id: e.id, released: true }) }] };
    } catch (err) { return ctx.fail(err); }
  });

}

export function registerWriteTools(server: McpServer, ctx: WriteContext): void {
  const boardIdArg = { board_id: z.string().optional() };
  const tokenArg = { token: z.string().describe("lease token from acquire_console") };

  async function writable(boardId: string | undefined, token: string): Promise<BoardEntry> {
    const e = ctx.pick(boardId);
    const status = e.board.status();
    if (status === "offline") throw new ToolError("board_offline", "nothing owns this board's serial port right now");
    if (status === "port_closed") throw new ToolError("board_port_closed", "the board's serial port is not open");
    try { e.board.lease.check(token); } catch (err) {
      if (err instanceof LeaseError) throw new ToolError(err.code, err.message);
      throw err;
    }
    return e;
  }

  async function write(e: BoardEntry, text: string): Promise<void> {
    try {
      await e.board.bridge!.write(new TextEncoder().encode(text), { paceMs: e.board.paceMs ?? ctx.paceMs });
    } catch (err) {
      if (err instanceof BridgeError) throw new ToolError(err.code, err.message);
      throw err;
    }
  }

  async function sendBreak(e: BoardEntry): Promise<void> {
    const bridge = e.board.bridge!;
    if (!bridge.sendBreak) throw new ToolError("no_break", "this board's console link cannot send break");
    try {
      await bridge.sendBreak();
    } catch (err) {
      if (err instanceof BridgeError) throw new ToolError(err.code, err.message);
      throw err;
    }
  }

  const audit = (tool: string, e: BoardEntry, summary: string) => ctx.audit?.({ tool, board: e.id, summary });

  server.registerTool("send", {
    description: "Type text on the console, then a line ending (default cr; false or \"none\" sends none). Returns the output that followed: until `expect` matches, or until the board goes quiet.",
    inputSchema: {
      ...boardIdArg, ...tokenArg,
      text: z.string().max(1024),
      newline: z.union([z.boolean(), z.enum(["cr", "lf", "crlf", "none"])]).optional().describe("line ending: cr (default), lf, crlf, none; true = cr, false = none"),
      expect: z.string().optional().describe("regex to wait for in the output"),
      ignore_case: z.boolean().optional(),
      timeout_s: z.number().min(0).max(50).optional().describe("default 10"),
    },
  }, async ({ board_id, token, text, newline, expect, ignore_case, timeout_s }) => {
    try {
      const e = await writable(board_id, token);
      const re = expect ? compileRegex(expect, ignore_case) : undefined;
      const start = e.board.log.head;
      audit("send", e, JSON.stringify(text).slice(0, 200));
      await write(e, text + EOL[newline === undefined || newline === true ? "cr" : newline === false ? "none" : newline]);
      let status = "settled";
      if (re) {
        const r = await e.board.log.waitFor(re, { since: start, timeoutMs: (timeout_s ?? 10) * 1000, failRe: undefined });
        status = r.status;
      } else {
        await settle(e.board, 400, (timeout_s ?? 10) * 1000);
      }
      return { content: [{ type: "text", text: `board ${e.id} · ${status} · lines from ${start}\n${renderLines(since(e.board, start)).text}` }] };
    } catch (err) { return ctx.fail(err); }
  });

  server.registerTool("send_key", {
    description: "Press a key: enter, esc, tab, backspace, space, up/down/left/right, ctrl-<letter>, break (a serial break, not a byte), or a single character. Returns the output that followed.",
    inputSchema: {
      ...boardIdArg, ...tokenArg,
      key: z.string(),
      count: z.number().int().min(1).max(50).optional(),
      interval_ms: z.number().int().min(0).max(2000).optional().describe("between presses, default 100"),
    },
  }, async ({ board_id, token, key, count, interval_ms }) => {
    try {
      const e = await writable(board_id, token);
      const isBreak = key.toLowerCase() === "break";
      const bytes = isBreak ? "" : keyBytes(key);
      const start = e.board.log.head;
      audit("send_key", e, `${key} x${count ?? 1}`);
      for (let i = 0; i < (count ?? 1); i++) {
        if (i) await sleep(interval_ms ?? 100);
        if (isBreak) await sendBreak(e);
        else await write(e, bytes);
      }
      await settle(e.board, 300, 5000);
      return { content: [{ type: "text", text: `board ${e.id} · lines from ${start}\n${renderLines(since(e.board, start)).text}` }] };
    } catch (err) { return ctx.fail(err); }
  });

  server.registerTool("sysrq", {
    description: "Magic SysRq on a Linux serial console: a serial break, then the key. Common keys: h help, w blocked (D state) tasks, t all tasks, l backtrace of all CPUs, m memory, 0-9 console loglevel, s sync, b reboot at once, c crash. Works even when the shell or init hangs, if the kernel has CONFIG_MAGIC_SYSRQ_SERIAL and kernel.sysrq allows the key. Returns the console output that followed; a low console loglevel hides it (it is still in dmesg; key 7 raises the loglevel).",
    inputSchema: {
      ...boardIdArg, ...tokenArg,
      key: z.string().regex(SYSRQ_KEY).describe("one SysRq key: a-z or 0-9"),
      timeout_s: z.number().min(1).max(50).optional().describe("max wait for the output to go quiet, default 10"),
    },
  }, async ({ board_id, token, key, timeout_s }) => {
    try {
      const e = await writable(board_id, token);
      const start = e.board.log.head;
      audit("sysrq", e, key);
      await sendBreak(e);
      await write(e, key);
      // Task dumps (t, w) can run for a while at 115200 baud.
      await settle(e.board, 800, (timeout_s ?? 10) * 1000);
      const out = since(e.board, start);
      const handled = out.some((l) => /sysrq: /i.test(l.text));
      const verdict = handled ? "kernel answered" : "no \"sysrq:\" line on the console (the kernel may still have run it with a console loglevel that hides the output: check dmesg, or send key 7 first; otherwise the key is disabled, the kernel has no serial SysRq, the adapter sent no break, or this is not Linux)";
      return { content: [{ type: "text", text: `board ${e.id} · sysrq ${key} · ${verdict} · lines from ${start}\n${renderLines(out).text}` }] };
    } catch (err) { return ctx.fail(err); }
  });

  server.registerTool("uboot", {
    description: "Run one U-Boot command at the prompt and wait for the prompt to come back. Returns the output and whether it looks like an error.",
    inputSchema: { ...boardIdArg, ...tokenArg, command: z.string().max(512), timeout_s: z.number().min(1).max(50).optional().describe("default 15") },
  }, async ({ board_id, token, command, timeout_s }) => {
    try {
      const e = await writable(board_id, token);
      const s = e.board.state.snapshot();
      const tail = e.board.log.partial();
      if (!(tail && e.board.prompt.tail.test(tail.text)) && !(s.phase === "uboot" && s.atPrompt)) {
        throw new ToolError("wrong_stage", `board is not at a U-Boot prompt (phase ${s.phase}); use catch_uboot first`);
      }
      const start = e.board.log.head;
      audit("uboot", e, command.slice(0, 200));
      await write(e, command + "\r");
      const r = await e.board.log.waitFor(e.board.prompt.tail, { since: start + 1, timeoutMs: (timeout_s ?? 15) * 1000 });
      const end = r.status === "timeout" ? e.board.log.head : r.line.n;
      const out = e.board.log.read(start + 1, end);
      const error = out.some((l) => UBOOT_ERROR.test(l.text));
      return { content: [{ type: "text", text: `board ${e.id} · ${r.status === "timeout" ? "timeout (no prompt)" : "prompt back"} · error ${error} · lines ${start + 1}-${end}\n${renderLines(out).text}` }] };
    } catch (err) { return ctx.fail(err); }
  });

  server.registerTool("run", {
    description: "Run one command in the board's Linux shell and return its exit code and output (the echoed command line is left out).",
    inputSchema: { ...boardIdArg, ...tokenArg, command: z.string().max(1024), timeout_s: z.number().min(1).max(50).optional().describe("default 30") },
  }, async ({ board_id, token, command, timeout_s }) => {
    try {
      const e = await writable(board_id, token);
      const s = e.board.state.snapshot();
      const tail = e.board.log.partial();
      if (s.phase !== "shell" && !(tail && SHELL_PROMPT.test(tail.text))) {
        throw new ToolError("wrong_stage", `board is not at a shell prompt (phase ${s.phase})`);
      }
      const id = Math.random().toString(36).slice(2, 8);
      const marker = new RegExp(`^__BMCP_${id}_(\\d+)__$`);
      const start = e.board.log.head;
      audit("run", e, command.slice(0, 200));
      await write(e, `${command}; echo "__BMCP_${id}_$?__"\r`);
      const r = await e.board.log.waitFor(marker, { since: start, timeoutMs: (timeout_s ?? 30) * 1000 });
      if (r.status !== "matched") {
        return { content: [{ type: "text", text: `board ${e.id} · timeout · lines from ${start}\n${renderLines(since(e.board, start)).text}` }] };
      }
      // The shell echoes the typed line, wrapping it at the terminal width,
      // so the echo can span several lines; it ends with the marker's tail.
      const lines = e.board.log.read(start, r.line.n);
      const echoEnd = lines.findIndex((l) => l.text.endsWith('$?__"'));
      const out = lines.slice(echoEnd + 1);
      return { content: [{ type: "text", text: `board ${e.id} · exit ${marker.exec(r.line.text)![1]} · lines ${start}-${r.line.n}\n${renderLines(out).text}` }] };
    } catch (err) { return ctx.fail(err); }
  });

  server.registerTool("catch_uboot", {
    description: "Interrupt autoboot (or the bootmenu) and get the U-Boot prompt. Start it before or right after power-on/reboot: it waits for U-Boot's countdown (or a quiet board already in U-Boot), then presses a key every interval until the prompt shows.",
    inputSchema: {
      ...boardIdArg, ...tokenArg,
      timeout_s: z.number().min(1).max(50).optional().describe("default 45"),
      interval_ms: z.number().int().min(20).max(1000).optional().describe("default 100"),
      key: z.string().optional().describe("default ctrl-c"),
    },
  }, async ({ board_id, token, timeout_s, interval_ms, key }) => {
    try {
      const e = await writable(board_id, token);
      const bytes = keyBytes(key ?? "ctrl-c");
      const start = e.board.log.head;
      const t0 = Date.now();
      audit("catch_uboot", e, `key ${key ?? "ctrl-c"}`);
      const atPrompt = () => {
        const p = e.board.log.partial();
        if (p && p.n > start && e.board.prompt.tail.test(p.text)) return true;
        return e.board.log.read(start + 1, e.board.log.head).some((l) => e.board.prompt.line.test(l.text));
      };
      let bannerAt = 0;
      let armed = false;
      // A board that says nothing may be sitting in U-Boot, or may be off or
      // still in the BootROM. Probe it with ONE key; keep pressing only once
      // the board shows U-Boot (countdown, bootmenu, banner), so keys don't
      // pile up in the UART receive buffer while it powers up.
      let probed = false;
      while (Date.now() - t0 < (timeout_s ?? 45) * 1000) {
        if (!armed) {
          const fresh = e.board.log.read(start, e.board.log.head);
          const tail = e.board.log.partial();
          if (!bannerAt && fresh.some((l) => UBOOT_BANNER.test(l.text))) bannerAt = Date.now();
          armed = fresh.some((l) => AUTOBOOT.test(l.text)) || (!!tail && AUTOBOOT.test(tail.text))
            // banner seen but no countdown text (bootdelay without a message)
            || (!!bannerAt && Date.now() - bannerAt > 3000);
          if (!armed && !probed && e.board.log.head === start && !tail && Date.now() - t0 > 1000) {
            probed = true;
            await write(e, bytes);
            const pressedAt = Date.now();
            while (Date.now() - pressedAt < 600 && !atPrompt()) await sleep(50);
            continue;
          }
        }
        if (atPrompt()) {
          // Stop pressing and let the last answer arrive.
          await settle(e.board, 300, 3000);
          const p = e.board.log.partial();
          return { content: [{ type: "text", text: `board ${e.id} · at U-Boot prompt after ${((Date.now() - t0) / 1000).toFixed(1)}s · ${p ? `line ${p.n}: ${p.text}` : `head ${e.board.log.head}`}` }] };
        }
        if (armed) {
          await write(e, bytes);
          // U-Boot needs a moment to leave the countdown or bootmenu; give
          // each press up to 600 ms to bring the prompt before the next one.
          const pressedAt = Date.now();
          while (Date.now() - pressedAt < Math.max(interval_ms ?? 100, 600) && !atPrompt()) await sleep(50);
        } else {
          await sleep(interval_ms ?? 100);
        }
      }
      return { content: [{ type: "text", text: JSON.stringify({ board_id: e.id, status: "timeout", head: e.board.log.head }) }] };
    } catch (err) { return ctx.fail(err); }
  });

  server.registerTool("reboot", {
    description: "Soft reboot: `reset` at the U-Boot prompt or `reboot` in the shell. Marks the line as \"reboot\" so you can wait_for from it.",
    inputSchema: { ...boardIdArg, ...tokenArg, mode: z.enum(["soft"]).optional() },
  }, async ({ board_id, token }) => {
    try {
      const e = await writable(board_id, token);
      const s = e.board.state.snapshot();
      const cmd = s.phase === "uboot" ? "reset" : s.phase === "shell" ? "reboot" : null;
      if (!cmd) throw new ToolError("wrong_stage", `can't soft-reboot from phase ${s.phase}`);
      const n = e.board.log.mark("reboot");
      audit("reboot", e, cmd);
      await write(e, cmd + "\r");
      return { content: [{ type: "text", text: JSON.stringify({ board_id: e.id, sent: cmd, marker: "reboot", line: n }) }] };
    } catch (err) { return ctx.fail(err); }
  });
}
