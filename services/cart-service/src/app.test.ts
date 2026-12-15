import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createLogger } from "@foodflow/logger";
import { ServiceUnavailableError } from "@foodflow/common";
import { createApp } from "./app.js";
import type { ItemLookup, ItemSummary } from "./menu/item-lookup.js";
import { createRedis } from "./redis.js";

// HTTP-level test: real Redis (db 2), FAKE menu-service.
const logger = createLogger({ serviceName: "cart-service-test", pretty: false, level: "silent" });
const redis = createRedis(process.env["REDIS_URL"] ?? "");
const alice = "0193e9c0-0000-7000-8000-00000000000a";
const bob = "0193e9c0-0000-7000-8000-00000000000b";
const r1 = "0193e9c0-0000-7000-8000-0000000000f1";
const r2 = "0193e9c0-0000-7000-8000-0000000000f2";
const dal = "0193e9c0-0000-7000-8000-0000000000a1";
const rice = "0193e9c0-0000-7000-8000-0000000000a2";
const soldOut = "0193e9c0-0000-7000-8000-0000000000a3";
const elsewhere = "0193e9c0-0000-7000-8000-0000000000a4";
const ghost = "0193e9c0-0000-7000-8000-0000000000a9";

class FakeItems implements ItemLookup {
  down = false;
  rows: Record<string, ItemSummary> = {
    [dal]: { id: dal, restaurantId: r1, name: "Dal", priceMinor: 9900, currency: "INR", isAvailable: true },
    [rice]: { id: rice, restaurantId: r1, name: "Rice", priceMinor: 5900, currency: "INR", isAvailable: true },
    [soldOut]: { id: soldOut, restaurantId: r1, name: "Naan", priceMinor: 4000, currency: "INR", isAvailable: false },
    [elsewhere]: { id: elsewhere, restaurantId: r2, name: "Pizza", priceMinor: 29900, currency: "INR", isAvailable: true },
  };
  async find(id: string): Promise<ItemSummary | null> {
    if (this.down) throw new ServiceUnavailableError("menu-service");
    return this.rows[id] ?? null;
  }
}
const items = new FakeItems();
const as = (id: string) => ({ "x-user-id": id, "x-user-role": "CUSTOMER" });
let app: ReturnType<typeof createApp>;

beforeAll(async () => {
  if (redis.status !== "ready") await new Promise<void>((resolve) => redis.once("ready", () => resolve()));
  app = createApp({ logger, redis, items, limits: { ttlSeconds: 3_600, maxLines: 3, maxQuantity: 5 } });
});
beforeEach(async () => {
  await redis.flushdb();
  items.down = false;
});
afterAll(async () => {
  await redis.quit();
});

