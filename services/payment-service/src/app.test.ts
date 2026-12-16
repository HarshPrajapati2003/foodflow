import { randomUUID } from "node:crypto";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createLogger } from "@foodflow/logger";
import { type CallContext, ServiceUnavailableError, UpstreamRejectedError } from "@foodflow/common";
import { createApp } from "./app.js";
import { createDb } from "./db.js";
import type { OrderClient, OrderView, PaymentReport } from "./dependencies/order-client.js";
import { MockPsp } from "./psp/mock-psp.js";

// HTTP-level test: real app, real payment_test_db, real MockPsp, a FAKE order-service
// that applies the same by-state rules the real internal endpoint does.
const logger = createLogger({ serviceName: "payment-service-test", pretty: false, level: "silent" });
const db = createDb(process.env["DATABASE_URL"] ?? "");
let app: ReturnType<typeof createApp>;
let psp: MockPsp;

const alice = "0193e9c0-0000-7000-8000-00000000000a";
const bob = "0193e9c0-0000-7000-8000-00000000000b";
const admin = "0193e9c0-0000-7000-8000-0000000000ad";
const as = (id: string, role = "CUSTOMER") => ({ "x-user-id": id, "x-user-role": role });
const idem = (key = randomUUID()) => ({ "Idempotency-Key": key });

class FakeOrders implements OrderClient {
  orders = new Map<string, OrderView>();
  reports: Array<[string, PaymentReport]> = [];
  down = false;
  /** Reports of these kinds fail as if order-service were unreachable. */
  failing = new Set<PaymentReport>();
  /** Runs right after a PENDING report is applied: the place to simulate "the customer cancelled meanwhile". */
  afterPending: ((order: OrderView) => void) | null = null;

  add(status = "CREATED", customerId = alice): OrderView {
    const order: OrderView = { id: randomUUID(), customerId, restaurantId: randomUUID(), status, currency: "INR", totalMinor: 27900, paymentId: null, version: 0 };
    this.orders.set(order.id, order);
    return order;
  }
  async find(orderId: string, _ctx: CallContext): Promise<OrderView | null> {
    if (this.down) throw new ServiceUnavailableError("order-service");
    return this.orders.get(orderId) ?? null;
  }
  async report(orderId: string, paymentId: string, status: PaymentReport, _ctx: CallContext): Promise<OrderView> {
    this.reports.push([orderId, status]); // recorded even when it fails: the test wants to see what was attempted
    if (this.down || this.failing.has(status)) throw new ServiceUnavailableError("order-service");
    const order = this.orders.get(orderId);
    const reject = (code: string, details: unknown) => new UpstreamRejectedError("order-service", 409, { error: { code, message: code, details } });
    if (!order) throw new UpstreamRejectedError("order-service", 404, { error: { code: "ORDER_NOT_FOUND", message: "no" } });
    if (order.paymentId !== null && order.paymentId !== paymentId) throw reject("PAYMENT_MISMATCH", { paymentId: order.paymentId });
    const target = { PENDING: "PAYMENT_PENDING", SUCCEEDED: "PAID", FAILED: "PAYMENT_FAILED" }[status];
    const applied = status === "PENDING" ? order.paymentId === paymentId : order.status === target;
    if (applied) return order;
    const from = status === "PENDING" ? "CREATED" : "PAYMENT_PENDING";
    if (order.status !== from) throw reject("INVALID_STATUS_TRANSITION", { from: order.status, to: target });
    order.status = target;
    order.paymentId = paymentId;
    order.version += 1;
    if (status === "PENDING") this.afterPending?.(order);
    return order;
  }
}
let orders: FakeOrders;

const pay = (orderId: string, paymentMethod = "pm_card_ok", key = randomUUID(), who = as(alice)) =>
  request(app).post("/payments").set(idem(key)).set(who).send({ orderId, paymentMethod });
const settle = () => new Promise((r) => setTimeout(r, 50)); // the middleware finalises the key after the response is flushed

beforeAll(() => {
  orders = new FakeOrders();
  psp = new MockPsp();
  app = createApp({ logger, db, orders, psp, idempotency: { ttlMs: 60_000, leaseMs: 5_000 } });
});
beforeEach(async () => {
  await db.payment.deleteMany();
  await db.idempotencyKey.deleteMany();
  orders.orders.clear();
  orders.reports = [];
  orders.down = false;
  orders.failing.clear();
  orders.afterPending = null;
  psp.stats.calls = 0;
  psp.stats.charges = 0;
  psp.stats.refunds = 0;
});
afterAll(async () => {
  await db.$disconnect();
});

