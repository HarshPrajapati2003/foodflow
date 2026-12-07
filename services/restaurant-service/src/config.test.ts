import { describe, expect, it } from "vitest";
import { loadConfig } from "./config.js";

describe("restaurant-service config", () => {
  it("loads with defaults when only SERVICE_NAME is set", () => {
    const env = loadConfig({ SERVICE_NAME: "restaurant-service" });
    expect(env.PORT).toBe(3000);
    expect(env.SHUTDOWN_TIMEOUT_MS).toBe(10_000);
  });

  it("rejects a non-positive shutdown timeout", () => {
    expect(() => loadConfig({ SERVICE_NAME: "restaurant-service", SHUTDOWN_TIMEOUT_MS: "0" })).toThrow();
  });
});