describe("/cart", () => {
  it("requires an identity, and an empty cart is a 200 with no lines", async () => {
    expect((await request(app).get("/cart")).status).toBe(401);
    const res = await request(app).get("/cart").set(as(alice));
    expect(res.status).toBe(200);
    expect(res.body.data.cart).toEqual({
      restaurantId: null, currency: null, lines: [], lineCount: 0, itemCount: 0, subtotalMinor: 0, updatedAt: null, expiresAt: null,
    });
    expect(res.headers["cache-control"]).toBe("no-store");
  });

  it("PUT sets an absolute quantity (idempotent) and returns totals in paise", async () => {
    await request(app).put(`/cart/items/${dal}`).set(as(alice)).send({ quantity: 2 });
    const again = await request(app).put(`/cart/items/${dal}`).set(as(alice)).send({ quantity: 2 }); // a retry
    expect(again.body.data.cart.lines[0].quantity).toBe(2); // not 4
    const res = await request(app).put(`/cart/items/${rice}`).set(as(alice)).send({ quantity: 1 });
    expect(res.body.data.cart).toMatchObject({ restaurantId: r1, lineCount: 2, itemCount: 3, subtotalMinor: 2 * 9900 + 5900 });
    expect(res.body.data.cart.lines[0]).toMatchObject({ name: "Dal", priceMinor: 9900, lineTotalMinor: 19800 });
    expect(new Date(res.body.data.cart.expiresAt).getTime()).toBeGreaterThan(Date.now() + 3_500_000);
  });

  it("validates quantity (integer, 0..max) and the item id", async () => {
    expect((await request(app).put(`/cart/items/${dal}`).set(as(alice)).send({ quantity: 6 })).status).toBe(400);
    expect((await request(app).put(`/cart/items/${dal}`).set(as(alice)).send({ quantity: 1.5 })).status).toBe(400);
    expect((await request(app).put(`/cart/items/${dal}`).set(as(alice)).send({ quantity: 1, price: 1 })).status).toBe(400);
    expect((await request(app).put(`/cart/items/not-a-uuid`).set(as(alice)).send({ quantity: 1 })).status).toBe(400);
  });

  it("unknown item 404, sold-out item 422, another restaurant 409 with the current one named", async () => {
    expect((await request(app).put(`/cart/items/${ghost}`).set(as(alice)).send({ quantity: 1 })).status).toBe(404);
    const unavailable = await request(app).put(`/cart/items/${soldOut}`).set(as(alice)).send({ quantity: 1 });
    expect(unavailable.status).toBe(422);
    expect(unavailable.body.error.code).toBe("ITEM_UNAVAILABLE");

    await request(app).put(`/cart/items/${dal}`).set(as(alice)).send({ quantity: 1 });
    const mismatch = await request(app).put(`/cart/items/${elsewhere}`).set(as(alice)).send({ quantity: 1 });
    expect(mismatch.status).toBe(409);
    expect(mismatch.body.error.details).toEqual({ currentRestaurantId: r1, requestedRestaurantId: r2 });
  });

  it("removes lines with DELETE or quantity 0, clears with DELETE /cart, and never mixes users", async () => {
    await request(app).put(`/cart/items/${dal}`).set(as(alice)).send({ quantity: 1 });
    await request(app).put(`/cart/items/${rice}`).set(as(alice)).send({ quantity: 1 });
    await request(app).put(`/cart/items/${elsewhere}`).set(as(bob)).send({ quantity: 1 }); // bob's own cart, other restaurant

    const removed = await request(app).delete(`/cart/items/${dal}`).set(as(alice));
    expect(removed.body.data.cart.lineCount).toBe(1);
    const zeroed = await request(app).put(`/cart/items/${rice}`).set(as(alice)).send({ quantity: 0 });
    expect(zeroed.body.data.cart.lineCount).toBe(0);

    expect((await request(app).get("/cart").set(as(bob))).body.data.cart.lineCount).toBe(1);
    expect((await request(app).delete("/cart").set(as(bob))).status).toBe(204);
    expect((await request(app).get("/cart").set(as(bob))).body.data.cart.lineCount).toBe(0);
  });

  it("reading and removing never need menu-service; adding does and says 503 when it is down", async () => {
    await request(app).put(`/cart/items/${dal}`).set(as(alice)).send({ quantity: 1 });
    items.down = true;
    expect((await request(app).get("/cart").set(as(alice))).status).toBe(200);
    expect((await request(app).delete(`/cart/items/${dal}`).set(as(alice))).status).toBe(200);
    const add = await request(app).put(`/cart/items/${rice}`).set(as(alice)).send({ quantity: 1 });
    expect(add.status).toBe(503);
    expect(add.body.error.code).toBe("SERVICE_UNAVAILABLE");
  });
});

describe("/internal/carts/:userId (checkout)", () => {
  it("reads and clears a named user's cart without identity headers; wrong id shape is a 400", async () => {
    await request(app).put(`/cart/items/${dal}`).set(as(alice)).send({ quantity: 2 });

    const read = await request(app).get(`/internal/carts/${alice}`);
    expect(read.status).toBe(200);
    expect(read.body.data.cart).toMatchObject({ restaurantId: r1, lineCount: 1, subtotalMinor: 19800 });
    expect(read.headers["cache-control"]).toBe("no-store");

    expect((await request(app).delete(`/internal/carts/${alice}`)).status).toBe(204);
    expect((await request(app).delete(`/internal/carts/${alice}`)).status).toBe(204); // idempotent
    expect((await request(app).get("/cart").set(as(alice))).body.data.cart.lineCount).toBe(0);

    expect((await request(app).get("/internal/carts/not-a-uuid")).status).toBe(400);
  });
});
