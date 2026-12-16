import { randomUUID } from "node:crypto";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createLogger } from "@foodflow/logger";
import { fingerprint, ServiceUnavailableError } from "@foodflow/common";
import { createApp } from "./app.js";
import { IdempotencyRepository } from "./idempotency/idempotency-repository.js";
import { OrderRepository } from "./orders/order-repository.js";
import { OrderService } from "./orders/order-service.js";
import { createDb } from "./db.js";
import type { AddressClient, AddressSnapshot, CartClient, CartSnapshot, ItemClient, ItemSummary, PaymentClient, RefundOutcome, RestaurantClient, RestaurantSummary } from "./dependencies/clients.js";

// HTTP-level test: real app, real order_test_db, FAKES for the four upstreams.
const logger = createLogger({ serviceName: "order-service-test", pretty: false, level: "silent" });
const db = createDb(process.env["DATABASE_URL"] ?? "");
let app: ReturnType<typeof createApp>;

const alice = "0193e9c0-0000-7000-8000-00000000000a";
const bob = "0193e9c0-0000-7000-8000-00000000000b";
const admin = "0193e9c0-0000-7000-8000-0000000000ad";
const r1 = "0193e9c0-0000-7000-8000-0000000000f1";
const r2 = "0193e9c0-0000-7000-8000-0000000000f2";
const dal = "0193e9c0-0000-7000-8000-0000000000a1";
const rice = "0193e9c0-0000-7000-8000-0000000000a2";
const naan = "0193e9c0-0000-7000-8000-0000000000a3";
const home = "0193e9c0-0000-7000-8000-0000000000aa";
const as = (id: string, role = "CUSTOMER") => ({ "x-user-id": id, "x-user-role": role });
/** A fresh Idempotency-Key per attempt, exactly as a client should. */
const idem = (key = randomUUID()) => ({ "Idempotency-Key": key });

const fakes = {
  cart: { snapshot: null as CartSnapshot | null, cleared: [] as string[], clearFails: false },
  restaurants: { [r1]: { id: r1, ownerId: bob, status: "ACTIVE" } as RestaurantSummary, [r2]: { id: r2, ownerId: bob, status: "DRAFT" } as RestaurantSummary },
  items: {
    [dal]: { id: dal, restaurantId: r1, name: "Dal", priceMinor: 9900, currency: "INR", isAvailable: true } as ItemSummary,
    [rice]: { id: rice, restaurantId: r1, name: "Rice", priceMinor: 5900, currency: "INR", isAvailable: true } as ItemSummary,
    [naan]: { id: naan, restaurantId: r1, name: "Naan", priceMinor: 4000, currency: "INR", isAvailable: false } as ItemSummary,
  } as Record<string, ItemSummary>,
  itemsDown: false,
  /** payment-service's answer to a refund: REFUNDED, FAILED (no charge), "unsettled" (ask later), or "down". */
  payments: { mode: "REFUNDED" as "REFUNDED" | "FAILED" | "unsettled" | "down", calls: [] as string[] },
};
const address: AddressSnapshot = { id: home, label: "Home", line1: "12 Lake View", line2: null, city: "Pune", postalCode: "411001", country: "IN", latitude: null, longitude: null };

const cart: CartClient = {
  async get() { return fakes.cart.snapshot ?? { restaurantId: null, currency: null, lines: [] }; },
  async clear(userId) { if (fakes.cart.clearFails) throw new ServiceUnavailableError("cart-service"); fakes.cart.cleared.push(userId); },
};
const addresses: AddressClient = { async find(userId, id) { return userId === alice && id === home ? address : null; } };
const restaurants: RestaurantClient = { async find(id) { return fakes.restaurants[id as keyof typeof fakes.restaurants] ?? null; } };
const items: ItemClient = { async find(id) { if (fakes.itemsDown) throw new ServiceUnavailableError("menu-service"); return fakes.items[id] ?? null; } };
const payments: PaymentClient = {
  async refund(paymentId): Promise<RefundOutcome | null> {
    fakes.payments.calls.push(paymentId);
    const { mode } = fakes.payments;
    if (mode === "down") throw new ServiceUnavailableError("payment-service");
    if (mode === "unsettled") return null;
    return { id: paymentId, status: mode, refundRef: mode === "REFUNDED" ? `re_fake_${paymentId.slice(-6)}` : null, amountMinor: 28700, currency: "INR" };
  },
};
const clients = { cart, addresses, restaurants, items, payments };

const fullCart = (): CartSnapshot => ({
  restaurantId: r1, currency: "INR",
  lines: [{ itemId: dal, name: "Dal", priceMinor: 9900, quantity: 2 }, { itemId: rice, name: "Rice", priceMinor: 5900, quantity: 1 }],
});

