import { describe, expect, it } from "vitest";
import { loadConfig } from "./config.js";

const base = {
  SERVICE_NAME: "menu-service",
  DATABASE_URL: "postgresql://x:y@localhost:5433/menu_db",
  REDIS_URL: "redis://localhost:6379",
  RESTAURANT_SERVICE_URL: "http://restaurant-service:4003",
};

describe("menu-service config", () => {
  it("loads with defaults", () => {
    const env = loadConfig(base);
    expect(env.MENU_CACHE_TTL_SECONDS).toBe(60);
    expect(env.INTERNAL_CALL_TIMEOUT_MS).toBe(2_000);
  });

  it("rejects a cache TTL of zero and a non-URL restaurant service address", () => {
    expect(() => loadConfig({ ...base, MENU_CACHE_TTL_SECONDS: "0" })).toThrow();
    expect(() => loadConfig({ ...base, RESTAURANT_SERVICE_URL: "restaurant-service" })).toThrow();
  });
});
