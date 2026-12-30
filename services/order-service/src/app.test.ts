import { randomUUID } from "node:crypto";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createLogger } from "@foodflow/logger";
import { fingerprint, ServiceUnavailableError } from "@foodflow/common";
import { createEvent, type EventData, type EventType, type FoodFlowEvent } from "@foodflow/event-contracts";
import { type EventPublisher, OutboxRelay, type PublishReceipt } from "@foodflow/kafka";
import { createApp } from "./app.js";
import { PrismaInbox } from "./events/inbox.js";
import { PrismaOutboxStore } from "./events/outbox.js";
import { applyPaymentEvent } from "./events/payment-consumer.js";
import { IdempotencyRepository } from "./idempotency/idempotency-repository.js";
import { OrderRepository } from "./orders/order-repository.js";
import { OrderService } from "./orders/order-service.js";
import { createDb } from "./db.js";
import type { AddressClient, AddressSnapshot, CartClient, CartSnapshot, ItemClient, ItemSummary, RestaurantClient, RestaurantSummary } from "./dependencies/clients.js";

// HTTP-level test: real app, real order_test_db (orders AND the outbox table),
// FAKES for the four upstreams and for the broker: payment events are fed
// straight to the consumer's handler, and what the service wrote to the outbox
// is published by a real OutboxRelay into an in-memory recorder when a test
// calls drained(). Nothing here talks to Kafka.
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
};
const address: AddressSnapshot = { id: home, label: "Home", line1: "12 Lake View", line2: null, city: "Pune", postalCode: "411001", country: "IN", latitude: null, longitude: null };

const cart: CartClient = {
  async get() { return fakes.cart.snapshot ?? { restaurantId: null, currency: null, lines: [] }; },
  async clear(userId) { if (fakes.cart.clearFails) throw new ServiceUnavailableError("cart-service"); fakes.cart.cleared.push(userId); },
};
const addresses: AddressClient = { async find(userId, id) { return userId === alice && id === home ? address : null; } };
const restaurants: RestaurantClient = { async find(id) { return fakes.restaurants[id as keyof typeof fakes.restaurants] ?? null; } };
const items: ItemClient = { async find(id) { if (fakes.itemsDown) throw new ServiceUnavailableError("menu-service"); return fakes.items[id] ?? null; } };
class FakeBus implements EventPublisher {
  published: FoodFlowEvent[] = [];
  down = false;
  async publish(event: FoodFlowEvent): Promise<PublishReceipt> {
    if (this.down) throw new Error("broker unreachable");
    this.published.push(event);
    return { topic: "fake", partition: 0, offset: String(this.published.length - 1) };
  }
  types(): string[] {
    return this.published.map((e) => e.type);
  }
  /** Events of one type, in order. */
  of<T extends EventType>(type: T): Array<EventData<T>> {
    return this.published.filter((e) => e.type === type).map((e) => e.data as EventData<T>);
  }
}
const bus = new FakeBus();
const clients = { cart, addresses, restaurants, items };
const service = () => new OrderService(new OrderRepository(db), clients, { deliveryFeeMinor: 3000 }, logger);
/** The real relay over the real outbox table, publishing into the recorder. Never started: tests tick it by hand. */
const relay = new OutboxRelay({ store: new PrismaOutboxStore(db), publisher: bus, logger });
/** One relay tick, then the recorder: "everything committed so far has been published" (unless the broker is down). */
const drained = async () => {
  await relay.runOnce();
  return bus;
};
const unpublished = () => db.outboxEvent.count({ where: { publishedAt: null } });