beforeAll(() => {
  app = createApp({ logger, db, clients, deliveryFeeMinor: 3000, idempotency: { ttlMs: 60_000, leaseMs: 5_000 } });
});
beforeEach(async () => {
  await db.order.deleteMany();
  await db.idempotencyKey.deleteMany();
  fakes.cart = { snapshot: fullCart(), cleared: [], clearFails: false };
  fakes.itemsDown = false;
  fakes.payments = { mode: "REFUNDED", calls: [] };
  fakes.items[dal]!.priceMinor = 9900;
  fakes.restaurants[r1].status = "ACTIVE";
});
afterAll(async () => {
  await db.$disconnect();
});

describe("POST /orders (checkout)", () => {
  it("requires a customer identity and a strict body", async () => {
    expect((await request(app).post("/orders").send({ addressId: home })).status).toBe(401);
    expect((await request(app).post("/orders").set(idem()).set(as(bob, "RESTAURANT_OWNER")).send({ addressId: home })).status).toBe(403);
    const smuggled = await request(app).post("/orders").set(idem()).set(as(alice)).send({ addressId: home, totalMinor: 1 });
    expect(smuggled.status).toBe(400);
  });

  it("places the order from the cart with menu prices, snapshots the address, clears the cart", async () => {
    const res = await request(app).post("/orders").set(idem()).set(as(alice)).send({ addressId: home });
    expect(res.status).toBe(201);
    const order = res.body.data.order;
    expect(order).toMatchObject({ customerId: alice, restaurantId: r1, status: "CREATED", currency: "INR", subtotalMinor: 25700, deliveryFeeMinor: 3000, totalMinor: 28700 });
    expect(order.addressSnapshot).toEqual(address);
    expect(order.items).toHaveLength(2);
    expect(order.history).toHaveLength(1);
    expect(fakes.cart.cleared).toEqual([alice]);
    expect(res.headers["cache-control"]).toBe("no-store");
  });

  it("refuses an empty cart, an unknown address and a restaurant that is not ACTIVE", async () => {
    fakes.cart.snapshot = null;
    const empty = await request(app).post("/orders").set(idem()).set(as(alice)).send({ addressId: home });
    expect(empty.status).toBe(422);
    expect(empty.body.error.code).toBe("CART_EMPTY");

    fakes.cart.snapshot = fullCart();
    const badAddress = await request(app).post("/orders").set(idem()).set(as(alice)).send({ addressId: dal });
    expect(badAddress.body.error.code).toBe("UNKNOWN_ADDRESS");

    fakes.restaurants[r1].status = "SUSPENDED";
    const closed = await request(app).post("/orders").set(idem()).set(as(alice)).send({ addressId: home });
    expect(closed.body.error.code).toBe("RESTAURANT_UNAVAILABLE");
    expect(await db.order.count()).toBe(0);
  });

  it("the menu is the authority: sold-out lines are 422, repriced lines are 409 with the details", async () => {
    fakes.cart.snapshot = { ...fullCart(), lines: [...fullCart().lines, { itemId: naan, name: "Naan", priceMinor: 4000, quantity: 1 }] };
    const soldOut = await request(app).post("/orders").set(idem()).set(as(alice)).send({ addressId: home });
    expect(soldOut.status).toBe(422);
    expect(soldOut.body.error).toMatchObject({ code: "ITEM_UNAVAILABLE", details: { itemId: naan } });

    fakes.cart.snapshot = fullCart();
    fakes.items[dal]!.priceMinor = 12900;
    const repriced = await request(app).post("/orders").set(idem()).set(as(alice)).send({ addressId: home });
    expect(repriced.status).toBe(409);
    expect(repriced.body.error.code).toBe("PRICE_CHANGED");
    expect(repriced.body.error.details.changes).toEqual([{ itemId: dal, name: "Dal", cartPriceMinor: 9900, currentPriceMinor: 12900 }]);
    expect(fakes.cart.cleared).toEqual([]);
  });

  it("a failed cart clear does not fail the order; a dead menu-service does (503)", async () => {
    fakes.cart.clearFails = true;
    const res = await request(app).post("/orders").set(idem()).set(as(alice)).send({ addressId: home });
    expect(res.status).toBe(201);

    fakes.itemsDown = true;
    const down = await request(app).post("/orders").set(idem()).set(as(alice)).send({ addressId: home });
    expect(down.status).toBe(503);
    expect(down.body.error.details.dependency).toBe("menu-service");
  });
});

