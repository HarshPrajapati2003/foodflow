import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createEvent } from "@foodflow/event-contracts";
import { createDb } from "../db.js";
import { type NewPayment, PaymentRepository } from "./payment-repository.js";

// INTEGRATION test against payment_test_db: the unique index and the
// compare-and-set only mean something against a real database.
const db = createDb(process.env["DATABASE_URL"] ?? "");
const repo = new PaymentRepository(db);
const customer = { id: "0193e9c0-0000-7000-8000-00000000000c", role: "CUSTOMER" as const };
const stranger = { id: "0193e9c0-0000-7000-8000-00000000000b", role: "CUSTOMER" as const };
const admin = { id: "0193e9c0-0000-7000-8000-0000000000ad", role: "ADMIN" as const };
const input = (over: Partial<NewPayment> = {}): NewPayment => ({
  orderId: randomUUID(), customerId: customer.id, amountMinor: 27900, currency: "INR", paymentMethod: "pm_card_ok", provider: "mock", ...over,
});

beforeEach(async () => {
  await db.payment.deleteMany();
  await db.outboxEvent.deleteMany();
});
afterAll(async () => {
  await db.$disconnect();
});

describe("PaymentRepository", () => {
  it("one payment per order: six concurrent claims yield one row, and everyone gets that row", async () => {
    const orderId = randomUUID();
    const rows = await Promise.all(Array.from({ length: 6 }, () => repo.findOrCreate(input({ orderId }))));
    expect(new Set(rows.map((r) => r.id)).size).toBe(1);
    expect(await db.payment.count()).toBe(1);
    expect(rows[0]).toMatchObject({ orderId, status: "INITIATED", version: 0, orderNotifiedAt: null });
  });

  it("settle is a compare-and-set: six concurrent settles write once and all read the same outcome", async () => {
    const p = await repo.findOrCreate(input());
    const results = await Promise.all(Array.from({ length: 6 }, () => repo.settle(p.id, 0, { outcome: "succeeded", providerRef: "ch_1" })));
    expect(results.every((r) => r.status === "SUCCEEDED" && r.version === 1 && r.providerRef === "ch_1")).toBe(true);
    const declined = await repo.findOrCreate(input());
    const failed = await repo.settle(declined.id, 0, { outcome: "declined", code: "card_declined", message: "no" });
    expect(failed).toMatchObject({ status: "FAILED", failureCode: "card_declined", failureMessage: "no", providerRef: null });
    // A settled payment is never settled again: the CAS misses and the stored answer wins.
    const again = await repo.settle(declined.id, 0, { outcome: "succeeded", providerRef: "ch_2" });
    expect(again).toMatchObject({ status: "FAILED", version: 1 });
  });

  it("reads are ownership-scoped, admins excepted", async () => {
    const p = await repo.findOrCreate(input());
    expect((await repo.findForViewer(p.id, customer))?.id).toBe(p.id);
    expect(await repo.findForViewer(p.id, stranger)).toBeNull();
    expect((await repo.findForViewer(p.id, admin))?.id).toBe(p.id);
    expect((await repo.findByOrderForViewer(p.orderId, customer))?.id).toBe(p.id);
    expect(await repo.findByOrderForViewer(p.orderId, stranger)).toBeNull();
  });

  it("facts ride the write: findOrCreate and settle write their events in the same transaction, a lost compare-and-set writes none (6.5)", async () => {
    const fact = (type: "payment.initiated" | "payment.succeeded") => (p: { id: string; orderId: string; customerId: string; amountMinor: number; currency: string; provider: string }) =>
      [createEvent(type, { source: "repo-test", data: { paymentId: p.id, orderId: p.orderId, customerId: p.customerId, amountMinor: p.amountMinor, currency: p.currency, provider: p.provider, ...(type === "payment.succeeded" ? { providerRef: "ch_1" } : {}) } })];
    const p = await repo.findOrCreate(input(), fact("payment.initiated"));
    await repo.findOrCreate({ ...input(), orderId: p.orderId }, fact("payment.initiated")); // lost claim: no second row, no second fact
    const settles = await Promise.all(Array.from({ length: 4 }, () => repo.settle(p.id, 0, { outcome: "succeeded", providerRef: "ch_1" }, fact("payment.succeeded"))));
    expect(settles.every((r) => r.status === "SUCCEEDED")).toBe(true);
    const rows = await db.outboxEvent.findMany({ where: { key: p.orderId }, orderBy: { id: "asc" } });
    expect(rows.map((r) => r.type)).toEqual(["payment.initiated", "payment.succeeded"]);
  });
});
