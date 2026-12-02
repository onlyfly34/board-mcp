// A board-mcp PowerLink over one outlet of an ATEN PDU (any outlet count).

import { BridgeError, type PowerLink, type PowerState } from "@board-mcp/core";
import { AtenPdu, PduAuthError, PduUnreachable } from "./aten.ts";

const STATES: PowerState[] = ["off", "on", "switching", "tripped"];

export function atenPower(pdu: AtenPdu, outlet: string, sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))): PowerLink {
  let busy = false;
  const wrap = async <T>(f: () => Promise<T>): Promise<T> => {
    try { return await f(); } catch (e) {
      if (e instanceof BridgeError) throw e;
      if (e instanceof PduUnreachable) throw new BridgeError("power_unreachable", e.message);
      if (e instanceof PduAuthError) throw new BridgeError("power_auth_failed", e.message);
      throw new BridgeError("power_failed", (e as Error).message);
    }
  };
  const now = async () => {
    const o = (await pdu.outlets()).find((x) => x.id === outlet);
    if (!o) throw new BridgeError("no_outlet", `${outlet} is not on ${pdu.host}`);
    return { outlet, state: STATES[o.status] ?? ("unknown" as PowerState) };
  };
  const sw = async (on: boolean, onPowerOn?: () => void) => {
    if (on) onPowerOn?.();
    await pdu.setOutlet(outlet, on);
    await pdu.waitSteady(outlet, undefined, 20_000, sleep);
  };
  return {
    status: () => wrap(now),
    set: (op, opts = {}) => wrap(async () => {
      if (busy) throw new BridgeError("busy", `${outlet} is already switching`);
      busy = true;
      try {
        if (op === "on") await sw(true, opts.onPowerOn);
        else if (op === "off") await sw(false);
        else {
          await sw(false);
          await sleep(Math.max(1000, Math.min(opts.offMs ?? 3000, 30_000)));
          await sw(true, opts.onPowerOn);
        }
      } finally { busy = false; }
      return now();
    }),
  };
}

/// Old name, kept for existing callers.
export const pe4102Power = atenPower;