describe("GET /orders, GET /orders/:id, POST /orders/:id/cancel", () => {
  async function place(): Promise<string> {
    const res = await request(app).post("/orders").set(idem()).set(as(alice)).send({ addressId: home });
    expect(res.status).toBe(201);
    return res.body.data.order.id as string;
  }

  it("lists only the caller's orders, newest first; reads are ownership-scoped (admin excepted)", async () => {
    const first = await place();
    const second = await place();
    const list = await request(app).get("/orders").set(as(alice));
    expect(list.body.data.orders.map((o: { id: string }) => o.id)).toEqual([second, first]);
    expect((await request(app).get("/orders").set(as(bob))).body.data.orders).toEqual([]);

    expect((await request(app).get(`/orders/${first}`).set(as(alice))).status).toBe(200);
    const asBob = await request(app).get(`/orders/${first}`).set(as(bob));
    expect(asBob.status).toBe(404);
    expect(asBob.body.error.code).toBe("ORDER_NOT_FOUND");
    expect((await request(app).get(`/orders/${first}`).set(as(admin, "ADMIN"))).status).toBe(200);
  });

  it("cancels a CREATED order once, with a history row; a second cancel is an invalid transition", async () => {
    const id = await place();
    const res = await request(app).post(`/orders/${id}/cancel`).set(as(alice)).send({ reason: "changed my mind" });
    expect(res.status).toBe(200);
    expect(res.body.data.order.status).toBe("CANCELLED");
    expect(res.body.data.order.history.at(-1)).toMatchObject({ from: "CREATED", to: "CANCELLED", reason: "changed my mind", actorId: alice });

    const again = await request(app).post(`/orders/${id}/cancel`).set(as(alice)).send({});
    expect(again.status).toBe(409);
    expect(again.body.error).toMatchObject({ code: "INVALID_STATUS_TRANSITION", details: { from: "CANCELLED", to: "CANCELLED" } });

    expect((await request(app).post(`/orders/${id}/cancel`).set(as(bob)).send({})).status).toBe(404);
  });
});

