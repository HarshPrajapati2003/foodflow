import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createLogger } from "@foodflow/logger";
import { ServiceUnavailableError } from "@foodflow/common";
import { createApp } from "./app.js";
import { createDb } from "./db.js";
import type { AddressClient, AddressSnapshot, CartClient, CartSnapshot, ItemClient, ItemSummary, RestaurantClient, RestaurantSummary } from "./dependencies/clients.js";

// HTTP-level test: real app, real order_test_db, FAKES for the four upstreams.
const logger = createLogger({ serviceName: "order-service-test", pretty: false, level: "silent" });
const db = createDb(process.env["DATABASE_URL"] ?? "");
let app: ReturnType<typeof createApp>;

const alice = "0193e9c0-0000-7000-8000-00000000000a";
const bob = "0193e9c0-0000-7000-8000-00000000000b";
const admin = "0193e9c0-0000-7000-8000-0000000000ad";
const r1 = "0193e9c0-0000-7000-8000-0000000000f1";
const r2 = "0193e9c0-0000-7000-8000-0000000000f2";
const dal = "0193e9c0-0000-7000-8000-0000000000a1";
const rice = "0193e9c0-0000-7000-8000-0000000000a2";
const naan = "0193e9c0-0000-7000-8000-0000000000a3";
const home = "0193e9c0-0000-7000-8000-0000000000aa";
const as = (id: string, role = "CUSTOMER") => ({ "x-user-id": id, "x-user-role": role });

const fakes = {
  cart: { snapshot: null as CartSnapshot | null, cleared: [] as string[], clearFails: false },
  restaurants: { [r1]: { id: r1, ownerId: bob, status: "ACTIVE" } as RestaurantSummary, [r2]: { id: r2, ownerId: bob, status: "DRAFT" } as RestaurantSummary },
  items: {
    [dal]: { id: dal, restaurantId: r1, name: "Dal", priceMinor: 9900, currency: "INR", isAvailable: true } as ItemSummary,
    [rice]: { id: rice, restaurantId: r1, name: "Rice", priceMinor: 5900, currency: "INR", isAvailable: true } as ItemSummary,
    [naan]: { id: naan, restaurantId: r1, name: "Naan", priceMinor: 4000, currency: "INR", isAvailable: false } as ItemSummary,
  } as Record<string, ItemSummary>,
  itemsDown: false,
};
const address: AddressSnapshot = { id: home, label: "Home", line1: "12 Lake View", line2: null, city: "Pune", postalCode: "411001", country: "IN", latitude: null, longitude: null };

const cart: CartClient = {
  async get() { return fakes.cart.snapshot ?? { restaurantId: null, currency: null, lines: [] }; },
  async clear(userId) { if (fakes.cart.clearFails) throw new ServiceUnavailableError("cart-service"); fakes.cart.cleared.push(userId); },
};
const addresses: AddressClient = { async find(userId, id) { return userId === alice && id === home ? address : null; } };
const restaurants: RestaurantClient = { async find(id) { return fakes.restaurants[id as keyof typeof fakes.restaurants] ?? null; } };
const items: ItemClient = { async find(id) { if (fakes.itemsDown) throw new ServiceUnavailableError("menu-service"); return fakes.items[id] ?? null; } };

const fullCart = (): CartSnapshot => ({
  restaurantId: r1, currency: "INR",
  lines: [{ itemId: dal, name: "Dal", priceMinor: 9900, quantity: 2 }, { itemId: rice, name: "Rice", priceMinor: 5900, quantity: 1 }],
});

beforeAll(() => {
  app = createApp({ logger, db, clients: { cart, addresses, restaurants, items }, deliveryFeeMinor: 3000 });
});
beforeEach(async () => {
  await db.order.deleteMany();
  fakes.cart = { snapshot: fullCart(), cleared: [], clearFails: false };
  fakes.itemsDown = false;
  fakes.items[dal]!.priceMinor = 9900;
  fakes.restaurants[r1].status = "ACTIVE";
});
afterAll(async () => {
  await db.$disconnect();
});

