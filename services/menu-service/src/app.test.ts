import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createLogger } from "@foodflow/logger";
import { ServiceUnavailableError } from "@foodflow/common";
import { createApp } from "./app.js";
import { createDb } from "./db.js";
import { RedisCache } from "./menu/cache.js";
import { createRedis } from "./redis.js";
import type { RestaurantLookup, RestaurantSummary } from "./restaurants/restaurant-lookup.js";

// Integration test: real menu_test_db, real Redis (db 1), FAKE restaurant-service.
// The lookup is an interface, so the test scripts what restaurant-service would say.
const logger = createLogger({ serviceName: "menu-service-test", pretty: false, level: "silent" });
const db = createDb(process.env["DATABASE_URL"] ?? "");
const redis = createRedis(process.env["REDIS_URL"] ?? "");

const owner = "0193e9c0-0000-7000-8000-00000000000a";
const otherOwner = "0193e9c0-0000-7000-8000-00000000000b";
const customer = "0193e9c0-0000-7000-8000-00000000000c";
const live = "0193e9c0-0000-7000-8000-0000000000f1"; // ACTIVE, owned by `owner`
const draft = "0193e9c0-0000-7000-8000-0000000000f2"; // DRAFT, owned by `owner`
const ghost = "0193e9c0-0000-7000-8000-0000000000f9"; // does not exist

class FakeLookup implements RestaurantLookup {
  down = false;
  calls = 0;
  rows: Record<string, RestaurantSummary> = {
    [live]: { id: live, ownerId: owner, status: "ACTIVE" },
    [draft]: { id: draft, ownerId: owner, status: "DRAFT" },
  };
  async find(id: string): Promise<RestaurantSummary | null> {
    this.calls++;
    if (this.down) throw new ServiceUnavailableError("restaurant-service");
    return this.rows[id] ?? null;
  }
}
const lookup = new FakeLookup();
const as = (id: string, role = "RESTAURANT_OWNER") => ({ "x-user-id": id, "x-user-role": role });
let app: ReturnType<typeof createApp>;

beforeAll(async () => {
  // The connection is fail-fast (no offline queue), so a command issued before
  // it is ready rejects instead of waiting. Production tolerates that (a miss);
  // the test's flushdb must not.
  if (redis.status !== "ready") await new Promise<void>((resolve) => redis.once("ready", () => resolve()));
  app = createApp({
    logger,
    db,
    cache: new RedisCache(redis, logger),
    restaurants: lookup,
    cacheOptions: { menuTtlSeconds: 60, restaurantTtlSeconds: 30 },
  });
});

beforeEach(async () => {
  await db.menuCategory.deleteMany(); // cascades to items
  await redis.flushdb();
  lookup.down = false;
  lookup.calls = 0;
});

afterAll(async () => {
  await redis.quit();
  await db.$disconnect();
});

async function category(name = "Starters", restaurantId = live, by = owner): Promise<string> {
  const res = await request(app).post(`/menus/${restaurantId}/categories`).set(as(by)).send({ name });
  expect(res.status).toBe(201);
  return res.body.data.category.id;
}

describe("ownership through the restaurant lookup", () => {
  it("401 anonymous, 403 customer, 404 for another owner (the restaurant 'does not exist' for them)", async () => {
    expect((await request(app).post(`/menus/${live}/categories`).send({ name: "x" })).status).toBe(401);
    expect((await request(app).post(`/menus/${live}/categories`).set(as(customer, "CUSTOMER")).send({ name: "x" })).status).toBe(403);
    const other = await request(app).post(`/menus/${live}/categories`).set(as(otherOwner)).send({ name: "x" });
    expect(other.status).toBe(404);
    expect(other.body.error.code).toBe("RESTAURANT_NOT_FOUND");
    expect((await request(app).post(`/menus/${ghost}/categories`).set(as(owner)).send({ name: "x" })).status).toBe(404);
  });

  it("answers 503, not 404, when restaurant-service is down", async () => {
    lookup.down = true;
    const res = await request(app).post(`/menus/${live}/categories`).set(as(owner)).send({ name: "x" });
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe("SERVICE_UNAVAILABLE");
    expect((await request(app).get(`/menus/${live}`)).status).toBe(503);
  });

  it("caches the restaurant summary, so repeated calls do not hit restaurant-service", async () => {
    await category("A");
    await category("B");
    await request(app).get(`/menus/${live}`);
    expect(lookup.calls).toBe(1);
    // ...but never caches "not found"
    await request(app).get(`/menus/${ghost}`);
    await request(app).get(`/menus/${ghost}`);
    expect(lookup.calls).toBe(3);
  });
});

