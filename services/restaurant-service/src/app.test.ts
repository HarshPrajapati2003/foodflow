import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createLogger } from "@foodflow/logger";
import { createApp } from "./app.js";
import { createDb } from "./db.js";

// HTTP-level integration test: real app, real validation, real restaurant_test_db.
// Identity arrives as the headers the gateway stamps; the service trusts them.
const logger = createLogger({ serviceName: "restaurant-service-test", pretty: false, level: "silent" });
const db = createDb(process.env["DATABASE_URL"] ?? "");
let app: ReturnType<typeof createApp>;

const owner = "0193e9c0-0000-7000-8000-00000000000a";
const otherOwner = "0193e9c0-0000-7000-8000-00000000000b";
const customer = "0193e9c0-0000-7000-8000-00000000000c";
const admin = "0193e9c0-0000-7000-8000-0000000000ad";
const as = (id: string, role: string) => ({ "x-user-id": id, "x-user-role": role });
const body = {
  name: "Tandoor House",
  cuisines: ["Indian", "mughlai"],
  addressLine1: "5 FC Road",
  city: "Pune",
  postalCode: "411004",
  latitude: 18.52,
  longitude: 73.84,
};

/** Create as `owner` and optionally publish; returns the id. */
async function create(by = owner, publish = false, over: Record<string, unknown> = {}): Promise<string> {
  const res = await request(app).post("/restaurants").set(as(by, "RESTAURANT_OWNER")).send({ ...body, ...over });
  expect(res.status).toBe(201);
  const id: string = res.body.data.restaurant.id;
  if (publish) {
    const pub = await request(app).patch(`/restaurants/${id}/status`).set(as(by, "RESTAURANT_OWNER")).send({ status: "ACTIVE" });
    expect(pub.status).toBe(200);
  }
  return id;
}

beforeAll(() => {
  app = createApp({ logger, db });
});

beforeEach(async () => {
  await db.restaurant.deleteMany();
});

afterAll(async () => {
  await db.$disconnect();
});

describe("health and envelope", () => {
  it("GET /health/live is ok", async () => {
    const res = await request(app).get("/health/live");
    expect(res.status).toBe(200);
  });

  it("unknown routes return the standard 404 shape", async () => {
    const res = await request(app).get("/nope");
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe("ROUTE_NOT_FOUND");
  });

  it("rejects bodies over the size limit", async () => {
    const res = await request(app).post("/restaurants").set(as(owner, "RESTAURANT_OWNER")).send({ pad: "x".repeat(150_000) });
    expect(res.status).toBe(413);
  });
});

describe("POST /restaurants", () => {
  it("is 401 anonymous, 403 for customers AND admins, 201 for an owner", async () => {
    expect((await request(app).post("/restaurants").send(body)).status).toBe(401);
    expect((await request(app).post("/restaurants").set(as(customer, "CUSTOMER")).send(body)).status).toBe(403);
    expect((await request(app).post("/restaurants").set(as(admin, "ADMIN")).send(body)).status).toBe(403);

    const res = await request(app).post("/restaurants").set(as(owner, "RESTAURANT_OWNER")).send(body);
    expect(res.status).toBe(201);
    expect(res.body.data.restaurant).toMatchObject({
      ownerId: owner,
      status: "DRAFT",
      cuisines: ["indian", "mughlai"],
      country: "IN",
      opensAt: "09:00",
      description: null,
    });
    expect(res.body.data.restaurant.slug).toMatch(/^tandoor-house-[0-9a-f]{6}$/);
  });

  it("refuses ownerId/status/slug in the body and validates coordinates and hours", async () => {
    const smuggle = await request(app)
      .post("/restaurants")
      .set(as(owner, "RESTAURANT_OWNER"))
      .send({ ...body, ownerId: otherOwner, status: "ACTIVE" });
    expect(smuggle.status).toBe(400);
    expect(smuggle.body.error.details.map((d: { path: string }) => d.path)).toContain("");

    const bad = await request(app)
      .post("/restaurants")
      .set(as(owner, "RESTAURANT_OWNER"))
      .send({ ...body, latitude: 95, opensAt: "9am" });
    expect(bad.status).toBe(400);
    const paths = bad.body.error.details.map((d: { path: string }) => d.path);
    expect(paths).toEqual(expect.arrayContaining(["latitude", "opensAt"]));
  });
});

