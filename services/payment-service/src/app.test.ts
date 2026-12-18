import { randomUUID } from "node:crypto";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createLogger } from "@foodflow/logger";
import { createEvent, type EventData, type EventType, type FoodFlowEvent } from "@foodflow/event-contracts";
import type { EventPublisher, PublishReceipt } from "@foodflow/kafka";
import { buildService, createApp } from "./app.js";
import { createDb } from "./db.js";
import { applyOrderEvent } from "./events/order-consumer.js";
import { OrderChargeRepository } from "./orders/order-charge-repository.js";
import type { PaymentService } from "./payments/payment-service.js";
import { MockPsp } from "./psp/mock-psp.js";

// HTTP-level test: real app, real payment_test_db, real MockPsp. The event bus is a
// FAKE: order events are fed straight to the consumer's handler, and what the
// service publishes is recorded in memory.
const logger = createLogger({ serviceName: "payment-service-test", pretty: false, level: "silent" });
const db = createDb(process.env["DATABASE_URL"] ?? "");
let app: ReturnType<typeof createApp>;
let psp: MockPsp;
let service: PaymentService;
let charges: OrderChargeRepository;

const alice = "0193e9c0-0000-7000-8000-00000000000a";
const bob = "0193e9c0-0000-7000-8000-00000000000b";
const admin = "0193e9c0-0000-7000-8000-0000000000ad";
const as = (id: string, role = "CUSTOMER") => ({ "x-user-id": id, "x-user-role": role });
const idem = (key = randomUUID()) => ({ "Idempotency-Key": key });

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
}
let bus: FakeBus;

/** An order as order-service would announce it. */
const orderData = (overrides: Partial<EventData<"order.created">> = {}): EventData<"order.created"> => ({
  orderId: randomUUID(),
  customerId: alice,
  restaurantId: randomUUID(),
  currency: "INR",
  subtotalMinor: 24900,
  deliveryFeeMinor: 3000,
  totalMinor: 27900,
  items: [{ itemId: randomUUID(), name: "Dal", priceMinor: 24900, quantity: 1, lineTotalMinor: 24900 }],
  ...overrides,
});
/** Feed an order event to the consumer exactly as Kafka would. */
const heard = <T extends EventType>(type: T, data: EventData<T>) =>
  applyOrderEvent(createEvent(type, { source: "order-service", data }), { charges, service, logger });
/** order.created heard: the order is now payable. Returns its id. */
const placed = async (overrides: Partial<EventData<"order.created">> = {}) => {
  const data = orderData(overrides);
  await heard("order.created", data);
  return data;
};
const ref = (o: EventData<"order.created">) => ({ orderId: o.orderId, customerId: o.customerId, restaurantId: o.restaurantId });

const pay = (orderId: string, paymentMethod = "pm_card_ok", key = randomUUID(), who = as(alice)) =>
  request(app).post("/payments").set(idem(key)).set(who).send({ orderId, paymentMethod });
const settle = () => new Promise((r) => setTimeout(r, 50)); // the middleware finalises the key after the response is flushed

beforeAll(() => {
  psp = new MockPsp();
  bus = new FakeBus();
  service = buildService({ db, psp, events: bus, logger });
  charges = new OrderChargeRepository(db);
  app = createApp({ logger, db, psp, events: bus, service, idempotency: { ttlMs: 60_000, leaseMs: 5_000 } });
});
beforeEach(async () => {
  await db.payment.deleteMany();
  await db.orderCharge.deleteMany();
  await db.idempotencyKey.deleteMany();
  bus.published = [];
  bus.down = false;
  psp.stats.calls = 0;
  psp.stats.charges = 0;
  psp.stats.refunds = 0;
});
afterAll(async () => {
  await db.$disconnect();
});

