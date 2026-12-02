import { test } from "node:test";
import assert from "node:assert/strict";
import { AtenPdu, Pe4102, atenPower, pe4102Power, localIpHost, type HttpRequest } from "../src/index.ts";

// An ATEN PDU in memory: token login, outlet list, PATCH with a Pending phase.
// n outlets: outlet1 starts on, the rest off (2 = PE4102, 8 = PE8108).
export function fakePdu(n = 2) {
  const outlets = Array.from({ length: n }, (_, i) => ({ id: `outlet${i + 1}`, name: "", status: (i === 0 ? 1 : 0) as 0 | 1 | 2 | 3 }));
  const log: string[] = [];
  let pendingTo: { o: (typeof outlets)[0]; v: 0 | 1; polls: number } | null = null;
  let tokens = 0;
  const request: HttpRequest = async ({ method, url, headers, body }) => {
    const path = new URL(url).pathname.replace(/^\/(cors-)?api\/v4\.0/, "");
    log.push(`${method} ${path}`);
    const reply = (status: number, v: unknown = {}) => ({ status, json: async () => v });
    if (path === "/system/info") return reply(200, { modelName: "PE4102G", deviceName: "PE4102AJ", status: "normal" });
    if (path === "/auth/tokens") {
      const auth = Buffer.from(JSON.parse(body!).authorization, "base64").toString();
      return auth === "administrator:secret" ? reply(201, { credential: `T${++tokens}` }) : reply(401);
    }
    if (headers.Authorization !== `T${tokens}`) return reply(401);
    if (pendingTo && --pendingTo.polls <= 0) { pendingTo.o.status = pendingTo.v; pendingTo = null; }
    if (path === "/energy/outlets" && method === "GET") return reply(200, { outlets });
    if (path === "/energy/outlets" && method === "PATCH") {
      if (pendingTo) return reply(500);
      const t = JSON.parse(body!).outlets[0];
      const o = outlets.find((x) => x.id === t.id)!;
      o.status = 2;
      pendingTo = { o, v: [2, 4].includes(t.control.value) ? 1 : 0, polls: 2 };
      return reply(200, { outlets });
    }
    return reply(404);
  };
  return { request, outlets, log, expireToken: () => { tokens++; } };
}

const nosleep = async () => {};

test("login, list, switch through Pending", async () => {
  const f = fakePdu();
  const pdu = new Pe4102({ host: "pdu", user: "administrator", password: "secret", request: f.request });
  assert.equal((await pdu.info()).deviceName, "PE4102AJ");
  assert.equal((await pdu.outlets()).length, 2);
  await pdu.setOutlet("outlet2", true);
  const list = await pdu.waitSteady("outlet2", undefined, 5000, nosleep);
  assert.equal(list.find((o) => o.id === "outlet2")!.status, 1);
});

test("expired token is renewed once; bad password is an auth error", async () => {
  const f = fakePdu();
  const pdu = new Pe4102({ host: "pdu", user: "administrator", password: "secret", request: f.request });
  await pdu.outlets();
  f.expireToken();
  assert.equal((await pdu.outlets()).length, 2);
  const bad = new Pe4102({ host: "pdu", user: "administrator", password: "nope", request: f.request });
  await assert.rejects(bad.outlets(), /login rejected/);
});

test("PowerLink cycle ends on, status, unknown outlet", async () => {
  let onAt = -1;
  const f = fakePdu();
  const pdu = new Pe4102({ host: "pdu", user: "administrator", password: "secret", request: f.request });
  const p = pe4102Power(pdu, "outlet1", nosleep);
  assert.deepEqual(await p.status(), { outlet: "outlet1", state: "on" });
  assert.deepEqual(await p.set("cycle", { offMs: 1000, onPowerOn: () => { onAt = f.log.length; } }), { outlet: "outlet1", state: "on" });
  assert.ok(f.log.filter((l) => l === "PATCH /energy/outlets").length === 2);
  // onPowerOn fires once, just before the second PATCH (the "on").
  assert.equal(f.log.slice(onAt).filter((l) => l === "PATCH /energy/outlets").length, 1);
  await assert.rejects(pe4102Power(pdu, "outlet9", nosleep).status(), (e: { code: string }) => e.code === "no_outlet");
});

test("8-outlet PDU (PE8108): list all, switch outlet8, unknown outlet9", async () => {
  const f = fakePdu(8);
  const pdu = new AtenPdu({ host: "pdu", user: "administrator", password: "secret", request: f.request });
  assert.equal((await pdu.outlets()).length, 8);
  const p = atenPower(pdu, "outlet8", nosleep);
  assert.deepEqual(await p.status(), { outlet: "outlet8", state: "off" });
  assert.deepEqual(await p.set("on"), { outlet: "outlet8", state: "on" });
  await assert.rejects(atenPower(pdu, "outlet9", nosleep).status(), (e: { code: string }) => e.code === "no_outlet");
});

test("old names still work", () => {
  assert.equal(Pe4102, AtenPdu);
  assert.equal(pe4102Power, atenPower);
});

test("localIpHost maps dotted IPs only", () => {
  assert.equal(localIpHost("192.168.137.100"), "192-168-137-100.my.local-ip.co");
  assert.equal(localIpHost("pdu.lab"), "pdu.lab");
});
