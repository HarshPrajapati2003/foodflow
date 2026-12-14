import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createRedis } from "../redis.js";
import { CartRepository, type LineSnapshot } from "./cart-repository.js";

// INTEGRATION test against the compose Redis (db 2): the atomicity of the Lua
// script is the thing under test, and only a real Redis can show it.
const redis = createRedis(process.env["REDIS_URL"] ?? "");
const repo = new CartRepository(redis, { ttlSeconds: 3_600, maxLines: 3 });
const alice = "0193e9c0-0000-7000-8000-000000000001";
const r1 = "0193e9c0-0000-7000-8000-0000000000f1";
const r2 = "0193e9c0-0000-7000-8000-0000000000f2";
const item = (n: number): LineSnapshot => ({
  id: `0193e9c0-0000-7000-8000-0000000000a${n}`,
  name: `Item ${n}`,
  priceMinor: 100 * n,
  currency: "INR",
});

beforeAll(async () => {
  if (redis.status !== "ready") await new Promise<void>((resolve) => redis.once("ready", () => resolve()));
});
beforeEach(async () => {
  await redis.flushdb();
});
afterAll(async () => {
  await redis.quit();
});

describe("CartRepository", () => {
  it("stores lines in a hash with a sliding TTL and reads them back", async () => {
    await repo.setLine(alice, r1, item(1), 2);
    await repo.setLine(alice, r1, item(2), 1);
    const cart = await repo.get(alice);
    expect(cart).toMatchObject({ restaurantId: r1, currency: "INR" });
    expect(cart!.lines.map((l) => [l.name, l.quantity])).toEqual([["Item 1", 2], ["Item 2", 1]]);
    expect(cart!.ttlSeconds).toBeGreaterThan(3_500);
    expect(await redis.type(`cart:${alice}`)).toBe("hash");
  });

  it("refuses a second restaurant (409) until the cart is cleared", async () => {
    await repo.setLine(alice, r1, item(1), 1);
    await expect(repo.setLine(alice, r2, item(2), 1)).rejects.toMatchObject({ statusCode: 409, code: "CART_RESTAURANT_MISMATCH" });
    await repo.clear(alice);
    await repo.setLine(alice, r2, item(2), 1);
    expect((await repo.get(alice))!.restaurantId).toBe(r2);
  });

  it("quantity 0 removes a line; removing the last line removes the whole key", async () => {
    await repo.setLine(alice, r1, item(1), 1);
    await repo.setLine(alice, r1, item(2), 1);
    await repo.setLine(alice, "", item(1), 0);
    expect((await repo.get(alice))!.lines).toHaveLength(1);
    await repo.setLine(alice, "", item(2), 0);
    expect(await repo.get(alice)).toBeNull();
    expect(await redis.exists(`cart:${alice}`)).toBe(0); // no empty hash left behind, no TTL to wait for
  });

  it("enforces the line limit atomically under concurrent writes", async () => {
    const results = await Promise.allSettled(Array.from({ length: 6 }, (_, i) => repo.setLine(alice, r1, item(i + 1), 1)));
    const ok = results.filter((r) => r.status === "fulfilled");
    const limited = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    expect(ok).toHaveLength(3);
    expect(limited).toHaveLength(3);
    for (const r of limited) expect((r.reason as { code: string }).code).toBe("CART_LINE_LIMIT_REACHED");
    expect((await repo.get(alice))!.lines).toHaveLength(3);
  });

  it("turns a dead Redis into 503, never a silent success", async () => {
    const dead = createRedis("redis://127.0.0.1:1");
    dead.on("error", () => {});
    const broken = new CartRepository(dead, { ttlSeconds: 60, maxLines: 3 });
    await expect(broken.setLine(alice, r1, item(1), 1)).rejects.toMatchObject({ statusCode: 503, code: "SERVICE_UNAVAILABLE" });
    await expect(broken.get(alice)).rejects.toMatchObject({ statusCode: 503 });
    dead.disconnect();
  });
});