describe("POST /payments", () => {
  it("requires a customer, an Idempotency-Key and a strict body; the amount is never the client's to say", async () => {
    const order = await placed();
    expect((await request(app).post("/payments").send({ orderId: order.orderId, paymentMethod: "pm_card_ok" })).status).toBe(401);
    expect((await pay(order.orderId, "pm_card_ok", randomUUID(), as(bob, "RESTAURANT_OWNER"))).status).toBe(403);
    expect((await request(app).post("/payments").set(as(alice)).send({ orderId: order.orderId, paymentMethod: "pm_card_ok" })).body.error.code).toBe("IDEMPOTENCY_KEY_REQUIRED");
    expect((await request(app).post("/payments").set(idem()).set(as(alice)).send({ orderId: order.orderId, paymentMethod: "pm_card_ok", amountMinor: 1 })).status).toBe(400);
    expect((await request(app).post("/payments").set(idem()).set(as(alice)).send({ orderId: order.orderId, paymentMethod: "visa" })).status).toBe(400);
    expect(await db.payment.count()).toBe(0);
    expect(psp.stats.calls).toBe(0);
    expect(bus.published).toEqual([]);
  });

  it("charges the projection's total once and publishes initiated then succeeded, keyed by the order; a retry replays", async () => {
    const order = await placed();
    const key = randomUUID();
    const res = await pay(order.orderId, "pm_card_ok", key);
    expect(res.status).toBe(201);
    const payment = res.body.data.payment;
    expect(payment).toMatchObject({ orderId: order.orderId, customerId: alice, amountMinor: 27900, currency: "INR", paymentMethod: "pm_card_ok", status: "SUCCEEDED", provider: "mock", failureCode: null, version: 2 });
    expect(payment.providerRef).toMatch(/^ch_mock_/);
    expect(payment.orderNotifiedAt).not.toBeNull(); // the outcome has been published
    expect(bus.types()).toEqual(["payment.initiated", "payment.succeeded"]);
    expect(bus.published.map((e) => e.key)).toEqual([order.orderId, order.orderId]);
    expect(bus.published[1]?.data).toMatchObject({ paymentId: payment.id, orderId: order.orderId, customerId: alice, amountMinor: 27900, currency: "INR", provider: "mock", providerRef: payment.providerRef });
    expect(psp.stats).toEqual({ calls: 1, charges: 1, refunds: 0 });
    expect(res.headers["cache-control"]).toBe("no-store");

    await settle();
    const retry = await pay(order.orderId, "pm_card_ok", key);
    expect(retry.status).toBe(201);
    expect(retry.headers["idempotency-replayed"]).toBe("true");
    expect(retry.body).toEqual(res.body);
    expect(psp.stats.calls).toBe(1);
    expect(bus.published).toHaveLength(2);

    // A NEW attempt on a paid order: the payment row outranks the projection, which has not heard order.paid yet.
    const again = await pay(order.orderId);
    expect(again.status).toBe(409);
    expect(again.body.error).toMatchObject({ code: "ORDER_NOT_PAYABLE", details: { status: "PAID", paymentId: payment.id } });
    await heard("order.paid", { ...ref(order), paymentId: payment.id, totalMinor: 27900, currency: "INR" });
    expect((await pay(order.orderId)).body.error.details.status).toBe("PAID");
    expect(await db.payment.count()).toBe(1);
  });

  it("a declined card is 402 with the reason: an answer, stored and replayed; payment.failed is published", async () => {
    const order = await placed();
    const key = randomUUID();
    const res = await pay(order.orderId, "pm_card_insufficient_funds", key);
    expect(res.status).toBe(402);
    expect(res.body.error).toMatchObject({ code: "PAYMENT_DECLINED", details: { orderId: order.orderId, reason: "insufficient_funds" } });
    expect(await db.payment.findUniqueOrThrow({ where: { orderId: order.orderId } })).toMatchObject({ status: "FAILED", failureCode: "insufficient_funds" });
    expect(bus.types()).toEqual(["payment.initiated", "payment.failed"]);
    expect(bus.published[1]?.data).toMatchObject({ failureCode: "insufficient_funds" });
    await settle();
    const replayed = await pay(order.orderId, "pm_card_insufficient_funds", key);
    expect(replayed.status).toBe(402);
    expect(replayed.headers["idempotency-replayed"]).toBe("true");
    const fresh = await pay(order.orderId, "pm_card_ok");
    expect(fresh.body.error).toMatchObject({ code: "ORDER_NOT_PAYABLE", details: { status: "PAYMENT_FAILED" } });
  });

  it("an order payments has not heard of is 409 ORDER_NOT_READY; someone else's is 404; a cancelled one is 409", async () => {
    const unknown = await pay(randomUUID());
    expect(unknown.status).toBe(409);
    expect(unknown.body.error.code).toBe("ORDER_NOT_READY");
    expect((await pay((await placed({ customerId: bob })).orderId)).status).toBe(404);
    const order = await placed();
    await heard("order.cancelled", { ...ref(order), paymentId: null, actor: "CUSTOMER", reason: "changed my mind" });
    const cancelled = await pay(order.orderId);
    expect(cancelled.status).toBe(409);
    expect(cancelled.body.error).toMatchObject({ code: "ORDER_NOT_PAYABLE", details: { status: "CANCELLED" } });
    expect(await db.payment.count()).toBe(0);
    expect(psp.stats.calls).toBe(0);
    expect(bus.published).toEqual([]);
  });

  it("a PSP that does not answer is 503 and nothing is stored as an answer; the retry resumes the SAME payment and charges once", async () => {
    const order = await placed();
    const first = await pay(order.orderId, "pm_psp_flaky");
    expect(first.status).toBe(503);
    expect(first.body.error.code).toBe("PSP_UNAVAILABLE");
    const paymentId = first.body.error.details.paymentId as string;
    expect(await db.payment.findUniqueOrThrow({ where: { id: paymentId } })).toMatchObject({ status: "INITIATED", orderNotifiedAt: null });
    expect(bus.types()).toEqual(["payment.initiated"]); // the order already knows which payment may take its money
    await settle();
    expect(await db.idempotencyKey.count()).toBe(0); // 5xx: the client's key was released

    const switched = await pay(order.orderId, "pm_card_ok");
    expect(switched.status).toBe(409);
    expect(switched.body.error.code).toBe("PAYMENT_IN_PROGRESS");

    const retry = await pay(order.orderId, "pm_psp_flaky");
    expect(retry.status).toBe(201);
    expect(retry.body.data.payment).toMatchObject({ id: paymentId, status: "SUCCEEDED" });
    expect(bus.types()).toEqual(["payment.initiated", "payment.initiated", "payment.succeeded"]); // initiated twice: harmless, by state
    expect(psp.stats).toEqual({ calls: 2, charges: 1, refunds: 0 });
    expect(await db.payment.count()).toBe(1);
  });

  it("broker down AFTER the charge: 503, the payment is SUCCEEDED and unpublished; the retry only publishes, and so would the sweep", async () => {
    const order = await placed();
    // Make the second publish (the outcome) fail: initiated goes out, then the broker "dies".
    const realPublish = bus.publish.bind(bus);
    bus.publish = async (e) => {
      if (e.type !== "payment.initiated") throw new Error("broker unreachable");
      return realPublish(e);
    };
    const first = await pay(order.orderId);
    expect(first.status).toBe(503);
    expect(first.body.error.details.dependency).toBe("kafka");
    const row = await db.payment.findUniqueOrThrow({ where: { orderId: order.orderId } });
    expect(row).toMatchObject({ status: "SUCCEEDED", orderNotifiedAt: null }); // money taken; the world does not know yet
    expect(bus.types()).toEqual(["payment.initiated"]);

    bus.publish = realPublish;
    const retry = await pay(order.orderId);
    expect(retry.status).toBe(201);
    expect(retry.body.data.payment).toMatchObject({ id: row.id, status: "SUCCEEDED" });
    expect(retry.body.data.payment.orderNotifiedAt).not.toBeNull();
    expect(bus.types()).toEqual(["payment.initiated", "payment.succeeded"]); // the retry skipped initiated and the PSP
    expect(psp.stats).toEqual({ calls: 1, charges: 1, refunds: 0 });

    // The same gap, healed by the sweep instead of by a retry.
    await db.payment.update({ where: { id: row.id }, data: { orderNotifiedAt: null, updatedAt: new Date(Date.now() - 60_000) } });
    expect(await service.publishUnpublishedOutcomes(new Date(Date.now() - 5_000))).toBe(1);
    expect(bus.types().at(-1)).toBe("payment.succeeded");
    expect((await db.payment.findUniqueOrThrow({ where: { id: row.id } })).orderNotifiedAt).not.toBeNull();
    expect(await service.publishUnpublishedOutcomes(new Date())).toBe(0);
  });

  it("six concurrent attempts with different keys: one payment, one charge; latecomers are told the order is paid", async () => {
    const order = await placed();
    const results = await Promise.all(Array.from({ length: 6 }, () => pay(order.orderId)));
    const statuses = results.map((r) => r.status);
    expect(statuses.every((s) => s === 201 || s === 409)).toBe(true);
    expect(statuses.filter((s) => s === 201).length).toBeGreaterThanOrEqual(1);
    for (const r of results.filter((r) => r.status === 409)) expect(r.body.error).toMatchObject({ code: "ORDER_NOT_PAYABLE", details: { status: "PAID" } });
    expect(new Set(results.filter((r) => r.status === 201).map((r) => r.body.data.payment.id)).size).toBe(1);
    expect(await db.payment.count()).toBe(1);
    expect(psp.stats.charges).toBe(1);
    expect(bus.published.filter((e) => e.type === "payment.succeeded").length).toBeGreaterThanOrEqual(1);
  });
});

