import { describe, expect, it } from "vitest";
import { baseEnvSchema, EnvValidationError, loadEnv } from "./index.js";

describe("loadEnv", () => {
  it("applies defaults and coerces numeric values", () => {
    const env = loadEnv(baseEnvSchema, { SERVICE_NAME: "order-service", PORT: "4001" });
    expect(env).toEqual({
      NODE_ENV: "development",
      SERVICE_NAME: "order-service",
      PORT: 4001,
      LOG_LEVEL: "info",
    });
  });

  it("fails fast and reports every issue at once", () => {
    expect(() => loadEnv(baseEnvSchema, { PORT: "not-a-number", LOG_LEVEL: "loud" })).toThrow(
      EnvValidationError,
    );
    try {
      loadEnv(baseEnvSchema, { PORT: "not-a-number", LOG_LEVEL: "loud" });
    } catch (err) {
      const e = err as EnvValidationError;
      expect(e.issues.some((i) => i.startsWith("SERVICE_NAME"))).toBe(true);
      expect(e.issues.some((i) => i.startsWith("PORT"))).toBe(true);
      expect(e.issues.some((i) => i.startsWith("LOG_LEVEL"))).toBe(true);
    }
  });

  it("lets services extend the base schema", () => {
    const schema = baseEnvSchema.extend({ DATABASE_URL: baseEnvSchema.shape.SERVICE_NAME });
    const env = loadEnv(schema, { SERVICE_NAME: "x", DATABASE_URL: "postgres://..." });
    expect(env.DATABASE_URL).toBe("postgres://...");
  });
});
