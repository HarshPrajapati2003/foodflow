import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { InternalClient } from "@foodflow/common";
import { HttpItemLookup } from "./item-lookup.js";

let server: http.Server;
let baseUrl: string;
const hits: Record<string, number> = {};

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const id = req.url?.split("/").pop() ?? "";
    hits[id] = (hits[id] ?? 0) + 1;
    if (id === "missing") return void res.writeHead(404).end("{}");
    if (id === "broken") return void res.writeHead(502).end("bad gateway");
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ data: { item: { id, restaurantId: "r1", name: "Dal", priceMinor: 24900, currency: "INR", isAvailable: true } } }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => {
  server.closeAllConnections();
  server.close();
});

describe("HttpItemLookup", () => {
  it("returns the item summary, null for 404, 503 after retrying a 5xx", async () => {
    const lookup = new HttpItemLookup(
      new InternalClient({ dependency: "menu-service", baseUrl, timeoutMs: 500, maxAttempts: 3, backoff: { baseMs: 1, maxMs: 2 } }),
    );
    expect(await lookup.find("i1", { requestId: "r" })).toMatchObject({ id: "i1", priceMinor: 24900 });
    expect(await lookup.find("missing", { requestId: "r" })).toBeNull();
    await expect(lookup.find("broken", { requestId: "r" })).rejects.toMatchObject({ statusCode: 503, code: "SERVICE_UNAVAILABLE" });
    expect(hits["broken"]).toBe(3);
    expect(hits["missing"]).toBe(1);
  });
});
