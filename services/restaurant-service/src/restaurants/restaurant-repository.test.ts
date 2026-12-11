import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createDb } from "../db.js";
import { RestaurantRepository } from "./restaurant-repository.js";
import type { RestaurantInput } from "./schemas.js";

// INTEGRATION test against restaurant_test_db: compare-and-set only means
// something against a real database with real concurrent statements.
const db = createDb(process.env["DATABASE_URL"] ?? "");
const repo = new RestaurantRepository(db);
const owner = { id: "0193e9c0-0000-7000-8000-000000000001", role: "RESTAURANT_OWNER" as const };
const admin = { id: "0193e9c0-0000-7000-8000-0000000000ad", role: "ADMIN" as const };

const input = (over: Partial<RestaurantInput> = {}): RestaurantInput => ({
  name: "Café Noir",
  description: null,
  cuisines: ["french"],
  phone: null,
  addressLine1: "1 Rue",
  city: "Pune",
  postalCode: "411001",
  country: "IN",
  latitude: 18.5,
  longitude: 73.8,
  opensAt: "09:00",
  closesAt: "22:00",
  ...over,
});

beforeEach(async () => {
  await db.restaurant.deleteMany();
});

afterAll(async () => {
  await db.$disconnect();
});

describe("RestaurantRepository", () => {
  it("builds an ascii slug from the name and keeps it unique", async () => {
    const a = await repo.create(owner.id, input());
    const b = await repo.create(owner.id, input());
    expect(a.slug).toMatch(/^cafe-noir-[0-9a-f]{6}$/);
    expect(a.slug).not.toBe(b.slug);
  });

  it("compare-and-set: of N concurrent publishes exactly one wins, the rest see the state moved", async () => {
    const { id } = await repo.create(owner.id, input());
    const results = await Promise.allSettled(
      Array.from({ length: 6 }, () => repo.changeStatus(owner, id, "ACTIVE")),
    );
    const won = results.filter((r) => r.status === "fulfilled");
    const lost = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    expect(won).toHaveLength(1);
    expect(lost).toHaveLength(5);
    // Losers either read ACTIVE already (invalid transition) or lost the race
    // between their read and their write (STATUS_CHANGED). Both are 409s.
    for (const r of lost) {
      expect((r.reason as { statusCode: number }).statusCode).toBe(409);
      expect(["INVALID_STATUS_TRANSITION", "STATUS_CHANGED"]).toContain((r.reason as { code: string }).code);
    }
    expect((await db.restaurant.findUniqueOrThrow({ where: { id } })).status).toBe("ACTIVE");
  });

  it("an admin can suspend any restaurant without owning it", async () => {
    const { id } = await repo.create(owner.id, input());
    await repo.changeStatus(owner, id, "ACTIVE");
    const suspended = await repo.changeStatus(admin, id, "SUSPENDED");
    expect(suspended.status).toBe("SUSPENDED");
  });
});
