import { describe, expect, it } from "vitest";
import { loadConfig } from "./config.js";

const base = { SERVICE_NAME: "restaurant-service", DATABASE_URL: "postgresql://x:y@localhost:5433/restaurant_db" };

describe("restaurant-service config", () => {
  it("loads with defaults when only the required keys are set", () => {
    const env = loadConfig(base);
    expect(env.PORT).toBe(3000);
    expect(env.SHUTDOWN_TIMEOUT_MS).toBe(10_000);
  });

  it("rejects a non-positive shutdown timeout", () => {
    expect(() => loadConfig({ ...base, SHUTDOWN_TIMEOUT_MS: "0" })).toThrow();
  });

  it("rejects a DATABASE_URL that is not postgresql://", () => {
    expect(() => loadConfig({ ...base, DATABASE_URL: "mysql://x" })).toThrow();
  });
});