describe("visibility", () => {
  it("lists only ACTIVE restaurants publicly, filtered by city, keyset-paginated", async () => {
    await create(owner, false, { name: "Draft Only" });
    const a = await create(owner, true, { name: "Alpha" });
    const b = await create(owner, true, { name: "Beta" });
    const c = await create(otherOwner, true, { name: "Gamma", city: "Mumbai" });

    const all = await request(app).get("/restaurants");
    expect(all.status).toBe(200);
    expect(all.headers["cache-control"]).toBe("public, max-age=30");
    expect(all.body.data.restaurants.map((r: { id: string }) => r.id)).toEqual([a, b, c]);
    expect(all.body.meta.nextCursor).toBeNull();

    const pune = await request(app).get("/restaurants").query({ city: "pune" }); // case-insensitive
    expect(pune.body.data.restaurants.map((r: { id: string }) => r.id)).toEqual([a, b]);

    const page1 = await request(app).get("/restaurants").query({ limit: 2 });
    expect(page1.body.data.restaurants.map((r: { id: string }) => r.id)).toEqual([a, b]);
    expect(page1.body.meta.nextCursor).toBe(b);
    const page2 = await request(app).get("/restaurants").query({ limit: 2, cursor: page1.body.meta.nextCursor });
    expect(page2.body.data.restaurants.map((r: { id: string }) => r.id)).toEqual([c]);
    expect(page2.body.meta.nextCursor).toBeNull();
  });

  it("rejects unknown query keys and out-of-range limits", async () => {
    expect((await request(app).get("/restaurants").query({ citty: "Pune" })).status).toBe(400);
    expect((await request(app).get("/restaurants").query({ limit: 500 })).status).toBe(400);
  });

  it("shows a DRAFT to its owner and to admins, 404 to everyone else", async () => {
    const id = await create();
    expect((await request(app).get(`/restaurants/${id}`)).status).toBe(404);
    expect((await request(app).get(`/restaurants/${id}`).set(as(customer, "CUSTOMER"))).status).toBe(404);
    expect((await request(app).get(`/restaurants/${id}`).set(as(otherOwner, "RESTAURANT_OWNER"))).status).toBe(404);
    const mine = await request(app).get(`/restaurants/${id}`).set(as(owner, "RESTAURANT_OWNER"));
    expect(mine.status).toBe(200);
    expect(mine.headers["cache-control"]).toBe("no-store");
    expect((await request(app).get(`/restaurants/${id}`).set(as(admin, "ADMIN"))).status).toBe(200);
  });

  it("GET /restaurants/mine lists the owner's restaurants in every status", async () => {
    await create(owner, false, { name: "One" });
    await create(owner, true, { name: "Two" });
    await create(otherOwner, true, { name: "Theirs" });
    const res = await request(app).get("/restaurants/mine").set(as(owner, "RESTAURANT_OWNER"));
    expect(res.status).toBe(200);
    expect(res.body.data.restaurants.map((r: { name: string }) => r.name)).toEqual(["One", "Two"]);
    expect((await request(app).get("/restaurants/mine").set(as(customer, "CUSTOMER"))).status).toBe(403);
  });
});

