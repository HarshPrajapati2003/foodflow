import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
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

  it("reads are ownership-scoped, admins excepted; markOrderNotified stamps and bumps", async () => {
    const p = await repo.findOrCreate(input());
    expect((await repo.findForViewer(p.id, customer))?.id).toBe(p.id);
    expect(await repo.findForViewer(p.id, stranger)).toBeNull();
    expect((await repo.findForViewer(p.id, admin))?.id).toBe(p.id);
    expect((await repo.findByOrderForViewer(p.orderId, customer))?.id).toBe(p.id);
    expect(await repo.findByOrderForViewer(p.orderId, stranger)).toBeNull();
    const acked = await repo.markOrderNotified(p.id);
    expect(acked.orderNotifiedAt).toBeInstanceOf(Date);
    expect(acked.version).toBe(1);
  });
});
