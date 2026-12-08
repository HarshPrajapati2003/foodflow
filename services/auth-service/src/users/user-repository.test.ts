import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { ConflictError } from "@foodflow/common";
import { createDb } from "../db.js";
import { UserRepository, toPublicUser } from "./user-repository.js";

// INTEGRATION test: a real PostgreSQL, a real table, real constraints.
// Unit-testing a repository against a mock proves only that you called the mock.
// Requires: docker compose up, and "pnpm db:migrate:test" once (vitest.config.ts loads .env.test).
const db = createDb(process.env["DATABASE_URL"] ?? "");
const users = new UserRepository(db);

beforeEach(async () => {
  await db.user.deleteMany(); // start every test from an empty table
});

afterAll(async () => {
  await db.$disconnect(); // otherwise the pool keeps the process alive
});

describe("UserRepository", () => {
  it("creates a user with CUSTOMER as the default role and a uuid id", async () => {
    const user = await users.create({ email: "a@example.com", passwordHash: "$argon2id$fake" });

    expect(user.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(user.role).toBe("CUSTOMER");
    expect(user.createdAt).toBeInstanceOf(Date);
  });

  it("rejects a duplicate email with EMAIL_TAKEN (database-enforced)", async () => {
    await users.create({ email: "dup@example.com", passwordHash: "x" });

    await expect(users.create({ email: "dup@example.com", passwordHash: "y" })).rejects.toBeInstanceOf(
      ConflictError,
    );
    await expect(users.create({ email: "dup@example.com", passwordHash: "y" })).rejects.toMatchObject({
      code: "EMAIL_TAKEN",
      statusCode: 409,
    });
  });

  it("finds by email and returns null for an unknown one", async () => {
    await users.create({ email: "find@example.com", passwordHash: "x" });

    expect((await users.findByEmail("find@example.com"))?.email).toBe("find@example.com");
    expect(await users.findByEmail("nobody@example.com")).toBeNull();
  });

  it("toPublicUser strips the password hash", async () => {
    const user = await users.create({ email: "pub@example.com", passwordHash: "secret-hash" });

    expect(toPublicUser(user)).not.toHaveProperty("passwordHash");
    expect(JSON.stringify(toPublicUser(user))).not.toContain("secret-hash");
  });
});