describe("POST /payments", () => {
  it("requires a customer, an Idempotency-Key and a strict body; the amount is never the client's to say", async () => {
    const order = orders.add();
    expect((await request(app).post("/payments").send({ orderId: order.id, paymentMethod: "pm_card_ok" })).status).toBe(401);
    expect((await pay(order.id, "pm_card_ok", randomUUID(), as(bob, "RESTAURANT_OWNER"))).status).toBe(403);
    expect((await request(app).post("/payments").set(as(alice)).send({ orderId: order.id, paymentMethod: "pm_card_ok" })).body.error.code).toBe("IDEMPOTENCY_KEY_REQUIRED");
    expect((await request(app).post("/payments").set(idem()).set(as(alice)).send({ orderId: order.id, paymentMethod: "pm_card_ok", amountMinor: 1 })).status).toBe(400);
    expect((await request(app).post("/payments").set(idem()).set(as(alice)).send({ orderId: order.id, paymentMethod: "visa" })).status).toBe(400);
    expect(await db.payment.count()).toBe(0);
    expect(psp.stats.calls).toBe(0);
  });

  it("charges the order's total once and walks the order CREATED -> PAYMENT_PENDING -> PAID; a retry replays", async () => {
    const order = orders.add();
    const key = randomUUID();
    const res = await pay(order.id, "pm_card_ok", key);
    expect(res.status).toBe(201);
    const payment = res.body.data.payment;
    expect(payment).toMatchObject({ orderId: order.id, customerId: alice, amountMinor: 27900, currency: "INR", paymentMethod: "pm_card_ok", status: "SUCCEEDED", provider: "mock", failureCode: null, version: 2 });
    expect(payment.providerRef).toMatch(/^ch_mock_/);
    expect(payment.orderNotifiedAt).not.toBeNull();
    expect(orders.orders.get(order.id)).toMatchObject({ status: "PAID", paymentId: payment.id });
    expect(orders.reports).toEqual([[order.id, "PENDING"], [order.id, "SUCCEEDED"]]);
    expect(psp.stats).toEqual({ calls: 1, charges: 1, refunds: 0 });
    expect(res.headers["cache-control"]).toBe("no-store");

    await settle();
    const retry = await pay(order.id, "pm_card_ok", key);
    expect(retry.status).toBe(201);
    expect(retry.headers["idempotency-replayed"]).toBe("true");
    expect(retry.body).toEqual(res.body);
    expect(psp.stats.calls).toBe(1);

    const again = await pay(order.id); // a NEW attempt on a paid order
    expect(again.status).toBe(409);
    expect(again.body.error).toMatchObject({ code: "ORDER_NOT_PAYABLE", details: { status: "PAID" } });
    expect(await db.payment.count()).toBe(1);
  });

  it("a declined card is 402 with the reason: an answer, stored and replayed; the order is PAYMENT_FAILED", async () => {
    const order = orders.add();
    const key = randomUUID();
    const res = await pay(order.id, "pm_card_insufficient_funds", key);
    expect(res.status).toBe(402);
    expect(res.body.error).toMatchObject({ code: "PAYMENT_DECLINED", details: { orderId: order.id, reason: "insufficient_funds" } });
    expect(await db.payment.findUniqueOrThrow({ where: { orderId: order.id } })).toMatchObject({ status: "FAILED", failureCode: "insufficient_funds" });
    expect(orders.orders.get(order.id)?.status).toBe("PAYMENT_FAILED");
    await settle();
    const replayed = await pay(order.id, "pm_card_insufficient_funds", key);
    expect(replayed.status).toBe(402);
    expect(replayed.headers["idempotency-replayed"]).toBe("true");
    const fresh = await pay(order.id, "pm_card_ok");
    expect(fresh.body.error).toMatchObject({ code: "ORDER_NOT_PAYABLE", details: { status: "PAYMENT_FAILED" } });
  });

  it("unknown or someone else's order is 404; an order that is not payable is 409; a dead order-service is 503", async () => {
    expect((await pay(randomUUID())).body.error.code).toBe("ORDER_NOT_FOUND");
    expect((await pay(orders.add("CREATED", bob).id)).status).toBe(404);
    const cancelled = await pay(orders.add("CANCELLED").id);
    expect(cancelled.status).toBe(409);
    expect(cancelled.body.error).toMatchObject({ code: "ORDER_NOT_PAYABLE", details: { status: "CANCELLED" } });
    orders.down = true;
    const down = await pay(orders.add().id);
    expect(down.status).toBe(503);
    expect(down.body.error.details.dependency).toBe("order-service");
    expect(await db.payment.count()).toBe(0);
    expect(psp.stats.calls).toBe(0);
  });

  it("a PSP that does not answer is 503 and nothing is stored as an answer; the retry resumes the SAME payment and charges once", async () => {
    const order = orders.add();
    const first = await pay(order.id, "pm_psp_flaky");
    expect(first.status).toBe(503);
    expect(first.body.error.code).toBe("PSP_UNAVAILABLE");
    const paymentId = first.body.error.details.paymentId as string;
    expect(await db.payment.findUniqueOrThrow({ where: { id: paymentId } })).toMatchObject({ status: "INITIATED", orderNotifiedAt: null });
    expect(orders.orders.get(order.id)).toMatchObject({ status: "PAYMENT_PENDING", paymentId });
    await settle();
    expect(await db.idempotencyKey.count()).toBe(0); // 5xx: the client's key was released

    const switched = await pay(order.id, "pm_card_ok");
    expect(switched.status).toBe(409);
    expect(switched.body.error.code).toBe("PAYMENT_IN_PROGRESS");

    const retry = await pay(order.id, "pm_psp_flaky");
    expect(retry.status).toBe(201);
    expect(retry.body.data.payment).toMatchObject({ id: paymentId, status: "SUCCEEDED" });
    expect(orders.orders.get(order.id)?.status).toBe("PAID");
    expect(psp.stats).toEqual({ calls: 2, charges: 1, refunds: 0 });
    expect(await db.payment.count()).toBe(1);
  });

  it("order-service down AFTER the charge: 503, the payment is SUCCEEDED, and the retry only re-sends the report", async () => {
    const order = orders.add();
    orders.failing.add("SUCCEEDED");
    const first = await pay(order.id);
    expect(first.status).toBe(503);
    expect(first.body.error.details.dependency).toBe("order-service");
    const row = await db.payment.findUniqueOrThrow({ where: { orderId: order.id } });
    expect(row).toMatchObject({ status: "SUCCEEDED", orderNotifiedAt: null }); // money taken; the order does not know yet
    expect(orders.orders.get(order.id)?.status).toBe("PAYMENT_PENDING");

    orders.failing.clear();
    const retry = await pay(order.id);
    expect(retry.status).toBe(201);
    expect(retry.body.data.payment).toMatchObject({ id: row.id, status: "SUCCEEDED" });
    expect(retry.body.data.payment.orderNotifiedAt).not.toBeNull();
    expect(orders.orders.get(order.id)?.status).toBe("PAID");
    expect(psp.stats).toEqual({ calls: 1, charges: 1, refunds: 0 }); // the retry never went near the PSP
    expect(orders.reports.map(([, s]) => s)).toEqual(["PENDING", "SUCCEEDED", "SUCCEEDED"]); // the retry skipped PENDING and the PSP
  });

  it("the customer cancelled while the PSP was charging: money taken, order refuses, 409, payment left un-acknowledged (refund: 5.6)", async () => {
    const order = orders.add();
    orders.afterPending = (o) => void (o.status = "CANCELLED");
    const res = await pay(order.id);
    expect(res.status).toBe(409);
    expect(res.body.error).toMatchObject({ code: "ORDER_NOT_PAYABLE", details: { orderId: order.id, paymentStatus: "SUCCEEDED", upstream: "INVALID_STATUS_TRANSITION" } });
    expect(await db.payment.findUniqueOrThrow({ where: { orderId: order.id } })).toMatchObject({ status: "SUCCEEDED", orderNotifiedAt: null });
    expect(psp.stats.charges).toBe(1);
  });

  it("six concurrent attempts with different keys: one payment, one charge; latecomers are told the order is paid", async () => {
    const order = orders.add();
    const results = await Promise.all(Array.from({ length: 6 }, () => pay(order.id)));
    const statuses = results.map((r) => r.status);
    expect(statuses.every((s) => s === 201 || s === 409)).toBe(true);
    expect(statuses.filter((s) => s === 201).length).toBeGreaterThanOrEqual(1);
    for (const r of results.filter((r) => r.status === 409)) expect(r.body.error).toMatchObject({ code: "ORDER_NOT_PAYABLE", details: { status: "PAID" } });
    expect(new Set(results.filter((r) => r.status === 201).map((r) => r.body.data.payment.id)).size).toBe(1);
    expect(await db.payment.count()).toBe(1);
    expect(psp.stats.charges).toBe(1);
    expect(orders.orders.get(order.id)?.status).toBe("PAID");
  });
});