describe("Idempotency-Key on POST /orders (5.2)", () => {
  const body = { addressId: home };
  const post = (key: string, user = alice, payload: unknown = body) => request(app).post("/orders").set(idem(key)).set(as(user)).send(payload);
  const keyRows = () => db.idempotencyKey.findMany({ orderBy: { createdAt: "asc" } });

  it("requires a well-formed key; a bad key burns nothing", async () => {
    const missing = await request(app).post("/orders").set(as(alice)).send(body);
    expect(missing.status).toBe(400);
    expect(missing.body.error.code).toBe("IDEMPOTENCY_KEY_REQUIRED");
    const short = await post("abc");
    expect(short.status).toBe(400);
    expect(short.body.error.code).toBe("IDEMPOTENCY_KEY_INVALID");
    expect(await db.order.count()).toBe(0);
    expect(await keyRows()).toHaveLength(0);
  });

  it("replays the first response to a retry, byte for byte, and creates exactly one order", async () => {
    const key = randomUUID();
    const first = await post(key);
    expect(first.status).toBe(201);
    expect(first.headers["idempotency-replayed"]).toBeUndefined();

    // The world moves on (cart refilled, price changed): the retry must NOT see any of it.
    fakes.cart.snapshot = { restaurantId: r1, currency: "INR", lines: [{ itemId: rice, name: "Rice", priceMinor: 5900, quantity: 9 }] };
    fakes.items[dal]!.priceMinor = 1;

    const retry = await post(key);
    expect(retry.status).toBe(201);
    expect(retry.headers["idempotency-replayed"]).toBe("true");
    expect(retry.body).toEqual(first.body);
    expect(fakes.cart.cleared).toEqual([alice]); // checkout ran once

    expect(await db.order.count()).toBe(1);
    const rows = await keyRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ customerId: alice, key, state: "COMPLETED", orderId: first.body.data.order.id, responseStatus: 201 });
  });

  it("the same key with a different request is a client bug: 422, nothing replayed, nothing created", async () => {
    const key = randomUUID();
    expect((await post(key)).status).toBe(201);
    const reused = await post(key, alice, { addressId: randomUUID() });
    expect(reused.status).toBe(422);
    expect(reused.body.error.code).toBe("IDEMPOTENCY_KEY_REUSED");
    expect(await db.order.count()).toBe(1);
  });

  it("keys are scoped per customer: two customers may send the same key", async () => {
    const key = randomUUID();
    expect((await post(key)).status).toBe(201);
    const bobs = await post(key, bob); // bob has no saved address in the fake
    expect(bobs.status).toBe(422);
    expect(bobs.body.error.code).toBe("UNKNOWN_ADDRESS");
    expect(bobs.headers["idempotency-replayed"]).toBeUndefined();
    expect(await keyRows()).toHaveLength(2);
  });

  it("a 4xx outcome is an answer and is replayed; a 5xx is not an answer and the retry gets a real attempt", async () => {
    const empty = randomUUID();
    fakes.cart.snapshot = null;
    const firstEmpty = await post(empty);
    expect(firstEmpty.status).toBe(422);
    expect(firstEmpty.body.error.code).toBe("CART_EMPTY");
    fakes.cart.snapshot = fullCart();
    const replayedEmpty = await post(empty);
    expect(replayedEmpty.status).toBe(422);
    expect(replayedEmpty.headers["idempotency-replayed"]).toBe("true");
    expect(replayedEmpty.body).toEqual(firstEmpty.body);

    const down = randomUUID();
    fakes.itemsDown = true;
    expect((await post(down)).status).toBe(503);
    await new Promise((r) => setTimeout(r, 50)); // the release runs after the response is flushed
    expect((await keyRows()).filter((k) => k.key === down)).toHaveLength(0);
    fakes.itemsDown = false;
    const real = await post(down);
    expect(real.status).toBe(201);
    expect(real.headers["idempotency-replayed"]).toBeUndefined();
    expect(await db.order.count()).toBe(1);
  });

  it("concurrent retries with one key create exactly one order; losers are told to retry", async () => {
    const key = randomUUID();
    const results = await Promise.all(Array.from({ length: 6 }, () => post(key)));
    const statuses = results.map((r) => r.status);
    expect(statuses.every((s) => s === 201 || s === 409)).toBe(true);
    expect(statuses.filter((s) => s === 201).length).toBeGreaterThanOrEqual(1);
    for (const r of results.filter((r) => r.status === 409)) {
      expect(r.body.error.code).toBe("IDEMPOTENCY_REQUEST_IN_PROGRESS");
      expect(r.headers["retry-after"]).toBe("1");
    }
    const ids = new Set(results.filter((r) => r.status === 201).map((r) => r.body.data.order.id));
    expect(ids.size).toBe(1);
    expect(await db.order.count()).toBe(1);
  });

  it("an abandoned reservation (crashed attempt) is taken over once the lease has expired", async () => {
    const key = randomUUID();
    await db.idempotencyKey.create({
      data: {
        customerId: alice, key, fingerprint: fingerprint("POST", "/orders", body), leaseToken: randomUUID(),
        updatedAt: new Date(Date.now() - 10_000), expiresAt: new Date(Date.now() + 60_000),
      },
    });
    const res = await post(key);
    expect(res.status).toBe(201);
    const [row] = await keyRows();
    expect(row).toMatchObject({ key, state: "COMPLETED", orderId: res.body.data.order.id });
  });

  it("an attempt that lost its lease to a takeover rolls back instead of committing a second order", async () => {
    const store = new IdempotencyRepository(db, { ttlMs: 60_000, leaseMs: 5_000 });
    const reserved = await store.reserve({ customerId: alice, key: randomUUID(), fingerprint: "f".repeat(64) });
    if (reserved.kind !== "reserved") throw new Error("expected a reservation");
    await db.idempotencyKey.update({ where: { id: reserved.id }, data: { leaseToken: randomUUID() } }); // someone took over

    const orders = new OrderRepository(db);
    const input = {
      customerId: alice, restaurantId: r1, currency: "INR", subtotalMinor: 100, deliveryFeeMinor: 0, totalMinor: 100,
      addressSnapshot: address, items: [{ itemId: dal, name: "Dal", priceMinor: 100, quantity: 1, lineTotalMinor: 100 }],
    };
    await expect(orders.create(input, { keyId: reserved.id, leaseToken: reserved.leaseToken, render: (o) => ({ status: 201, body: { id: o.id } }) }))
      .rejects.toMatchObject({ code: "IDEMPOTENCY_LEASE_LOST" });
    expect(await db.order.count()).toBe(0);
  });

  it("expired keys are ignored by checkout and removed by the sweep", async () => {
    const key = randomUUID();
    await db.idempotencyKey.create({
      data: {
        customerId: alice, key, fingerprint: "0".repeat(64), state: "COMPLETED", leaseToken: randomUUID(),
        responseStatus: 418, responseBody: { stale: true }, expiresAt: new Date(Date.now() - 1_000),
      },
    });
    const res = await post(key); // different fingerprint AND completed, but expired: treated as new
    expect(res.status).toBe(201);
    expect(res.headers["idempotency-replayed"]).toBeUndefined();

    await db.idempotencyKey.create({
      data: { customerId: bob, key: randomUUID(), fingerprint: "0".repeat(64), leaseToken: randomUUID(), expiresAt: new Date(Date.now() - 1_000) },
    });
    const store = new IdempotencyRepository(db, { ttlMs: 60_000, leaseMs: 5_000 });
    expect(await store.sweepExpired()).toBe(1);
    expect(await keyRows()).toHaveLength(1);
  });
});

