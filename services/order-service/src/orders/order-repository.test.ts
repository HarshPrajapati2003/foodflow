import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createDb } from "../db.js";
import { type NewOrder, OrderRepository } from "./order-repository.js";

// INTEGRATION test against order_test_db: the compare-and-set transition only
// means something with real concurrent statements against a real database.
const db = createDb(process.env["DATABASE_URL"] ?? "");
const repo = new OrderRepository(db);
const customer = { id: "0193e9c0-0000-7000-8000-00000000000c", role: "CUSTOMER" as const };
const admin = { id: "0193e9c0-0000-7000-8000-0000000000ad", role: "ADMIN" as const };
const stranger = { id: "0193e9c0-0000-7000-8000-00000000000b", role: "CUSTOMER" as const };
const restaurantId = "0193e9c0-0000-7000-8000-0000000000f1";

const input = (over: Partial<NewOrder> = {}): NewOrder => ({
  customerId: customer.id,
  restaurantId,
  currency: "INR",
  subtotalMinor: 25700,
  deliveryFeeMinor: 3000,
  totalMinor: 28700,
  addressSnapshot: { id: "0193e9c0-0000-7000-8000-0000000000aa", label: "Home", line1: "12 Lake View", line2: null, city: "Pune", postalCode: "411001", country: "IN", latitude: null, longitude: null },
  items: [
    { itemId: "0193e9c0-0000-7000-8000-0000000000a1", name: "Dal", priceMinor: 9900, quantity: 2, lineTotalMinor: 19800 },
    { itemId: "0193e9c0-0000-7000-8000-0000000000a2", name: "Rice", priceMinor: 5900, quantity: 1, lineTotalMinor: 5900 },
  ],
  ...over,
});

beforeEach(async () => {
  await db.order.deleteMany();
});

afterAll(async () => {
  await db.$disconnect();
});

describe("OrderRepository", () => {
  it("creates the order, its lines and the first history row together", async () => {
    const order = await repo.create(input());
    expect(order.status).toBe("CREATED");
    expect(order.items).toHaveLength(2);
    expect(order.history).toHaveLength(1);
    expect(order.history[0]).toMatchObject({ from: null, to: "CREATED", actorId: customer.id, actorRole: "CUSTOMER" });
    expect(order.addressSnapshot).toMatchObject({ city: "Pune" });
  });

  it("is visible to its customer and to an admin, invisible to anyone else", async () => {
    const { id } = await repo.create(input());
    expect(await repo.findForViewer(id, customer)).not.toBeNull();
    expect(await repo.findForViewer(id, admin)).not.toBeNull();
    expect(await repo.findForViewer(id, stranger)).toBeNull();
  });

  it("lists newest first with a keyset cursor", async () => {
    const a = await repo.create(input());
    const b = await repo.create(input());
    const c = await repo.create(input());
    const page1 = await repo.listForCustomer(customer.id, { limit: 2 });
    expect(page1.items.map((o) => o.id)).toEqual([c.id, b.id]);
    expect(page1.items[0]?.itemCount).toBe(2);
    expect(page1.nextCursor).toBe(b.id);
    const page2 = await repo.listForCustomer(customer.id, { limit: 2, cursor: page1.nextCursor! });
    expect(page2.items.map((o) => o.id)).toEqual([a.id]);
    expect(page2.nextCursor).toBeNull();
  });

  it("compare-and-set: of N concurrent cancels exactly one wins and one history row is written", async () => {
    const { id } = await repo.create(input());
    const results = await Promise.allSettled(
      Array.from({ length: 6 }, () => repo.transition(id, { status: "CREATED", version: 0 }, "CANCELLED", { id: customer.id, role: "CUSTOMER" }, "race")),
    );
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const losers = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    expect(losers).toHaveLength(5);
    for (const l of losers) expect(l.reason).toMatchObject({ statusCode: 409, code: "ORDER_MODIFIED" });
    const after = await repo.findForViewer(id, customer);
    expect(after?.status).toBe("CANCELLED");
    expect(after?.version).toBe(1);
    expect(after?.history).toHaveLength(2);
  });

  it("optimistic lock: a stale version loses even when the status still matches", async () => {
    const { id } = await repo.create(input());
    // Some other write bumped the version without touching the status (what 5.4 does when it stores a payment id).
    await db.order.update({ where: { id }, data: { version: { increment: 1 } } });
    await expect(repo.transition(id, { status: "CREATED", version: 0 }, "CANCELLED", { id: customer.id, role: "CUSTOMER" }))
      .rejects.toMatchObject({ statusCode: 409, code: "ORDER_MODIFIED", details: { expectedStatus: "CREATED", expectedVersion: 0 } });
    const fresh = await repo.transition(id, { status: "CREATED", version: 1 }, "CANCELLED", { id: customer.id, role: "CUSTOMER" });
    expect(fresh.version).toBe(2);
    expect(fresh.status).toBe("CANCELLED");
  });
});
