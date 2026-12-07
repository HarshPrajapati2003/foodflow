import request from "supertest";
import { describe, expect, it } from "vitest";
import { createLogger } from "@foodflow/logger";
import { createApp } from "./app.js";

const logger = createLogger({ serviceName: "restaurant-service-test", pretty: false, level: "silent" });

describe("restaurant-service app", () => {
  it("GET /health/live returns ok without any checks", async () => {
    const res = await request(createApp({ logger })).get("/health/live");
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("ok");
  });

  it("GET /health/ready returns 503 when a check fails", async () => {
    const app = createApp({
      logger,
      readinessChecks: {
        lifecycle: () => {
          throw new Error("shutting down");
        },
      },
    });
    const res = await request(app).get("/health/ready");
    expect(res.status).toBe(503);
    expect(res.body.checks.lifecycle.error).toBe("shutting down");
  });

  it("GET /restaurants returns the placeholder payload with a request id", async () => {
    const res = await request(createApp({ logger })).get("/restaurants");
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual([]);
    expect(res.headers["x-request-id"]).toBeDefined();
  });

  it("unknown routes return the standard 404 shape", async () => {
    const res = await request(createApp({ logger })).get("/nope");
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe("ROUTE_NOT_FOUND");
  });

  it("rejects bodies over the size limit", async () => {
    const big = { pad: "x".repeat(150_000) };
    const res = await request(createApp({ logger })).post("/restaurants").send(big);
    expect(res.status).toBe(413);
  });
});
