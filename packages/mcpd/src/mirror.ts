// Raw TCP mirror of one console for TeraTerm, PuTTY (raw) or scripts.
// Bound to 127.0.0.1 only: anyone who can connect can type on the board.

import net from "node:net";
import type { SerialBridge } from "./bridge.ts";
import { BREAK, TelnetFilter } from "./telnet.ts";

export function startMirror(bridge: SerialBridge, port: number, log: (m: string) => void): net.Server {
  const clients = new Set<net.Socket>();
  bridge.onRx((d) => { for (const c of clients) c.write(d); });
  const srv = net.createServer((sock) => {
    // Console echo is one or a few bytes per write. Without this, Nagle holds
    // each echo until the client ACKs the previous one, and typing lags.
    sock.setNoDelay(true);
    clients.add(sock);
    log(`mirror :${port} client connected`);
    // TeraTerm's Telnet service negotiates options and may send Ctrl+C as
    // IAC IP; the filter turns that into plain console input, and IAC BRK
    // (Alt+B) into a serial break, for magic SysRq. Raw clients pass
    // through untouched (a raw connection has no way to send break).
    const telnet = new TelnetFilter();
    let chain = Promise.resolve();
    sock.on("data", (d) => {
      for (const part of telnet.pushParts(d)) {
        if (part === BREAK) {
          log(`mirror :${port} break`);
          chain = chain.then(() => bridge.humanBreak()).catch((e) => log(`mirror :${port} break failed: ${(e as Error).message}`));
        } else if (part.length) {
          chain = chain.then(() => bridge.human(part)).catch(() => {});
        }
      }
    });
    sock.on("close", () => clients.delete(sock));
    sock.on("error", () => clients.delete(sock));
  });
  srv.listen(port, "127.0.0.1", () => log(`mirror for TeraTerm: raw TCP 127.0.0.1:${port}`));
  srv.on("error", (e) => log(`mirror :${port} failed: ${e.message}`));
  return srv;
}