describe("ownership", () => {
  it("another owner gets 404, never 403, on update and delete", async () => {
    const id = await create();
    const put = await request(app).put(`/restaurants/${id}`).set(as(otherOwner, "RESTAURANT_OWNER")).send({ ...body, name: "Stolen" });
    const del = await request(app).delete(`/restaurants/${id}`).set(as(otherOwner, "RESTAURANT_OWNER"));
    expect([put.status, del.status]).toEqual([404, 404]);
    expect(put.body.error.code).toBe("RESTAURANT_NOT_FOUND");

    const still = await request(app).get(`/restaurants/${id}`).set(as(owner, "RESTAURANT_OWNER"));
    expect(still.body.data.restaurant.name).toBe("Tandoor House");
  });

  it("PUT replaces the record but keeps the slug", async () => {
    const id = await create();
    const before = await request(app).get(`/restaurants/${id}`).set(as(owner, "RESTAURANT_OWNER"));
    const res = await request(app)
      .put(`/restaurants/${id}`)
      .set(as(owner, "RESTAURANT_OWNER"))
      .send({ ...body, name: "Tandoor Palace", description: "Now bigger" });
    expect(res.status).toBe(200);
    expect(res.body.data.restaurant).toMatchObject({ name: "Tandoor Palace", description: "Now bigger", slug: before.body.data.restaurant.slug });
  });
});

describe("GET /internal/restaurants/:id", () => {
  it("answers id, owner and status for any state, without visibility rules, and 404 for unknown ids", async () => {
    const id = await create();
    const res = await request(app).get(`/internal/restaurants/${id}`); // no identity headers at all
    expect(res.status).toBe(200);
    expect(res.body.data.restaurant).toEqual({ id, ownerId: owner, status: "DRAFT" });
    expect(res.headers["cache-control"]).toBe("no-store");
    expect((await request(app).get(`/internal/restaurants/${admin}`)).status).toBe(404);
  });
});

describe("lifecycle", () => {
  it("owner publishes a draft; only an admin suspends and reinstates; wrong moves are 409", async () => {
    const id = await create();
    const url = `/restaurants/${id}/status`;

    const ownerSuspend = await request(app).patch(url).set(as(owner, "RESTAURANT_OWNER")).send({ status: "SUSPENDED" });
    expect(ownerSuspend.status).toBe(409);
    expect(ownerSuspend.body.error.code).toBe("INVALID_STATUS_TRANSITION");

    const adminPublish = await request(app).patch(url).set(as(admin, "ADMIN")).send({ status: "ACTIVE" });
    expect(adminPublish.status).toBe(409); // publishing is the owner's decision

    const publish = await request(app).patch(url).set(as(owner, "RESTAURANT_OWNER")).send({ status: "ACTIVE" });
    expect(publish.status).toBe(200);
    expect(publish.body.data.restaurant.status).toBe("ACTIVE");

    const suspend = await request(app).patch(url).set(as(admin, "ADMIN")).send({ status: "SUSPENDED" });
    expect(suspend.body.data.restaurant.status).toBe("SUSPENDED");
    expect((await request(app).get(`/restaurants/${id}`)).status).toBe(404); // gone from the public

    const ownerUnsuspend = await request(app).patch(url).set(as(owner, "RESTAURANT_OWNER")).send({ status: "ACTIVE" });
    expect(ownerUnsuspend.status).toBe(409);
    const reinstate = await request(app).patch(url).set(as(admin, "ADMIN")).send({ status: "ACTIVE" });
    expect(reinstate.body.data.restaurant.status).toBe("ACTIVE");

    expect((await request(app).patch(url).set(as(customer, "CUSTOMER")).send({ status: "ACTIVE" })).status).toBe(403);
    expect((await request(app).patch(url).set(as(owner, "RESTAURANT_OWNER")).send({ status: "GONE" })).status).toBe(400);
  });

  it("deletes a draft (204) but refuses to delete a published restaurant (409)", async () => {
    const draft = await create(owner, false);
    expect((await request(app).delete(`/restaurants/${draft}`).set(as(owner, "RESTAURANT_OWNER"))).status).toBe(204);
    expect((await request(app).get(`/restaurants/${draft}`).set(as(owner, "RESTAURANT_OWNER"))).status).toBe(404);

    const live = await create(owner, true);
    const res = await request(app).delete(`/restaurants/${live}`).set(as(owner, "RESTAURANT_OWNER"));
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("RESTAURANT_NOT_DRAFT");
  });
});