describe("ETag / If-Match on orders (5.3 optimistic locking over HTTP)", () => {
  const place = async () => {
    const res = await request(app).post("/orders").set(idem()).set(as(alice)).send({ addressId: home });
    expect(res.status).toBe(201);
    expect(res.headers["etag"]).toBe('"0"');
    return res.body.data.order.id as string;
  };

  it("GET returns the version as a strong ETag; a matching If-Match cancels and returns the new one", async () => {
    const id = await place();
    const got = await request(app).get(`/orders/${id}`).set(as(alice));
    expect(got.headers["etag"]).toBe('"0"');
    expect(got.body.data.order.version).toBe(0);

    const cancelled = await request(app).post(`/orders/${id}/cancel`).set(as(alice)).set("If-Match", got.headers["etag"]!).send({});
    expect(cancelled.status).toBe(200);
    expect(cancelled.headers["etag"]).toBe('"1"');
    expect(cancelled.body.data.order).toMatchObject({ status: "CANCELLED", version: 1 });
  });

  it("a stale If-Match is 412 before any decision; garbage is 400; * matches anything; no header means no precondition", async () => {
    const id = await place();
    const stale = await request(app).post(`/orders/${id}/cancel`).set(as(alice)).set("If-Match", '"7"').send({});
    expect(stale.status).toBe(412);
    expect(stale.body.error).toMatchObject({ code: "PRECONDITION_FAILED", details: { currentVersion: 0 } });
    expect((await request(app).get(`/orders/${id}`).set(as(alice))).body.data.order.status).toBe("CREATED");

    const garbage = await request(app).post(`/orders/${id}/cancel`).set(as(alice)).set("If-Match", "v0").send({});
    expect(garbage.status).toBe(400);
    expect(garbage.body.error.code).toBe("INVALID_IF_MATCH");

    const weakList = await request(app).post(`/orders/${id}/cancel`).set(as(alice)).set("If-Match", 'W/"3", "0"').send({});
    expect(weakList.status).toBe(200);

    const other = await place();
    expect((await request(app).post(`/orders/${other}/cancel`).set(as(alice)).set("If-Match", "*").send({})).status).toBe(200);
    const third = await place();
    expect((await request(app).post(`/orders/${third}/cancel`).set(as(alice)).send({})).status).toBe(200);
  });
});

describe("internal order endpoints for payment-service (5.4)", () => {
  const paymentId = "0193e9c0-0000-7000-8000-0000000000e1";
  const otherPayment = "0193e9c0-0000-7000-8000-0000000000e2";
  const place = async () => {
    const res = await request(app).post("/orders").set(idem()).set(as(alice)).send({ addressId: home });
    expect(res.status).toBe(201);
    return res.body.data.order.id as string;
  };
  const report = (id: string, status: string, pid = paymentId) => request(app).post(`/internal/orders/${id}/payment`).send({ paymentId: pid, status });

  it("GET /internal/orders/:id is the charging view: no identity needed, no address, 404 for unknown", async () => {
    const id = await place();
    const res = await request(app).get(`/internal/orders/${id}`);
    expect(res.status).toBe(200);
    expect(res.body.data.order).toEqual({ id, customerId: alice, restaurantId: r1, status: "CREATED", currency: "INR", totalMinor: 28700, paymentId: null, version: 0 });
    expect(res.headers["cache-control"]).toBe("no-store");
    expect((await request(app).get(`/internal/orders/${randomUUID()}`)).status).toBe(404);
  });

  it("PENDING then SUCCEEDED walk the order to PAID as SYSTEM, attaching the payment id and two history rows", async () => {
    const id = await place();
    const pending = await report(id, "PENDING");
    expect(pending.status).toBe(200);
    expect(pending.body.data.order).toMatchObject({ status: "PAYMENT_PENDING", paymentId, version: 1 });

    const paid = await report(id, "SUCCEEDED");
    expect(paid.body.data.order).toMatchObject({ status: "PAID", paymentId, version: 2 });
    const full = (await request(app).get(`/orders/${id}`).set(as(alice))).body.data.order;
    expect(full.history.map((h: { from: string | null; to: string; actorRole: string; actorId: string | null; reason: string }) => [h.from, h.to, h.actorRole, h.actorId, h.reason])).toEqual([
      [null, "CREATED", "CUSTOMER", alice, "checkout"],
      ["CREATED", "PAYMENT_PENDING", "SYSTEM", null, "payment pending"],
      ["PAYMENT_PENDING", "PAID", "SYSTEM", null, "payment succeeded"],
    ]);
    expect((await request(app).get(`/orders/${id}`).set(as(alice))).headers["etag"]).toBe('"2"');
  });

  it("is idempotent by state: repeating a report changes nothing and answers the same; FAILED is terminal", async () => {
    const id = await place();
    await report(id, "PENDING");
    const again = await report(id, "PENDING");
    expect(again.status).toBe(200);
    expect(again.body.data.order).toMatchObject({ status: "PAYMENT_PENDING", version: 1 });

    expect((await report(id, "FAILED")).body.data.order).toMatchObject({ status: "PAYMENT_FAILED", version: 2 });
    expect((await report(id, "FAILED")).body.data.order).toMatchObject({ status: "PAYMENT_FAILED", version: 2 });
    expect((await report(id, "PENDING")).body.data.order.version).toBe(2); // a late "pending" is absorbed: the id was attached long ago
    expect((await request(app).get(`/orders/${id}`).set(as(alice))).body.data.order.history).toHaveLength(3);
  });

  it("refuses a second payment id, a contradicting report, and a report on an order that never went pending", async () => {
    const id = await place();
    await report(id, "PENDING");
    const mismatch = await report(id, "SUCCEEDED", otherPayment);
    expect(mismatch.status).toBe(409);
    expect(mismatch.body.error).toMatchObject({ code: "PAYMENT_MISMATCH", details: { orderId: id, paymentId } });

    await report(id, "SUCCEEDED");
    const contradiction = await report(id, "FAILED");
    expect(contradiction.status).toBe(409);
    expect(contradiction.body.error).toMatchObject({ code: "INVALID_STATUS_TRANSITION", details: { from: "PAID", to: "PAYMENT_FAILED" } });

    const fresh = await place();
    const skipped = await report(fresh, "SUCCEEDED");
    expect(skipped.status).toBe(409);
    expect(skipped.body.error.details).toEqual({ from: "CREATED", to: "PAID" });
    expect((await request(app).post(`/internal/orders/${fresh}/payment`).send({ paymentId, status: "PAID" })).status).toBe(400);
  });

  it("money arriving after the customer cancelled is a 409, not a silent success; the order waits in REFUND_PENDING (5.6)", async () => {
    fakes.payments.mode = "unsettled"; // the PSP is still deciding when the customer cancels
    const id = await place();
    await report(id, "PENDING");
    const cancelled = await request(app).post(`/orders/${id}/cancel`).set(as(alice)).send({});
    expect(cancelled.status).toBe(200);
    expect(cancelled.body.data.order.status).toBe("REFUND_PENDING");
    const late = await report(id, "SUCCEEDED");
    expect(late.status).toBe(409);
    expect(late.body.error.details).toEqual({ from: "REFUND_PENDING", to: "PAID" });
    expect((await request(app).get(`/orders/${id}`).set(as(alice))).body.data.order).toMatchObject({ status: "REFUND_PENDING", paymentId });
  });
});

