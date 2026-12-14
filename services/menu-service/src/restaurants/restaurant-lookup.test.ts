import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { InternalClient } from "@foodflow/common";
import { HttpRestaurantLookup } from "./restaurant-lookup.js";

// A fake restaurant-service: one route, scripted by the id requested.
// The client's own behaviour (backoff, budget, breaker) is tested in @foodflow/common
// with a scripted fetch; here we prove the adapter + a real socket agree on the contract.
let server: http.Server;
let baseUrl: string;
let seenRequestId: string | undefined;
const hits: Record<string, number> = {};

beforeAll(async () => {
  server = http.createServer((req, res) => {
    seenRequestId = req.headers["x-request-id"] as string | undefined;
    const id = req.url?.split("/").pop() ?? "";
    hits[id] = (hits[id] ?? 0) + 1;
    if (id === "missing") return void res.writeHead(404).end(JSON.stringify({ error: { code: "RESTAURANT_NOT_FOUND" } }));
    if (id === "broken") return void res.writeHead(500).end("boom");
    if (id === "slow") return void setTimeout(() => res.writeHead(200).end("{}"), 1_000);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ data: { restaurant: { id, ownerId: "o1", status: "ACTIVE" } } }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => {
  server.closeAllConnections();
  server.close();
});

const lookupFor = (url: string, timeoutMs: number) =>
  new HttpRestaurantLookup(
    new InternalClient({ dependency: "restaurant-service", baseUrl: url, timeoutMs, maxAttempts: 2, backoff: { baseMs: 1, maxMs: 2 } }),
  );

describe("HttpRestaurantLookup", () => {
  it("returns the summary and forwards the request id", async () => {
    const found = await lookupFor(baseUrl, 500).find("r1", { requestId: "req-123" });
    expect(found).toEqual({ id: "r1", ownerId: "o1", status: "ACTIVE" });
    expect(seenRequestId).toBe("req-123");
  });

  it("maps 404 to null without retrying, but 5xx and timeouts to 503 after a retry", async () => {
    const lookup = lookupFor(baseUrl, 200);
    expect(await lookup.find("missing", { requestId: "r" })).toBeNull();
    expect(hits["missing"]).toBe(1);
    await expect(lookup.find("broken", { requestId: "r" })).rejects.toMatchObject({ statusCode: 503, code: "SERVICE_UNAVAILABLE" });
    expect(hits["broken"]).toBe(2); // maxAttempts: 2
    await expect(lookup.find("slow", { requestId: "r" })).rejects.toMatchObject({ statusCode: 503 });
  });

  it("treats an unreachable host as 503 too", async () => {
    await expect(lookupFor("http://127.0.0.1:1", 500).find("r1", { requestId: "r" })).rejects.toMatchObject({ statusCode: 503 });
  });
});
