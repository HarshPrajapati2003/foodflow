import { describe, expect, it } from "vitest";
import { buildRoutes, matchRoute } from "./routes.js";

const routes = buildRoutes({ AUTH_SERVICE_URL: "http://auth:4001", RESTAURANT_SERVICE_URL: "http://rest:4003" });

describe("matchRoute", () => {
  it("picks the longest matching prefix", () => {
    expect(matchRoute(routes, "/auth/me")?.auth).toBe("required");
    expect(matchRoute(routes, "/auth/login")?.auth).toBe("public");
    expect(matchRoute(routes, "/auth")?.auth).toBe("public");
  });

  it("matches on segment boundaries only", () => {
    expect(matchRoute(routes, "/auth/mesh")?.auth).toBe("public"); // not "/auth/me"
    expect(matchRoute(routes, "/authors")).toBeUndefined();
    expect(matchRoute(routes, "/restaurants/42/menu")?.target).toBe("http://rest:4003");
  });

  it("returns undefined for anything not in the table", () => {
    expect(matchRoute(routes, "/")).toBeUndefined();
    expect(matchRoute(routes, "/health/live")).toBeUndefined();
    expect(matchRoute(routes, "/orders")).toBeUndefined();
  });
});