describe("POST /orders (checkout)", () => {
  it("requires a customer identity and a strict body", async () => {
    expect((await request(app).post("/orders").send({ addressId: home })).status).toBe(401);
    expect((await request(app).post("/orders").set(as(bob, "RESTAURANT_OWNER")).send({ addressId: home })).status).toBe(403);
    const smuggled = await request(app).post("/orders").set(as(alice)).send({ addressId: home, totalMinor: 1 });
    expect(smuggled.status).toBe(400);
  });

  it("places the order from the cart with menu prices, snapshots the address, clears the cart", async () => {
    const res = await request(app).post("/orders").set(as(alice)).send({ addressId: home });
    expect(res.status).toBe(201);
    const order = res.body.data.order;
    expect(order).toMatchObject({ customerId: alice, restaurantId: r1, status: "CREATED", currency: "INR", subtotalMinor: 25700, deliveryFeeMinor: 3000, totalMinor: 28700 });
    expect(order.addressSnapshot).toEqual(address);
    expect(order.items).toHaveLength(2);
    expect(order.history).toHaveLength(1);
    expect(fakes.cart.cleared).toEqual([alice]);
    expect(res.headers["cache-control"]).toBe("no-store");
  });

  it("refuses an empty cart, an unknown address and a restaurant that is not ACTIVE", async () => {
    fakes.cart.snapshot = null;
    const empty = await request(app).post("/orders").set(as(alice)).send({ addressId: home });
    expect(empty.status).toBe(422);
    expect(empty.body.error.code).toBe("CART_EMPTY");

    fakes.cart.snapshot = fullCart();
    const badAddress = await request(app).post("/orders").set(as(alice)).send({ addressId: dal });
    expect(badAddress.body.error.code).toBe("UNKNOWN_ADDRESS");

    fakes.restaurants[r1].status = "SUSPENDED";
    const closed = await request(app).post("/orders").set(as(alice)).send({ addressId: home });
    expect(closed.body.error.code).toBe("RESTAURANT_UNAVAILABLE");
    expect(await db.order.count()).toBe(0);
  });

  it("the menu is the authority: sold-out lines are 422, repriced lines are 409 with the details", async () => {
    fakes.cart.snapshot = { ...fullCart(), lines: [...fullCart().lines, { itemId: naan, name: "Naan", priceMinor: 4000, quantity: 1 }] };
    const soldOut = await request(app).post("/orders").set(as(alice)).send({ addressId: home });
    expect(soldOut.status).toBe(422);
    expect(soldOut.body.error).toMatchObject({ code: "ITEM_UNAVAILABLE", details: { itemId: naan } });

    fakes.cart.snapshot = fullCart();
    fakes.items[dal]!.priceMinor = 12900;
    const repriced = await request(app).post("/orders").set(as(alice)).send({ addressId: home });
    expect(repriced.status).toBe(409);
    expect(repriced.body.error.code).toBe("PRICE_CHANGED");
    expect(repriced.body.error.details.changes).toEqual([{ itemId: dal, name: "Dal", cartPriceMinor: 9900, currentPriceMinor: 12900 }]);
    expect(fakes.cart.cleared).toEqual([]);
  });

  it("a failed cart clear does not fail the order; a dead menu-service does (503)", async () => {
    fakes.cart.clearFails = true;
    const res = await request(app).post("/orders").set(as(alice)).send({ addressId: home });
    expect(res.status).toBe(201);

    fakes.itemsDown = true;
    const down = await request(app).post("/orders").set(as(alice)).send({ addressId: home });
    expect(down.status).toBe(503);
    expect(down.body.error.details.dependency).toBe("menu-service");
  });
});

describe("GET /orders, GET /orders/:id, POST /orders/:id/cancel", () => {
  async function place(): Promise<string> {
    const res = await request(app).post("/orders").set(as(alice)).send({ addressId: home });
    expect(res.status).toBe(201);
    return res.body.data.order.id as string;
  }

  it("lists only the caller's orders, newest first; reads are ownership-scoped (admin excepted)", async () => {
    const first = await place();
    const second = await place();
    const list = await request(app).get("/orders").set(as(alice));
    expect(list.body.data.orders.map((o: { id: string }) => o.id)).toEqual([second, first]);
    expect((await request(app).get("/orders").set(as(bob))).body.data.orders).toEqual([]);

    expect((await request(app).get(`/orders/${first}`).set(as(alice))).status).toBe(200);
    const asBob = await request(app).get(`/orders/${first}`).set(as(bob));
    expect(asBob.status).toBe(404);
    expect(asBob.body.error.code).toBe("ORDER_NOT_FOUND");
    expect((await request(app).get(`/orders/${first}`).set(as(admin, "ADMIN"))).status).toBe(200);
  });

  it("cancels a CREATED order once, with a history row; a second cancel is an invalid transition", async () => {
    const id = await place();
    const res = await request(app).post(`/orders/${id}/cancel`).set(as(alice)).send({ reason: "changed my mind" });
    expect(res.status).toBe(200);
    expect(res.body.data.order.status).toBe("CANCELLED");
    expect(res.body.data.order.history.at(-1)).toMatchObject({ from: "CREATED", to: "CANCELLED", reason: "changed my mind", actorId: alice });

    const again = await request(app).post(`/orders/${id}/cancel`).set(as(alice)).send({});
    expect(again.status).toBe(409);
    expect(again.body.error).toMatchObject({ code: "INVALID_STATUS_TRANSITION", details: { from: "CANCELLED", to: "CANCELLED" } });

    expect((await request(app).post(`/orders/${id}/cancel`).set(as(bob)).send({})).status).toBe(404);
  });
});