describe("restaurant owner: queue, accept, reject, acceptance timeout (5.5)", () => {
  const carol = "0193e9c0-0000-7000-8000-00000000000c";
  const owner = as(bob, "RESTAURANT_OWNER");
  const paymentOf = (id: string) => `0193e9c0-0000-7000-8000-${id.slice(-12)}`;
  const place = async () => (await request(app).post("/orders").set(idem()).set(as(alice)).send({ addressId: home })).body.data.order.id as string;
  const paid = async () => {
    const id = await place();
    for (const status of ["PENDING", "SUCCEEDED"]) await request(app).post(`/internal/orders/${id}/payment`).send({ paymentId: paymentOf(id), status });
    return id;
  };
  const ids = (res: { body: { data: { orders: Array<{ id: string }> } } }) => res.body.data.orders.map((o) => o.id);

  it("the queue is the owner's, oldest first, one status at a time, keyset paged", async () => {
    const first = await paid();
    const second = await paid();
    const created = await place();
    const queue = await request(app).get(`/orders/restaurant/${r1}`).set(owner);
    expect(queue.status).toBe(200);
    expect(ids(queue)).toEqual([first, second]);
    expect(queue.body.data.orders[0]).toMatchObject({ status: "PAID", itemCount: 2, totalMinor: 28700 });
    expect(ids(await request(app).get(`/orders/restaurant/${r1}`).query({ status: "CREATED" }).set(owner))).toEqual([created]);
    const page1 = await request(app).get(`/orders/restaurant/${r1}`).query({ limit: 1 }).set(owner);
    expect(ids(page1)).toEqual([first]);
    expect(ids(await request(app).get(`/orders/restaurant/${r1}`).query({ limit: 1, cursor: page1.body.meta.nextCursor }).set(owner))).toEqual([second]);
    expect(ids(await request(app).get(`/orders/restaurant/${r2}`).set(owner))).toEqual([]); // bob owns r2 too; nothing there

    expect((await request(app).get(`/orders/restaurant/${r1}`).set(as(alice))).status).toBe(403);
    const stranger = await request(app).get(`/orders/restaurant/${r1}`).set(as(carol, "RESTAURANT_OWNER"));
    expect(stranger.status).toBe(404);
    expect(stranger.body.error.code).toBe("RESTAURANT_NOT_FOUND");
  });

  it("an owner reads orders of their restaurant only", async () => {
    const id = await paid();
    expect((await request(app).get(`/orders/${id}`).set(owner)).status).toBe(200);
    expect((await request(app).get(`/orders/${id}`).set(as(carol, "RESTAURANT_OWNER"))).status).toBe(404);
  });

  it("accept and reject move a PAID order once, as the owner, with ETag / If-Match; others are 403 or 404", async () => {
    const id = await paid();
    const got = await request(app).get(`/orders/${id}`).set(owner);
    expect(got.headers["etag"]).toBe('"2"');
    expect((await request(app).post(`/orders/${id}/accept`).set(as(alice)).send({})).status).toBe(403);
    expect((await request(app).post(`/orders/${id}/accept`).set(as(carol, "RESTAURANT_OWNER")).send({})).status).toBe(404);
    const stale = await request(app).post(`/orders/${id}/accept`).set(owner).set("If-Match", '"0"').send({});
    expect(stale.status).toBe(412);

    const accepted = await request(app).post(`/orders/${id}/accept`).set(owner).set("If-Match", got.headers["etag"]!).send({});
    expect(accepted.status).toBe(200);
    expect(accepted.headers["etag"]).toBe('"3"');
    expect(accepted.body.data.order).toMatchObject({ status: "ACCEPTED", version: 3 });
    expect(accepted.body.data.order.history.at(-1)).toMatchObject({ from: "PAID", to: "ACCEPTED", actorId: bob, actorRole: "RESTAURANT_OWNER", reason: "accepted by restaurant" });
    const again = await request(app).post(`/orders/${id}/reject`).set(owner).send({ reason: "too late" });
    expect(again.status).toBe(409);
    expect(again.body.error).toMatchObject({ code: "INVALID_STATUS_TRANSITION", details: { from: "ACCEPTED", to: "REJECTED" } });

    const other = await paid();
    const rejected = await request(app).post(`/orders/${other}/reject`).set(owner).send({ reason: "out of paneer" });
    expect(rejected.body.data.order).toMatchObject({ status: "REFUNDED" }); // the rejection, then its compensation (5.6)
    expect(rejected.body.data.order.history.at(-3)).toMatchObject({ to: "REJECTED", actorId: bob, reason: "out of paneer" });
    const unpaid = await place();
    expect((await request(app).post(`/orders/${unpaid}/accept`).set(owner).send({})).body.error.details).toEqual({ from: "CREATED", to: "ACCEPTED" });
    expect((await request(app).post(`/orders/${other}/accept`).set(owner).send({ reason: "" })).status).toBe(400);
  });

  it("the acceptance timeout rejects PAID orders nobody decided on, as SYSTEM, and leaves the rest alone", async () => {
    const forgotten = await paid();
    const fresh = await paid();
    const acceptedLate = await paid();
    await request(app).post(`/orders/${acceptedLate}/accept`).set(owner).send({});
    const long = new Date(Date.now() - 20 * 60_000);
    await db.order.update({ where: { id: forgotten }, data: { updatedAt: long } });
    await db.order.update({ where: { id: acceptedLate }, data: { updatedAt: long } });

    const service = new OrderService(new OrderRepository(db), clients, { deliveryFeeMinor: 3000 }, logger);
    expect(await service.rejectUnaccepted(new Date(Date.now() - 10 * 60_000))).toBe(1);
    const after = (await request(app).get(`/orders/${forgotten}`).set(as(alice))).body.data.order;
    expect(after.status).toBe("REFUNDED"); // rejected, then refunded in the same sweep (5.6)
    expect(after.history.at(-3)).toMatchObject({ from: "PAID", to: "REJECTED", actorRole: "SYSTEM", actorId: null, reason: "not accepted within the acceptance window" });
    expect((await request(app).get(`/orders/${fresh}`).set(as(alice))).body.data.order.status).toBe("PAID");
    expect((await request(app).get(`/orders/${acceptedLate}`).set(as(alice))).body.data.order.status).toBe("ACCEPTED");
    expect(await service.rejectUnaccepted(new Date(Date.now() - 10 * 60_000))).toBe(0); // nothing left to reject
  });
});

