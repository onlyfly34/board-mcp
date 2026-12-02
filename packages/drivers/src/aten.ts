// ATEN eco PDUs, REST API v4.0: PE4102G / PE4102AJ (2 outlets), PE8108 / PE8208
// and the other PE5/6/8 models (8 outlets). The outlet list (count and ids) comes
// from the PDU itself, so any outlet count works.
//
// Two URL prefixes reach the same engine: /api (vendor) and /cors-api (the CORS
// proxy our modified firmware adds, needed by browsers). Outside a browser either
// works; /cors-api is the default so one config works from a browser and from
// board-mcpd. A PDU on stock vendor firmware only has /api.
//
// Transport is injected: a browser passes fetch, Node passes one that can
// trust the PDU's self-signed certificate.

export type HttpResponse = { status: number; json(): Promise<any> };
export type HttpRequest = (req: { method: string; url: string; headers: Record<string, string>; body?: string; timeoutMs: number }) => Promise<HttpResponse>;

export const fetchRequest: HttpRequest = async ({ method, url, headers, body, timeoutMs }) => {
  const r = await fetch(url, { method, headers, body, credentials: "omit", signal: AbortSignal.timeout(timeoutMs) });
  return { status: r.status, json: () => r.json() };
};

/// 0 OFF, 1 ON, 2 Pending, 3 POP (tripped).
export type OutletStatus = 0 | 1 | 2 | 3;
export type Outlet = { id: string; name: string; status: OutletStatus; turnONDelay?: number; turnOFFDelay?: number };
export type PduInfo = { modelName: string; deviceName: string; status: string };

export const PE4102_DEVICE_NAMES = ["PE4102AJ", "PE4102G"];
export const PE8108_DEVICE_NAMES = ["PE8108A", "PE8108B", "PE8108G"];

export class PduUnreachable extends Error {
  readonly host: string;
  constructor(host: string, cause?: unknown) {
    super(`cannot reach ${host}${cause instanceof Error ? `: ${cause.message}` : ""}`);
    this.name = "PduUnreachable";
    this.host = host;
  }
}

export class PduAuthError extends Error {
  constructor(status: number) {
    super(status === 401 || status === 403 ? "login rejected (check user / password)" : `login failed (HTTP ${status})`);
    this.name = "PduAuthError";
  }
}

/// A dotted IPv4 maps to its *.my.local-ip.co name (resolves to the same LAN
/// IP; a PDU carrying that wildcard cert is browser-trusted). Others pass through.
export function localIpHost(ip: string): string {
  const t = ip.trim();
  return /^\d{1,3}(?:\.\d{1,3}){3}$/.test(t) ? `${t.replace(/\./g, "-")}.my.local-ip.co` : t;
}

export type AtenPduOptions = {
  host: string;
  user: string;
  password: string;
  request?: HttpRequest;
  prefix?: "/cors-api" | "/api";
  timeoutMs?: number;
};

export class AtenPdu {
  private token = "";
  readonly host: string;
  readonly base: string;
  private readonly user: string;
  private readonly password: string;
  private readonly request: HttpRequest;
  private readonly timeoutMs: number;

  constructor(o: AtenPduOptions) {
    this.host = o.host;
    this.user = o.user;
    this.password = o.password;
    this.request = o.request ?? fetchRequest;
    this.timeoutMs = o.timeoutMs ?? 8000;
    this.base = `https://${o.host}${o.prefix ?? "/cors-api"}/v4.0`;
  }

  private async req(path: string, method = "GET", body?: unknown, auth = true, retried = false): Promise<HttpResponse> {
    const headers: Record<string, string> = {};
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (auth) headers["Authorization"] = await this.ensureToken();
    let res: HttpResponse;
    try {
      res = await this.request({ method, url: this.base + path, headers, body: body === undefined ? undefined : JSON.stringify(body), timeoutMs: this.timeoutMs });
    } catch (e) {
      throw new PduUnreachable(this.host, e);
    }
    // Tokens are bound to the client IP and expire: log in once more.
    if (auth && !retried && (res.status === 401 || res.status === 403)) {
      this.token = "";
      return this.req(path, method, body, auth, true);
    }
    return res;
  }

  private async ensureToken(): Promise<string> {
    if (this.token) return this.token;
    const auth = typeof btoa === "function" ? btoa(`${this.user}:${this.password}`) : Buffer.from(`${this.user}:${this.password}`).toString("base64");
    const res = await this.req("/auth/tokens", "POST", { authorization: auth }, false);
    if (res.status !== 201) throw new PduAuthError(res.status);
    this.token = (await res.json()).credential;
    return this.token;
  }

  async info(): Promise<PduInfo> {
    const res = await this.req("/system/info", "GET", undefined, false);
    if (res.status !== 200) throw new Error(`system/info failed (HTTP ${res.status})`);
    return res.json();
  }

  async outlets(): Promise<Outlet[]> {
    const res = await this.req("/energy/outlets");
    if (res.status !== 200) throw new Error(`outlet list failed (HTTP ${res.status})`);
    return (await res.json()).outlets;
  }

  /// value 2 = ON, 1 = OFF. The PDU answers 500 while the outlet is Pending.
  async setOutlet(id: string, on: boolean): Promise<Outlet[]> {
    const res = await this.req("/energy/outlets", "PATCH", { outlets: [{ id, control: { value: on ? 2 : 1 } }] });
    if (res.status === 500) throw new Error("PDU busy (outlet still switching), try again in a moment");
    if (res.status !== 200) throw new Error(`control failed (HTTP ${res.status})`);
    return (await res.json()).outlets;
  }

  /// Poll every second until the outlet leaves Pending.
  async waitSteady(id: string, onTick: (o: Outlet[]) => void = () => {}, timeoutMs = 20_000, sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))): Promise<Outlet[]> {
    const t0 = Date.now();
    for (;;) {
      await sleep(1000);
      const list = await this.outlets();
      onTick(list);
      const o = list.find((x) => x.id === id);
      if (o && o.status !== 2) return list;
      if (Date.now() - t0 > timeoutMs) throw new Error(`${id} is still switching after ${timeoutMs / 1000}s`);
    }
  }
}

/// Old names, kept so existing code and configs keep working.
export { AtenPdu as Pe4102 };
export type Pe4102Options = AtenPduOptions;
