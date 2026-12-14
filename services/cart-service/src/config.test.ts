import { describe, expect, it } from "vitest";
import { loadConfig } from "./config.js";

const base = { SERVICE_NAME: "cart-service", REDIS_URL: "redis://localhost:6379", MENU_SERVICE_URL: "http://menu:4004" };

describe("cart-service config", () => {
  it("defaults to a seven-day sliding TTL", () => {
    expect(loadConfig(base).CART_TTL_SECONDS).toBe(604_800);
  });

  it("rejects a TTL under a minute and a non-redis URL", () => {
    expect(() => loadConfig({ ...base, CART_TTL_SECONDS: "30" })).toThrow();
    expect(() => loadConfig({ ...base, REDIS_URL: "localhost:6379" })).toThrow();
  });
});