describe("categories and items", () => {
  it("creates, renames and deletes a category; duplicate names are 409", async () => {
    const id = await category("Starters");
    expect((await request(app).post(`/menus/${live}/categories`).set(as(owner)).send({ name: " starters " })).status).toBe(201); // different string
    const dup = await request(app).post(`/menus/${live}/categories`).set(as(owner)).send({ name: "Starters" });
    expect(dup.status).toBe(409);
    expect(dup.body.error.code).toBe("CATEGORY_EXISTS");

    const renamed = await request(app).put(`/menus/${live}/categories/${id}`).set(as(owner)).send({ name: "Appetisers", sortOrder: 5 });
    expect(renamed.body.data.category).toMatchObject({ name: "Appetisers", sortOrder: 5 });
    expect((await request(app).delete(`/menus/${live}/categories/${id}`).set(as(owner))).status).toBe(204);
    expect((await request(app).delete(`/menus/${live}/categories/${id}`).set(as(owner))).status).toBe(404);
  });

  it("creates items with integer prices, refuses floats and categories of other restaurants", async () => {
    const cat = await category();
    const item = await request(app)
      .post(`/menus/${live}/items`)
      .set(as(owner))
      .send({ categoryId: cat, name: "Paneer Tikka", priceMinor: 24900, isVeg: true });
    expect(item.status).toBe(201);
    expect(item.body.data.item).toMatchObject({ priceMinor: 24900, currency: "INR", isAvailable: true, restaurantId: live });

    const float = await request(app).post(`/menus/${live}/items`).set(as(owner)).send({ categoryId: cat, name: "x", priceMinor: 249.5 });
    expect(float.status).toBe(400);

    const draftCat = await category("Mains", draft);
    const wrong = await request(app).post(`/menus/${live}/items`).set(as(owner)).send({ categoryId: draftCat, name: "x", priceMinor: 100 });
    expect(wrong.status).toBe(422);
    expect(wrong.body.error.code).toBe("UNKNOWN_CATEGORY");
  });

  it("toggles availability and deletes items; a category delete cascades", async () => {
    const cat = await category();
    const created = await request(app).post(`/menus/${live}/items`).set(as(owner)).send({ categoryId: cat, name: "Dal", priceMinor: 9900 });
    const id: string = created.body.data.item.id;

    const soldOut = await request(app).patch(`/menus/${live}/items/${id}/availability`).set(as(owner)).send({ isAvailable: false });
    expect(soldOut.body.data.item.isAvailable).toBe(false);

    await request(app).delete(`/menus/${live}/categories/${cat}`).set(as(owner));
    expect(await db.menuItem.count()).toBe(0);
  });
});

describe("GET /internal/items/:id", () => {
  it("returns the snapshot facts without identity, straight from the database, and 404 for unknown ids", async () => {
    const cat = await category();
    const created = await request(app).post(`/menus/${live}/items`).set(as(owner)).send({ categoryId: cat, name: "Dal", priceMinor: 9900 });
    const id: string = created.body.data.item.id;
    const res = await request(app).get(`/internal/items/${id}`);
    expect(res.status).toBe(200);
    expect(res.body.data.item).toEqual({ id, restaurantId: live, name: "Dal", priceMinor: 9900, currency: "INR", isAvailable: true });
    expect((await request(app).get(`/internal/items/${ghost}`)).status).toBe(404);
  });
});

describe("public menu with cache-aside", () => {
  it("MISS, then HIT, then MISS again after a write", async () => {
    const cat = await category();
    await request(app).post(`/menus/${live}/items`).set(as(owner)).send({ categoryId: cat, name: "Dal", priceMinor: 9900 });

    const first = await request(app).get(`/menus/${live}`);
    expect(first.status).toBe(200);
    expect(first.headers["x-cache"]).toBe("MISS");
    expect(first.headers["cache-control"]).toBe("public, max-age=30");
    expect(first.body.data.menu.categories[0].items[0].name).toBe("Dal");

    const second = await request(app).get(`/menus/${live}`);
    expect(second.headers["x-cache"]).toBe("HIT");
    expect(second.body).toEqual(first.body);

    await request(app).post(`/menus/${live}/items`).set(as(owner)).send({ categoryId: cat, name: "Rice", priceMinor: 5900 });
    const third = await request(app).get(`/menus/${live}`);
    expect(third.headers["x-cache"]).toBe("MISS");
    expect(third.body.data.menu.categories[0].items).toHaveLength(2);
  });

  it("a draft's menu is 404 to the public but visible (no-store) to its owner", async () => {
    await category("Mains", draft);
    expect((await request(app).get(`/menus/${draft}`)).status).toBe(404);
    expect((await request(app).get(`/menus/${draft}`).set(as(customer, "CUSTOMER"))).status).toBe(404);
    const mine = await request(app).get(`/menus/${draft}`).set(as(owner));
    expect(mine.status).toBe(200);
    expect(mine.headers["cache-control"]).toBe("no-store");
  });

  it("keeps serving from the database when Redis is unreachable", async () => {
    const deadRedis = createRedis("redis://127.0.0.1:1");
    deadRedis.on("error", () => {}); // expected; keep the test output clean
    const degraded = createApp({
      logger,
      db,
      cache: new RedisCache(deadRedis, logger),
      restaurants: lookup,
      cacheOptions: { menuTtlSeconds: 60, restaurantTtlSeconds: 30 },
    });
    await category();
    const res = await request(degraded).get(`/menus/${live}`);
    expect(res.status).toBe(200);
    expect(res.headers["x-cache"]).toBe("MISS");
    expect(res.body.data.menu.categories).toHaveLength(1);
    deadRedis.disconnect();
  });
});