describe("compensation: the refund after a reject or a cancel (5.6)", () => {
  const owner = as(bob, "RESTAURANT_OWNER");
  const paymentOf = (id: string) => `0193e9c0-0000-7000-8000-${id.slice(-12)}`;
  const place = async () => (await request(app).post("/orders").set(idem()).set(as(alice)).send({ addressId: home })).body.data.order.id as string;
  const paid = async () => {
    const id = await place();
    for (const status of ["PENDING", "SUCCEEDED"]) await request(app).post(`/internal/orders/${id}/payment`).send({ paymentId: paymentOf(id), status });
    return id;
  };
  const read = async (id: string) => (await request(app).get(`/orders/${id}`).set(as(alice))).body.data.order;
  const trail = (order: { history: Array<{ from: string | null; to: string; actorRole: string; reason: string }> }) => order.history.map((h) => `${h.to}:${h.actorRole}`);
  const service = () => new OrderService(new OrderRepository(db), clients, { deliveryFeeMinor: 3000 }, logger);

  it("a rejected PAID order is refunded in the same request: REJECTED -> REFUND_PENDING -> REFUNDED, all by SYSTEM, one refund asked", async () => {
    const id = await paid();
    const res = await request(app).post(`/orders/${id}/reject`).set(owner).send({ reason: "kitchen closed" });
    expect(res.status).toBe(200);
    expect(res.body.data.order).toMatchObject({ status: "REFUNDED", version: 5 });
    expect(res.headers["etag"]).toBe('"5"');
    expect(trail(res.body.data.order)).toEqual(["CREATED:CUSTOMER", "PAYMENT_PENDING:SYSTEM", "PAID:SYSTEM", "REJECTED:RESTAURANT_OWNER", "REFUND_PENDING:SYSTEM", "REFUNDED:SYSTEM"]);
    expect(res.body.data.order.history.at(-1).reason).toBe(`refunded 28700 INR (re_fake_${paymentOf(id).slice(-6)})`);
    expect(fakes.payments.calls).toEqual([paymentOf(id)]);
    // Nothing left for the sweep, and compensate() on a REFUNDED order is a no-op.
    expect(await service().settleRefunds()).toEqual({ refunded: 0, pending: 0 });
    expect((await service().compensate(id, { requestId: "t" })).version).toBe(5);
    expect(fakes.payments.calls).toHaveLength(1);
  });

  it("a customer cancelling after payment is refunded; cancelling before any payment is just CANCELLED", async () => {
    const afterPay = await paid();
    await request(app).post(`/orders/${afterPay}/accept`).set(owner).send({});
    const cancelled = await request(app).post(`/orders/${afterPay}/cancel`).set(as(alice)).send({ reason: "changed my mind" });
    expect(cancelled.body.data.order.status).toBe("REFUNDED");
    expect(trail(cancelled.body.data.order).slice(-3)).toEqual(["CANCELLED:CUSTOMER", "REFUND_PENDING:SYSTEM", "REFUNDED:SYSTEM"]);

    const beforePay = await place();
    const plain = await request(app).post(`/orders/${beforePay}/cancel`).set(as(alice)).send({});
    expect(plain.body.data.order).toMatchObject({ status: "CANCELLED", paymentId: null, version: 1 });
    expect(fakes.payments.calls).toEqual([paymentOf(afterPay)]);
  });

  it("payment-service down: the order waits in REFUND_PENDING with the intent on record; the sweep finishes it later", async () => {
    fakes.payments.mode = "down";
    const id = await paid();
    const res = await request(app).post(`/orders/${id}/reject`).set(owner).send({});
    expect(res.status).toBe(200); // the owner's decision never fails because of the PSP side
    expect(res.body.data.order.status).toBe("REFUND_PENDING");
    expect(await service().settleRefunds()).toEqual({ refunded: 0, pending: 1 });
    expect((await read(id)).status).toBe("REFUND_PENDING");

    fakes.payments.mode = "REFUNDED";
    expect(await service().settleRefunds()).toEqual({ refunded: 1, pending: 0 });
    const after = await read(id);
    expect(after).toMatchObject({ status: "REFUNDED", version: 5 });
    expect(trail(after).slice(-2)).toEqual(["REFUND_PENDING:SYSTEM", "REFUNDED:SYSTEM"]);
    expect(fakes.payments.calls).toEqual([paymentOf(id), paymentOf(id), paymentOf(id)]); // inline, sweep (down), sweep (ok)
  });

  it("an unsettled payment is asked again until it settles; a charge that never succeeded closes as 'nothing to refund'", async () => {
    fakes.payments.mode = "unsettled";
    const id = await place();
    await request(app).post(`/internal/orders/${id}/payment`).send({ paymentId: paymentOf(id), status: "PENDING" });
    const cancelled = await request(app).post(`/orders/${id}/cancel`).set(as(alice)).send({});
    expect(cancelled.body.data.order.status).toBe("REFUND_PENDING");
    expect(await service().settleRefunds()).toEqual({ refunded: 0, pending: 1 });

    fakes.payments.mode = "FAILED"; // the PSP declined after all: no money ever moved
    expect(await service().settleRefunds()).toEqual({ refunded: 1, pending: 0 });
    const after = await read(id);
    expect(after.status).toBe("REFUNDED");
    expect(after.history.at(-1).reason).toBe("nothing to refund: the charge never succeeded");
  });

  it("the sweep also picks up a rejection whose intent was never recorded (crash between the two writes, or a pre-5.6 row)", async () => {
    const id = await paid();
    // Simulate 5.5-era data: REJECTED with a payment attached and no REFUND_PENDING row.
    await db.order.update({ where: { id }, data: { status: "REJECTED", version: { increment: 1 } } });
    expect(await service().settleRefunds()).toEqual({ refunded: 1, pending: 0 });
    const after = await read(id);
    expect(after.status).toBe("REFUNDED");
    expect(trail(after).slice(-2)).toEqual(["REFUND_PENDING:SYSTEM", "REFUNDED:SYSTEM"]);
  });
});
