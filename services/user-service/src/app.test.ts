import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createLogger } from "@foodflow/logger";
import { createApp } from "./app.js";
import { createDb } from "./db.js";

// HTTP-level integration test: real app, real validation, real user_test_db.
// Identity arrives the way it does in production: as headers the gateway
// stamps. The service trusts them, so the tests set them directly.
const logger = createLogger({ serviceName: "user-service-test", pretty: false, level: "silent" });
const db = createDb(process.env["DATABASE_URL"] ?? "");
let app: ReturnType<typeof createApp>;

const alice = "0193e9c0-0000-7000-8000-00000000000a";
const bob = "0193e9c0-0000-7000-8000-00000000000b";
const admin = "0193e9c0-0000-7000-8000-0000000000ad";
const as = (id: string, role = "CUSTOMER") => ({ "x-user-id": id, "x-user-role": role });
const address = { label: "Home", line1: "12 Lake View", city: "Pune", postalCode: "411001" };

beforeAll(() => {
  app = createApp({ logger, db, maxAddressesPerUser: 3 });
});

beforeEach(async () => {
  await db.profile.deleteMany();
});

afterAll(async () => {
  await db.$disconnect();
});

describe("GET/PUT /users/me", () => {
  it("creates an empty profile on first touch", async () => {
    const res = await request(app).get("/users/me").set(as(alice));
    expect(res.status).toBe(200);
    expect(res.body.data.profile).toMatchObject({ userId: alice, displayName: null, phone: null });
    expect(res.headers["cache-control"]).toBe("no-store");
  });

  it("requires an identity", async () => {
    const res = await request(app).get("/users/me");
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe("UNAUTHORIZED");
  });

  it("replaces the profile (PUT semantics) and normalises input", async () => {
    const first = await request(app).put("/users/me").set(as(alice)).send({ displayName: "  Alice ", phone: "+919876543210" });
    expect(first.status).toBe(200);
    expect(first.body.data.profile).toMatchObject({ displayName: "Alice", phone: "+919876543210" });

    const second = await request(app).put("/users/me").set(as(alice)).send({ displayName: "Alice" });
    expect(second.body.data.profile.phone).toBeNull(); // omitted = null, not "unchanged"
  });

  it("rejects bad phones and unknown keys", async () => {
    const res = await request(app).put("/users/me").set(as(alice)).send({ phone: "98765 43210", userId: bob });
    expect(res.status).toBe(400);
    const paths = res.body.error.details.map((d: { path: string }) => d.path);
    expect(paths).toEqual(expect.arrayContaining(["phone", ""])); // "" = the unrecognised-key issue at the root
  });
});

describe("/users/me/addresses", () => {
  it("adds, lists (default first), updates and removes addresses", async () => {
    const created = await request(app).post("/users/me/addresses").set(as(alice)).send(address);
    expect(created.status).toBe(201);
    expect(created.body.data.address).toMatchObject({ ...address, country: "IN", isDefault: true, line2: null });
    const id: string = created.body.data.address.id;

    await request(app).post("/users/me/addresses").set(as(alice)).send({ ...address, label: "Office" });
    const list = await request(app).get("/users/me/addresses").set(as(alice));
    expect(list.body.data.addresses.map((a: { label: string }) => a.label)).toEqual(["Home", "Office"]);

    const updated = await request(app)
      .put(`/users/me/addresses/${id}`)
      .set(as(alice))
      .send({ ...address, label: "Flat", latitude: 18.52, longitude: 73.86 });
    expect(updated.status).toBe(200);
    expect(updated.body.data.address).toMatchObject({ label: "Flat", latitude: 18.52 });

    const removed = await request(app).delete(`/users/me/addresses/${id}`).set(as(alice));
    expect(removed.status).toBe(204);
    const after = await request(app).get("/users/me/addresses").set(as(alice));
    expect(after.body.data.addresses).toHaveLength(1);
  });

  it("refuses half a coordinate", async () => {
    const res = await request(app).post("/users/me/addresses").set(as(alice)).send({ ...address, latitude: 18.5 });
    expect(res.status).toBe(400);
    expect(res.body.error.details[0].path).toBe("longitude");
  });

  it("answers 422 ADDRESS_LIMIT_REACHED past the limit", async () => {
    for (let i = 0; i < 3; i++) await request(app).post("/users/me/addresses").set(as(alice)).send({ ...address, label: `A${i}` });
    const res = await request(app).post("/users/me/addresses").set(as(alice)).send(address);
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe("ADDRESS_LIMIT_REACHED");
  });

  it("cannot touch another user's address: 404, not 403", async () => {
    const created = await request(app).post("/users/me/addresses").set(as(alice)).send(address);
    const id: string = created.body.data.address.id;

    const put = await request(app).put(`/users/me/addresses/${id}`).set(as(bob)).send({ ...address, label: "Mine now" });
    const del = await request(app).delete(`/users/me/addresses/${id}`).set(as(bob));
    expect([put.status, del.status]).toEqual([404, 404]);
    expect(put.body.error.code).toBe("ADDRESS_NOT_FOUND");
  });

  it("validates the id parameter", async () => {
    const res = await request(app).delete("/users/me/addresses/not-a-uuid").set(as(alice));
    expect(res.status).toBe(400);
  });
});

describe("GET /users/:id (admin)", () => {
  it("lets an admin read another profile, refuses customers, and 404s on unknown ids", async () => {
    await request(app).put("/users/me").set(as(alice)).send({ displayName: "Alice" });

    const asAdmin = await request(app).get(`/users/${alice}`).set(as(admin, "ADMIN"));
    expect(asAdmin.status).toBe(200);
    expect(asAdmin.body.data.profile.displayName).toBe("Alice");

    const asBob = await request(app).get(`/users/${alice}`).set(as(bob));
    expect(asBob.status).toBe(403);

    const missing = await request(app).get(`/users/${bob}`).set(as(admin, "ADMIN"));
    expect(missing.status).toBe(404);
    expect(missing.body.error.code).toBe("PROFILE_NOT_FOUND");
  });
});

describe("GET /internal/users/:userId/addresses/:id (checkout)", () => {
  it("returns the address only for its owner, 404 otherwise, with no identity headers needed", async () => {
    const created = await request(app).post("/users/me/addresses").set(as(alice)).send(address);
    const id: string = created.body.data.address.id;

    const mine = await request(app).get(`/internal/users/${alice}/addresses/${id}`);
    expect(mine.status).toBe(200);
    expect(mine.body.data.address).toMatchObject({ id, userId: alice, city: "Pune" });

    const notMine = await request(app).get(`/internal/users/${bob}/addresses/${id}`);
    expect(notMine.status).toBe(404);
    expect(notMine.body.error.code).toBe("ADDRESS_NOT_FOUND");
  });
});