describe("GET /payments/:id and GET /payments?orderId=", () => {
  it("are ownership-scoped; admins see all", async () => {
    const order = orders.add();
    const id = (await pay(order.id)).body.data.payment.id as string;
    expect((await request(app).get(`/payments/${id}`).set(as(alice))).body.data.payment.id).toBe(id);
    expect((await request(app).get(`/payments/${id}`).set(as(bob))).status).toBe(404);
    expect((await request(app).get(`/payments/${id}`).set(as(admin, "ADMIN"))).status).toBe(200);
    expect((await request(app).get(`/payments`).query({ orderId: order.id }).set(as(alice))).body.data.payments).toHaveLength(1);
    expect((await request(app).get(`/payments`).query({ orderId: order.id }).set(as(bob))).body.data.payments).toEqual([]);
    expect((await request(app).get(`/payments`).set(as(alice))).status).toBe(400);
    expect((await request(app).get(`/payments/${id}`)).status).toBe(401);
  });
});

describe("POST /internal/payments/:id/refund (5.6 compensation)", () => {
  const refund = (id: string) => request(app).post(`/internal/payments/${id}/refund`).send({});

  it("refunds a SUCCEEDED payment once at the PSP and answers the same thing forever after", async () => {
    const order = orders.add();
    const id = (await pay(order.id)).body.data.payment.id as string;
    const first = await refund(id);
    expect(first.status).toBe(200);
    expect(first.body.data.payment).toMatchObject({ id, status: "REFUNDED", version: 3 });
    expect(first.body.data.payment.refundRef).toMatch(/^re_mock_/);
    expect(first.body.data.payment.refundedAt).not.toBeNull();
    const again = await refund(id);
    expect(again.body.data.payment).toMatchObject({ status: "REFUNDED", version: 3, refundRef: first.body.data.payment.refundRef });
    expect(psp.stats.refunds).toBe(1);
    expect((await request(app).get(`/payments/${id}`).set(as(alice))).body.data.payment.status).toBe("REFUNDED");
  });

  it("nothing to refund on FAILED (answer: the payment as is), not yet on INITIATED (409), unknown is 404", async () => {
    const declined = orders.add();
    await pay(declined.id, "pm_card_declined");
    const failedId = (await db.payment.findUniqueOrThrow({ where: { orderId: declined.id } })).id;
    const nothing = await refund(failedId);
    expect(nothing.status).toBe(200);
    expect(nothing.body.data.payment.status).toBe("FAILED");

    const stuck = orders.add();
    const unsettled = (await pay(stuck.id, "pm_psp_unavailable")).body.error.details.paymentId as string;
    const notYet = await refund(unsettled);
    expect(notYet.status).toBe(409);
    expect(notYet.body.error.code).toBe("PAYMENT_UNSETTLED");
    expect((await refund(randomUUID())).status).toBe(404);
    expect(psp.stats.refunds).toBe(0);
  });

  it("a PSP that does not answer the refund is 503 and the payment stays SUCCEEDED; the retry refunds once", async () => {
    const order = orders.add();
    const id = (await pay(order.id, "pm_card_ok_refund_flaky")).body.data.payment.id as string;
    const first = await refund(id);
    expect(first.status).toBe(503);
    expect(first.body.error.code).toBe("PSP_UNAVAILABLE");
    expect((await db.payment.findUniqueOrThrow({ where: { id } })).status).toBe("SUCCEEDED");
    expect((await refund(id)).body.data.payment.status).toBe("REFUNDED");
    expect(psp.stats.refunds).toBe(1);
  });
});
