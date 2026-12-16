import { describe, expect, it } from "vitest";
import { buildRoutes, matchRoute } from "./routes.js";

const routes = buildRoutes({
  AUTH_SERVICE_URL: "http://auth:4001",
  RESTAURANT_SERVICE_URL: "http://rest:4003",
  USER_SERVICE_URL: "http://user:4002",
    MENU_SERVICE_URL: "http://menu:4004",
    CART_SERVICE_URL: "http://cart:4005",
    ORDER_SERVICE_URL: "http://order:4006",
    PAYMENT_SERVICE_URL: "http://payment:4007",
  AUTH_RATE_LIMIT: 10,
  AUTH_RATE_LIMIT_WINDOW_SECONDS: 60,
});

describe("matchRoute", () => {
  it("picks the longest matching prefix", () => {
    expect(matchRoute(routes, "GET", "/auth/me")?.auth).toBe("required");
    expect(matchRoute(routes, "POST", "/auth/login")?.auth).toBe("public");
    expect(matchRoute(routes, "GET", "/auth")?.auth).toBe("public");
    expect(matchRoute(routes, "GET", "/auth/admin/users")?.roles).toEqual(["ADMIN"]);
    expect(matchRoute(routes, "PUT", "/users/me/addresses/1")?.roles).toBeUndefined(); // own data: any role
    expect(matchRoute(routes, "GET", "/users/0193e9c0-0000-7000-8000-00000000000a")?.roles).toEqual(["ADMIN"]);
  });

  it("matches on segment boundaries only", () => {
    expect(matchRoute(routes, "GET", "/auth/mesh")?.auth).toBe("public"); // not "/auth/me"
    expect(matchRoute(routes, "GET", "/authors")).toBeUndefined();
    expect(matchRoute(routes, "GET", "/restaurants/42/menu")?.target).toBe("http://rest:4003");
  });

  it("prefers a method-specific rule over a generic one at the same prefix", () => {
    expect(matchRoute(routes, "GET", "/restaurants")?.auth).toBe("optional");
    expect(matchRoute(routes, "POST", "/restaurants")?.roles).toEqual(["RESTAURANT_OWNER", "ADMIN"]);
    expect(matchRoute(routes, "DELETE", "/restaurants/7")?.auth).toBe("required");
    expect(matchRoute(routes, "GET", "/restaurants/mine")?.roles).toEqual(["RESTAURANT_OWNER"]);
    expect(matchRoute(routes, "PATCH", "/restaurants/7/status")?.roles).toEqual(["RESTAURANT_OWNER", "ADMIN"]);
    expect(matchRoute(routes, "GET", "/menus/7")).toMatchObject({ target: "http://menu:4004", auth: "optional" });
    expect(matchRoute(routes, "POST", "/menus/7/items")?.roles).toEqual(["RESTAURANT_OWNER"]);
    expect(matchRoute(routes, "GET", "/internal/restaurants/7")).toBeUndefined(); // never routed
    expect(matchRoute(routes, "PUT", "/cart/items/7")).toMatchObject({ target: "http://cart:4005", auth: "required" });
  });

  it("gives credential endpoints their own sliding-window policy", () => {
    expect(matchRoute(routes, "POST", "/auth/login")?.rateLimit?.algorithm).toBe("sliding-window");
    expect(matchRoute(routes, "POST", "/auth/refresh")?.rateLimit).toBeUndefined();
  });

  it("returns undefined for anything not in the table", () => {
    expect(matchRoute(routes, "GET", "/")).toBeUndefined();
    expect(matchRoute(routes, "GET", "/health/live")).toBeUndefined();
    expect(matchRoute(routes, "POST", "/deliveries")).toBeUndefined();
    expect(matchRoute(routes, "POST", "/payments")?.roles).toEqual(["CUSTOMER"]);
    expect(matchRoute(routes, "GET", "/payments/1")?.roles).toBeUndefined();
  });
});
