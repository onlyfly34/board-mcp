// HTTPS transport for the PDU driver from Node, so a self-signed PDU
// certificate can be trusted per switch (tls.insecure or tls.ca_file).

import { request } from "node:https";
import type { HttpRequest } from "@board-mcp/drivers";

export function nodeHttps(opts: { insecure: boolean; ca?: string }): HttpRequest {
  return ({ method, url, headers, body, timeoutMs }) => new Promise((resolve, reject) => {
    const req = request(url, { method, headers, rejectUnauthorized: !opts.insecure, ca: opts.ca, timeout: timeoutMs }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        resolve({ status: res.statusCode ?? 0, json: async () => JSON.parse(text) });
      });
    });
    req.on("timeout", () => req.destroy(new Error(`timed out after ${timeoutMs} ms`)));
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}