describe("GET /payments/:id and GET /payments?orderId=", () => {
  it("are ownership-scoped; admins see all", async () => {
    const order = await placed();
    const id = (await pay(order.orderId)).body.data.payment.id as string;
    expect((await request(app).get(`/payments/${id}`).set(as(alice))).body.data.payment.id).toBe(id);
    expect((await request(app).get(`/payments/${id}`).set(as(bob))).status).toBe(404);
    expect((await request(app).get(`/payments/${id}`).set(as(admin, "ADMIN"))).status).toBe(200);
    expect((await request(app).get(`/payments`).query({ orderId: order.orderId }).set(as(alice))).body.data.payments).toHaveLength(1);
    expect((await request(app).get(`/payments`).query({ orderId: order.orderId }).set(as(bob))).body.data.payments).toEqual([]);
    expect((await request(app).get(`/payments`).set(as(alice))).status).toBe(400);
    expect((await request(app).get(`/payments/${id}`)).status).toBe(401);
  });
});

describe("the order-event consumer: projection and refunds (6.3)", () => {
  it("order.created makes the row once; a repeat (at-least-once) neither duplicates nor resets a later status", async () => {
    const order = await placed();
    expect(await charges.find(order.orderId)).toMatchObject({ orderId: order.orderId, customerId: alice, amountMinor: 27900, currency: "INR", status: "CREATED" });
    await heard("order.accepted", { ...ref(order), actor: "RESTAURANT_OWNER" });
    await heard("order.created", order); // redelivered
    expect((await charges.find(order.orderId))?.status).toBe("ACCEPTED");
    expect(await db.orderCharge.count()).toBe(1);
  });

  it("order.rejected with a payment attached refunds it once at the PSP and publishes payment.refunded; a repeat republishes without a second refund", async () => {
    const order = await placed();
    const id = (await pay(order.orderId)).body.data.payment.id as string;
    bus.published = [];
    const rejected = { ...ref(order), paymentId: id, actor: "RESTAURANT_OWNER" as const, reason: "kitchen closed" };
    await heard("order.rejected", rejected);
    const payment = await db.payment.findUniqueOrThrow({ where: { id } });
    expect(payment).toMatchObject({ status: "REFUNDED", version: 3 });
    expect(payment.refundRef).toMatch(/^re_mock_/);
    expect((await charges.find(order.orderId))?.status).toBe("REJECTED");
    expect(bus.types()).toEqual(["payment.refunded"]);
    expect(bus.published[0]?.data).toMatchObject({ paymentId: id, orderId: order.orderId, amountMinor: 27900, refundRef: payment.refundRef });

    await heard("order.rejected", rejected); // order-service asks again (it never heard, or the sweep is early)
    expect(bus.types()).toEqual(["payment.refunded", "payment.refunded"]);
    expect(psp.stats.refunds).toBe(1);
    expect((await request(app).get(`/payments/${id}`).set(as(alice))).body.data.payment.status).toBe("REFUNDED");
  });

  it("nothing to refund on FAILED (payment.failed again, so the order can close); not yet on INITIATED (silence); unknown is dropped", async () => {
    const declined = await placed();
    await pay(declined.orderId, "pm_card_declined");
    const failedId = (await db.payment.findUniqueOrThrow({ where: { orderId: declined.orderId } })).id;
    bus.published = [];
    await heard("order.cancelled", { ...ref(declined), paymentId: failedId, actor: "CUSTOMER", reason: "x" });
    expect(bus.types()).toEqual(["payment.failed"]);

    const stuck = await placed();
    const unsettled = (await pay(stuck.orderId, "pm_psp_unavailable")).body.error.details.paymentId as string;
    bus.published = [];
    await heard("order.cancelled", { ...ref(stuck), paymentId: unsettled, actor: "CUSTOMER", reason: "x" });
    expect(bus.published).toEqual([]);

    const ghost = await placed();
    await heard("order.cancelled", { ...ref(ghost), paymentId: randomUUID(), actor: "CUSTOMER", reason: "x" }); // does not throw: a retry cannot fix it
    expect(bus.published).toEqual([]);
    expect(psp.stats.refunds).toBe(0);
  });

  it("a PSP that does not answer the refund makes the handler throw (redelivery); the next delivery refunds once", async () => {
    const order = await placed();
    const id = (await pay(order.orderId, "pm_card_ok_refund_flaky")).body.data.payment.id as string;
    bus.published = [];
    const cancelled = { ...ref(order), paymentId: id, actor: "CUSTOMER" as const, reason: "x" };
    await expect(heard("order.cancelled", cancelled)).rejects.toMatchObject({ code: "PSP_UNAVAILABLE" });
    expect((await db.payment.findUniqueOrThrow({ where: { id } })).status).toBe("SUCCEEDED");
    expect(bus.published).toEqual([]);
    await heard("order.cancelled", cancelled);
    expect((await db.payment.findUniqueOrThrow({ where: { id } })).status).toBe("REFUNDED");
    expect(bus.types()).toEqual(["payment.refunded"]);
    expect(psp.stats.refunds).toBe(1);
  });

  it("a cancel without a payment attached only records the status; a status for an unknown order is logged, not stored", async () => {
    const order = await placed();
    await heard("order.cancelled", { ...ref(order), paymentId: null, actor: "CUSTOMER", reason: "x" });
    expect((await charges.find(order.orderId))?.status).toBe("CANCELLED");
    await heard("order.paid", { orderId: randomUUID(), customerId: alice, restaurantId: randomUUID(), paymentId: randomUUID(), totalMinor: 1, currency: "INR" });
    expect(await db.orderCharge.count()).toBe(1);
    expect(bus.published).toEqual([]);
  });
});
