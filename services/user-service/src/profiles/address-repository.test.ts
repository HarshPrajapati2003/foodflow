import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createDb } from "../db.js";
import { AddressRepository } from "./address-repository.js";
import type { AddressInput } from "./schemas.js";

// INTEGRATION test against user_test_db: the invariants below live in
// transactions and row locks, which a mocked client cannot exercise.
const db = createDb(process.env["DATABASE_URL"] ?? "");
const MAX = 3;
const addresses = new AddressRepository(db, MAX);
const alice = "0193e9c0-0000-7000-8000-000000000001";
const bob = "0193e9c0-0000-7000-8000-000000000002";

const home = (over: Partial<AddressInput> = {}): AddressInput => ({
  label: "Home",
  line1: "12 Lake View",
  line2: null,
  city: "Pune",
  postalCode: "411001",
  country: "IN",
  latitude: null,
  longitude: null,
  isDefault: false,
  ...over,
});

beforeEach(async () => {
  await db.profile.deleteMany(); // cascades to addresses
});

afterAll(async () => {
  await db.$disconnect();
});

describe("AddressRepository", () => {
  it("creates the profile lazily and makes the first address the default", async () => {
    const created = await addresses.create(alice, home());
    expect(created.isDefault).toBe(true);
    expect(await db.profile.findUnique({ where: { userId: alice } })).not.toBeNull();
  });

  it("keeps at most one default per user, across create and update", async () => {
    const first = await addresses.create(alice, home());
    const second = await addresses.create(alice, home({ label: "Office", isDefault: true }));
    expect((await db.address.findUniqueOrThrow({ where: { id: first.id } })).isDefault).toBe(false);
    expect(second.isDefault).toBe(true);

    await addresses.update(alice, first.id, home({ isDefault: true }));
    const defaults = await db.address.findMany({ where: { userId: alice, isDefault: true } });
    expect(defaults.map((a) => a.id)).toEqual([first.id]);
  });

  it("enforces the per-user limit even under concurrent inserts", async () => {
    // 2 * MAX callers race; the row lock on the profile serialises them.
    const results = await Promise.allSettled(
      Array.from({ length: MAX * 2 }, (_, i) => addresses.create(alice, home({ label: `A${i}` }))),
    );
    const ok = results.filter((r) => r.status === "fulfilled").length;
    const refused = results.filter((r) => r.status === "rejected");
    expect(ok).toBe(MAX);
    expect(refused).toHaveLength(MAX);
    expect(refused[0]).toMatchObject({ reason: { code: "ADDRESS_LIMIT_REACHED", statusCode: 422 } });
    expect(await db.address.count({ where: { userId: alice } })).toBe(MAX);
  });

  it("ownership lives in the WHERE clause: another user's address is simply not found", async () => {
    const alices = await addresses.create(alice, home());

    await expect(addresses.update(bob, alices.id, home({ label: "Stolen" }))).rejects.toMatchObject({
      statusCode: 404,
    });
    await expect(addresses.delete(bob, alices.id)).rejects.toMatchObject({ statusCode: 404 });
    expect((await db.address.findUniqueOrThrow({ where: { id: alices.id } })).label).toBe("Home");

    await addresses.delete(alice, alices.id);
    expect(await db.address.count()).toBe(0);
  });
});