/** The real inbox over the real processed_events table (6.6). */
const inbox = new PrismaInbox(db);
/** Deliver one event object to the consumer; deliver it again to redeliver (same id). */
const deliver = (event: FoodFlowEvent) => applyPaymentEvent(event, { service: service(), inbox, logger });
/** Feed a payment event to the consumer exactly as Kafka would (a fresh id each time). */
const heard = <T extends EventType>(type: T, data: EventData<T>) => deliver(createEvent(type, { source: "payment-service", data }));
const paymentOf = (orderId: string) => `0193e9c0-0000-7000-8000-${orderId.slice(-12)}`;
const paymentRef = (orderId: string, paymentId = paymentOf(orderId)) => ({ paymentId, orderId, customerId: alice, amountMinor: 28700, currency: "INR", provider: "mock" });
/** payment-service's two announcements for a successful charge. */
const paidByEvents = async (orderId: string) => {
  await heard("payment.initiated", paymentRef(orderId));
  await heard("payment.succeeded", { ...paymentRef(orderId), providerRef: `ch_fake_${orderId.slice(-6)}` });
};
const refundedByEvent = (orderId: string) => heard("payment.refunded", { ...paymentRef(orderId), providerRef: "ch_fake", refundRef: `re_fake_${paymentOf(orderId).slice(-6)}` });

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
  await db.outboxEvent.deleteMany();
  await db.processedEvent.deleteMany();
  fakes.cart = { snapshot: fullCart(), cleared: [], clearFails: false };
  fakes.itemsDown = false;
  bus.published = [];
  bus.down = false;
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
    // The fact, after the commit: everything payment-service needs to charge, keyed by the order.
    expect((await drained()).types()).toEqual(["order.created"]);
    expect((await drained()).published[0]).toMatchObject({ key: order.id, source: "order-service" });
    expect((await drained()).of("order.created")[0]).toMatchObject({ orderId: order.id, customerId: alice, restaurantId: r1, totalMinor: 28700, subtotalMinor: 25700, deliveryFeeMinor: 3000, currency: "INR" });
    expect((await drained()).of("order.created")[0]?.items.map((i) => [i.name, i.quantity, i.lineTotalMinor])).toEqual([["Dal", 2, 19800], ["Rice", 1, 5900]]);
  });

  it("a broker that is down does not touch checkout: the order and its fact are committed together; the relay publishes the fact once the broker is back (6.5)", async () => {
    bus.down = true;
    const res = await request(app).post("/orders").set(idem()).set(as(alice)).send({ addressId: home });
    expect(res.status).toBe(201);
    expect(await db.order.count()).toBe(1);
    expect((await drained()).published).toEqual([]); // the relay tried and failed; the row stays
    expect(await unpublished()).toBe(1);
    const row = await db.outboxEvent.findFirstOrThrow();
    expect(row).toMatchObject({ type: "order.created", key: res.body.data.order.id, topic: "foodflow.orders", publishedAt: null });

    bus.down = false;
    expect((await drained()).types()).toEqual(["order.created"]);
    expect(bus.published[0]?.id).toBe(row.eventId); // the id was fixed at write time: a republish is a duplicate, never a new event
    expect(await unpublished()).toBe(0);
  });

  it("a checkout that rolls back leaves no fact behind: the outbox row is part of the transaction", async () => {
    // Make the idempotency completion fail inside the transaction: a stale lease token.
    const repo = new OrderRepository(db);
    await expect(
      repo.create(
        { customerId: alice, restaurantId: r1, currency: "INR", subtotalMinor: 1, deliveryFeeMinor: 0, totalMinor: 1, addressSnapshot: address, items: [] },
        { keyId: randomUUID(), leaseToken: randomUUID(), render: () => ({ status: 201, body: {} }) },
        (o) => [createEvent("order.created", { source: "test", data: { orderId: o.id, customerId: alice, restaurantId: r1, currency: "INR", subtotalMinor: 1, deliveryFeeMinor: 0, totalMinor: 1, items: [] } })],
      ),
    ).rejects.toMatchObject({ code: "IDEMPOTENCY_LEASE_LOST" });
    expect(await db.order.count()).toBe(0);
    expect(await db.outboxEvent.count()).toBe(0);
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
    expect((await drained()).types()).toEqual(["order.created", "order.cancelled"]);
    expect((await drained()).of("order.cancelled")[0]).toMatchObject({ orderId: id, paymentId: null, actor: "CUSTOMER", reason: "changed my mind" });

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

describe("payment events from payment-service (5.4 over HTTP, events since 6.3)", () => {
  const place = async () => {
    const res = await request(app).post("/orders").set(idem()).set(as(alice)).send({ addressId: home });
    expect(res.status).toBe(201);
    return res.body.data.order.id as string;
  };
  const read = async (id: string) => (await request(app).get(`/orders/${id}`).set(as(alice))).body.data.order;
  const history = (order: { history: Array<{ from: string | null; to: string; actorRole: string; actorId: string | null; reason: string }> }) =>
    order.history.map((h) => [h.from, h.to, h.actorRole, h.actorId, h.reason]);

  it("initiated then succeeded walk the order to PAID as SYSTEM, attaching the payment id, two history rows, and order.paid goes out", async () => {
    const id = await place();
    await heard("payment.initiated", paymentRef(id));
    expect(await read(id)).toMatchObject({ status: "PAYMENT_PENDING", paymentId: paymentOf(id), version: 1 });

    await heard("payment.succeeded", { ...paymentRef(id), providerRef: "ch_fake_1" });
    const paid = await read(id);
    expect(paid).toMatchObject({ status: "PAID", paymentId: paymentOf(id), version: 2 });
    expect(history(paid)).toEqual([
      [null, "CREATED", "CUSTOMER", alice, "checkout"],
      ["CREATED", "PAYMENT_PENDING", "SYSTEM", null, "payment pending"],
      ["PAYMENT_PENDING", "PAID", "SYSTEM", null, "payment succeeded"],
    ]);
    expect((await request(app).get(`/orders/${id}`).set(as(alice))).headers["etag"]).toBe('"2"');
    expect((await drained()).types()).toEqual(["order.created", "order.paid"]);
    expect((await drained()).of("order.paid")[0]).toMatchObject({ orderId: id, paymentId: paymentOf(id), totalMinor: 28700, currency: "INR" });
  });

  it("is idempotent by state: a redelivered event changes nothing and publishes nothing; FAILED is terminal", async () => {
    const id = await place();
    await heard("payment.initiated", paymentRef(id));
    await heard("payment.initiated", paymentRef(id));
    expect(await read(id)).toMatchObject({ status: "PAYMENT_PENDING", version: 1 });

    await heard("payment.failed", { ...paymentRef(id), failureCode: "insufficient_funds" });
    expect(await read(id)).toMatchObject({ status: "PAYMENT_FAILED", version: 2 });
    await heard("payment.failed", { ...paymentRef(id), failureCode: "insufficient_funds" });
    await heard("payment.initiated", paymentRef(id)); // a late "initiated" is absorbed: the id was attached long ago
    const after = await read(id);
    expect(after.version).toBe(2);
    expect(after.history).toHaveLength(3);
    expect((await drained()).types()).toEqual(["order.created", "order.payment_failed"]);
    expect((await drained()).of("order.payment_failed")[0]).toMatchObject({ orderId: id, paymentId: paymentOf(id), failureCode: "insufficient_funds" });
  });

  it("a second payment id, a contradicting report and an unknown order are logged and dropped, never retried; a lost 'initiated' is healed", async () => {
    const id = await place();
    await heard("payment.initiated", paymentRef(id));
    await heard("payment.succeeded", { ...paymentRef(id, "0193e9c0-0000-7000-8000-0000000000e2"), providerRef: "ch_other" });
    expect(await read(id)).toMatchObject({ status: "PAYMENT_PENDING", paymentId: paymentOf(id) });

    await heard("payment.succeeded", { ...paymentRef(id), providerRef: "ch_fake" });
    await heard("payment.failed", { ...paymentRef(id), failureCode: "late" }); // PAID cannot fail: dropped
    expect(await read(id)).toMatchObject({ status: "PAID", version: 2 });

    await heard("payment.succeeded", { ...paymentRef(randomUUID()), providerRef: "ch_ghost" }); // no such order: dropped, no throw

    const fresh = await place(); // succeeded without initiated: attach, then apply
    await heard("payment.succeeded", { ...paymentRef(fresh), providerRef: "ch_fake" });
    const healed = await read(fresh);
    expect(healed).toMatchObject({ status: "PAID", paymentId: paymentOf(fresh), version: 2 });
    expect(healed.history.map((h: { to: string }) => h.to)).toEqual(["CREATED", "PAYMENT_PENDING", "PAID"]);
  });

  it("money arriving after the customer cancelled opens a refund: REFUND_PENDING with the payment attached, and the cancellation republished with it", async () => {
    const id = await place();
    await heard("payment.initiated", paymentRef(id));
    const cancelled = await request(app).post(`/orders/${id}/cancel`).set(as(alice)).send({});
    expect(cancelled.status).toBe(200);
    expect(cancelled.body.data.order.status).toBe("REFUND_PENDING"); // the PSP may still take the money: the intent is written now
    expect((await drained()).of("order.cancelled").at(-1)).toMatchObject({ orderId: id, paymentId: paymentOf(id), actor: "CUSTOMER" });
    (await drained()).published = [];

    await heard("payment.succeeded", { ...paymentRef(id), providerRef: "ch_fake" }); // the money did arrive
    expect(await read(id)).toMatchObject({ status: "REFUND_PENDING", paymentId: paymentOf(id) });
    expect((await drained()).types()).toEqual(["order.cancelled"]); // asked again, now that the charge has settled: payment-service refunds on hearing it
    expect((await drained()).of("order.cancelled")[0]?.paymentId).toBe(paymentOf(id));

    // The race where the id was never attached (cancel before initiated was heard): attached by the late success.
    const other = await place();
    await request(app).post(`/orders/${other}/cancel`).set(as(alice)).send({});
    (await drained()).published = [];
    await heard("payment.succeeded", { ...paymentRef(other), providerRef: "ch_fake" });
    const after = await read(other);
    expect(after).toMatchObject({ status: "REFUND_PENDING", paymentId: paymentOf(other) });
    expect(after.history.at(-1)).toMatchObject({ from: "CANCELLED", to: "REFUND_PENDING", actorRole: "SYSTEM" });
    expect((await drained()).of("order.cancelled")[0]).toMatchObject({ orderId: other, paymentId: paymentOf(other), actor: "CUSTOMER", reason: "cancelled by customer" });
  });
});

describe("restaurant owner: queue, accept, reject, acceptance timeout (5.5)", () => {
  const carol = "0193e9c0-0000-7000-8000-00000000000c";
  const owner = as(bob, "RESTAURANT_OWNER");
  const place = async () => (await request(app).post("/orders").set(idem()).set(as(alice)).send({ addressId: home })).body.data.order.id as string;
  const paid = async () => {
    const id = await place();
    await paidByEvents(id);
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
    expect((await drained()).of("order.accepted")).toEqual([{ orderId: id, customerId: alice, restaurantId: r1, actor: "RESTAURANT_OWNER" }]);
    const again = await request(app).post(`/orders/${id}/reject`).set(owner).send({ reason: "too late" });
    expect(again.status).toBe(409);
    expect(again.body.error).toMatchObject({ code: "INVALID_STATUS_TRANSITION", details: { from: "ACCEPTED", to: "REJECTED" } });

    const other = await paid();
    const rejected = await request(app).post(`/orders/${other}/reject`).set(owner).send({ reason: "out of paneer" });
    expect(rejected.body.data.order).toMatchObject({ status: "REFUND_PENDING" }); // the rejection, then the refund's intent (5.6); the outcome arrives by event
    expect(rejected.body.data.order.history.at(-2)).toMatchObject({ to: "REJECTED", actorId: bob, reason: "out of paneer" });
    expect((await drained()).of("order.rejected")).toEqual([{ orderId: other, customerId: alice, restaurantId: r1, paymentId: paymentOf(other), actor: "RESTAURANT_OWNER", reason: "out of paneer" }]);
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

    const sweeper = service();
    expect(await sweeper.rejectUnaccepted(new Date(Date.now() - 10 * 60_000))).toBe(1);
    const after = (await request(app).get(`/orders/${forgotten}`).set(as(alice))).body.data.order;
    expect(after.status).toBe("REFUND_PENDING"); // rejected, and the refund asked for, in the same sweep (5.6)
    expect(after.history.at(-2)).toMatchObject({ from: "PAID", to: "REJECTED", actorRole: "SYSTEM", actorId: null, reason: "not accepted within the acceptance window" });
    expect((await drained()).of("order.rejected")).toEqual([{ orderId: forgotten, customerId: alice, restaurantId: r1, paymentId: paymentOf(forgotten), actor: "SYSTEM", reason: "not accepted within the acceptance window" }]);
    expect((await request(app).get(`/orders/${fresh}`).set(as(alice))).body.data.order.status).toBe("PAID");
    expect((await request(app).get(`/orders/${acceptedLate}`).set(as(alice))).body.data.order.status).toBe("ACCEPTED");
    expect(await sweeper.rejectUnaccepted(new Date(Date.now() - 10 * 60_000))).toBe(0); // nothing left to reject
  });
});

describe("compensation: the refund after a reject or a cancel (5.6, by event since 6.3, atomic since 6.5)", () => {
  const owner = as(bob, "RESTAURANT_OWNER");
  const place = async () => (await request(app).post("/orders").set(idem()).set(as(alice)).send({ addressId: home })).body.data.order.id as string;
  const paid = async () => {
    const id = await place();
    await paidByEvents(id);
    return id;
  };
  const read = async (id: string) => (await request(app).get(`/orders/${id}`).set(as(alice))).body.data.order;
  const trail = (order: { history: Array<{ from: string | null; to: string; actorRole: string; reason: string }> }) => order.history.map((h) => `${h.to}:${h.actorRole}`);

  it("reject: decision, intent and the fact are one transaction; payment.refunded closes it as REFUNDED and order.refunded goes out", async () => {
    const id = await paid();
    (await drained()).published = [];
    const res = await request(app).post(`/orders/${id}/reject`).set(owner).send({ reason: "kitchen closed" });
    expect(res.status).toBe(200);
    expect(res.body.data.order).toMatchObject({ status: "REFUND_PENDING", version: 4 });
    expect(res.headers["etag"]).toBe('"4"');
    expect(trail(res.body.data.order)).toEqual(["CREATED:CUSTOMER", "PAYMENT_PENDING:SYSTEM", "PAID:SYSTEM", "REJECTED:RESTAURANT_OWNER", "REFUND_PENDING:SYSTEM"]);
    expect(await unpublished()).toBe(1); // written with the decision, not yet out
    expect((await drained()).types()).toEqual(["order.rejected"]);
    expect(bus.of("order.rejected")[0]).toMatchObject({ orderId: id, paymentId: paymentOf(id), actor: "RESTAURANT_OWNER", reason: "kitchen closed" });

    await refundedByEvent(id);
    const after = await read(id);
    expect(after).toMatchObject({ status: "REFUNDED", version: 5 });
    expect(after.history.at(-1).reason).toBe(`refunded 28700 INR (re_fake_${paymentOf(id).slice(-6)})`);
    expect((await drained()).types()).toEqual(["order.rejected", "order.refunded"]);
    expect(bus.of("order.refunded")[0]).toMatchObject({ orderId: id, paymentId: paymentOf(id), amountMinor: 28700, refundRef: `re_fake_${paymentOf(id).slice(-6)}` });

    // Redelivered outcome: nothing changes, nothing more is written or published.
    await refundedByEvent(id);
    expect((await read(id)).version).toBe(5);
    expect((await drained()).types()).toEqual(["order.rejected", "order.refunded"]);
    expect(await unpublished()).toBe(0);
  });

  it("a customer cancelling after payment asks for the refund; cancelling before any payment is just CANCELLED", async () => {
    const afterPay = await paid();
    await request(app).post(`/orders/${afterPay}/accept`).set(owner).send({});
    (await drained()).published = [];
    const cancelled = await request(app).post(`/orders/${afterPay}/cancel`).set(as(alice)).send({ reason: "changed my mind" });
    expect(cancelled.body.data.order.status).toBe("REFUND_PENDING");
    expect(trail(cancelled.body.data.order).slice(-2)).toEqual(["CANCELLED:CUSTOMER", "REFUND_PENDING:SYSTEM"]);
    expect((await drained()).of("order.cancelled")).toEqual([{ orderId: afterPay, customerId: alice, restaurantId: r1, paymentId: paymentOf(afterPay), actor: "CUSTOMER", reason: "changed my mind" }]);
    await refundedByEvent(afterPay);
    expect(trail(await read(afterPay)).slice(-3)).toEqual(["CANCELLED:CUSTOMER", "REFUND_PENDING:SYSTEM", "REFUNDED:SYSTEM"]);

    const beforePay = await place();
    const plain = await request(app).post(`/orders/${beforePay}/cancel`).set(as(alice)).send({});
    expect(plain.body.data.order).toMatchObject({ status: "CANCELLED", paymentId: null, version: 1 });
    expect((await drained()).of("order.cancelled").at(-1)).toMatchObject({ orderId: beforePay, paymentId: null });
  });

  it("broker down: the owner's reject still answers, the request waits in the outbox, and leaves (once) when the broker is back; no sweep", async () => {
    const id = await paid();
    (await drained()).published = [];
    bus.down = true;
    const res = await request(app).post(`/orders/${id}/reject`).set(owner).send({});
    expect(res.status).toBe(200); // the owner's decision never waits on the broker
    expect(res.body.data.order.status).toBe("REFUND_PENDING");
    expect((await drained()).published).toEqual([]);
    expect(await unpublished()).toBe(1);

    bus.down = false;
    expect((await drained()).of("order.rejected")).toEqual([{ orderId: id, customerId: alice, restaurantId: r1, paymentId: paymentOf(id), actor: "RESTAURANT_OWNER", reason: "rejected by restaurant" }]);
    expect(await unpublished()).toBe(0);
    expect((await drained()).types()).toEqual(["order.rejected"]); // one row, published once
    expect((await read(id)).status).toBe("REFUND_PENDING");

    await refundedByEvent(id);
    expect(await read(id)).toMatchObject({ status: "REFUNDED", version: 5 });
  });

  it("the outbox keeps one order's facts in the order they were written, however long the relay was away", async () => {
    const id = await place();
    await paidByEvents(id);
    await request(app).post(`/orders/${id}/reject`).set(owner).send({});
    await refundedByEvent(id);
    expect(await unpublished()).toBe(4);
    expect((await drained()).types()).toEqual(["order.created", "order.paid", "order.rejected", "order.refunded"]);
    expect(new Set(bus.published.map((e) => e.key))).toEqual(new Set([id]));
    const rows = await db.outboxEvent.findMany({ orderBy: { id: "asc" } });
    expect(rows.map((r) => r.publishedAt !== null)).toEqual([true, true, true, true]);
    expect(rows.map((r) => r.eventId)).toEqual(bus.published.map((e) => e.id));
  });

  it("the acceptance timeout rejects with the refund request in the same transaction", async () => {
    const id = await paid();
    await db.order.update({ where: { id }, data: { updatedAt: new Date(Date.now() - 120_000) } });
    (await drained()).published = [];
    expect(await service().rejectUnaccepted(new Date(Date.now() - 60_000))).toBe(1);
    expect(trail(await read(id)).slice(-2)).toEqual(["REJECTED:SYSTEM", "REFUND_PENDING:SYSTEM"]);
    expect((await drained()).of("order.rejected")).toEqual([{ orderId: id, customerId: alice, restaurantId: r1, paymentId: paymentOf(id), actor: "SYSTEM", reason: "not accepted within the acceptance window" }]);
  });

  it("a charge that never succeeded closes the refund as 'nothing to refund' when payment.failed arrives for the waiting order", async () => {
    const id = await place();
    await heard("payment.initiated", paymentRef(id));
    const cancelled = await request(app).post(`/orders/${id}/cancel`).set(as(alice)).send({});
    expect(cancelled.body.data.order.status).toBe("REFUND_PENDING");
    (await drained()).published = [];

    await heard("payment.failed", { ...paymentRef(id), failureCode: "card_declined" }); // the PSP declined after all: no money ever moved
    const after = await read(id);
    expect(after.status).toBe("REFUNDED");
    expect(after.history.at(-1).reason).toBe("nothing to refund: the charge never succeeded");
    expect((await drained()).of("order.refunded")).toEqual([{ orderId: id, customerId: alice, restaurantId: r1, paymentId: paymentOf(id), amountMinor: 0, currency: "INR", refundRef: null }]);
  });

  it("an intent that was never recorded (a pre-6.5 row) is written by the late money, or by the outcome itself", async () => {
    const byLateMoney = await paid();
    await db.order.update({ where: { id: byLateMoney }, data: { status: "CANCELLED", version: { increment: 1 } } });
    (await drained()).published = [];
    await heard("payment.succeeded", { ...paymentRef(byLateMoney), providerRef: "ch_fake" }); // redelivered success finds CANCELLED: refund owed
    expect(trail(await read(byLateMoney)).at(-1)).toBe("REFUND_PENDING:SYSTEM");
    expect((await drained()).of("order.cancelled")[0]).toMatchObject({ orderId: byLateMoney, paymentId: paymentOf(byLateMoney), actor: "SYSTEM", reason: "cancelled" }); // no CANCELLED history row: SYSTEM, generic reason

    const byOutcome = await paid();
    await db.order.update({ where: { id: byOutcome }, data: { status: "REJECTED", version: { increment: 1 } } });
    await refundedByEvent(byOutcome);
    const after = await read(byOutcome);
    expect(after.status).toBe("REFUNDED");
    expect(trail(after).slice(-2)).toEqual(["REFUND_PENDING:SYSTEM", "REFUNDED:SYSTEM"]);
  });
});

describe("the inbox (6.6): a redelivered event is applied once, in the handler's own transaction", () => {
  const place = async () => (await request(app).post("/orders").set(idem()).set(as(alice)).send({ addressId: home })).body.data.order.id as string;
  const read = async (id: string) => (await request(app).get(`/orders/${id}`).set(as(alice))).body.data.order;
  const processed = () => db.processedEvent.count();
  const succeeded = (id: string) => createEvent("payment.succeeded", { source: "payment-service", data: { ...paymentRef(id), providerRef: "ch_fake" } });

  it("the same payment.succeeded twice: one processed_events row, one PAID history row, one order.paid fact", async () => {
    const id = await place();
    await heard("payment.initiated", paymentRef(id));
    const ev = succeeded(id);
    await deliver(ev);
    expect(await read(id)).toMatchObject({ status: "PAID", version: 2 });
    expect(await processed()).toBe(2); // initiated + succeeded

    await deliver(ev); // redelivered: same id
    const after = await read(id);
    expect(after).toMatchObject({ status: "PAID", version: 2 });
    expect(after.history.filter((h: { to: string }) => h.to === "PAID")).toHaveLength(1);
    expect(await processed()).toBe(2);
    expect((await drained()).of("order.paid")).toHaveLength(1);
  });

  it("two deliveries of one event at the same instant: exactly one applies (the second waits on the unique index, then conflicts)", async () => {
    const id = await place();
    await heard("payment.initiated", paymentRef(id));
    const ev = succeeded(id);
    await Promise.all([deliver(ev), deliver(ev)]);
    expect(await read(id)).toMatchObject({ status: "PAID", version: 2 });
    expect(await processed()).toBe(2);
    expect((await drained()).of("order.paid")).toHaveLength(1);
  });

  it("a failing effect leaves no inbox row, so the redelivery runs it; the row and the effect commit together", async () => {
    const id = await place();
    await heard("payment.initiated", paymentRef(id));
    const ev = succeeded(id);
    await expect(inbox.once(ev, async () => { throw new Error("database hiccup"); })).rejects.toThrow("database hiccup");
    expect(await processed()).toBe(1); // only the initiated row
    expect((await read(id)).status).toBe("PAYMENT_PENDING");

    await deliver(ev);
    expect((await read(id)).status).toBe("PAID");
    expect(await processed()).toBe(2);
  });

  it("a LOGICAL repeat (new id, same content) still goes through the state machine and changes nothing: 6.3's guarantee stays", async () => {
    const id = await place();
    await paidByEvents(id);
    await heard("payment.succeeded", { ...paymentRef(id), providerRef: "ch_fake" }); // payment-service announcing again
    expect(await read(id)).toMatchObject({ status: "PAID", version: 2 });
    expect(await processed()).toBe(3); // three ids, three rows; one effect was a no-op by state
  });

  it("prune forgets only rows older than the cutoff", async () => {
    const id = await place();
    await paidByEvents(id);
    await db.processedEvent.updateMany({ where: { type: "payment.initiated" }, data: { handledAt: new Date(Date.now() - 8 * 24 * 3_600_000) } });
    expect(await inbox.prune(new Date(Date.now() - 7 * 24 * 3_600_000))).toBe(1);
    expect(await processed()).toBe(1);
  });
});
