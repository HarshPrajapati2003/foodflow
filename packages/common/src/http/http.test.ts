import express from "express";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { createLogger } from "@foodflow/logger";
import {
  errorHandler,
  healthRouter,
  NotFoundError,
  notFoundHandler,
  requestContext,
  validate,
} from "../index.js";

const logger = createLogger({ serviceName: "test", pretty: false, level: "silent" });

function buildApp() {
  const app = express();
  app.use(express.json({ limit: "1kb" }));
  app.use(requestContext(logger));
  app.use(
    healthRouter({
      checks: {
        good: () => undefined,
        bad: () => {
          throw new Error("db down");
        },
      },
    }),
  );

  app.post(
    "/echo",
    validate({ body: z.object({ name: z.string().min(1) }).strict() }),
    (req, res) => {
      res.json({ ok: true, got: req.validated?.body, requestId: req.id });
    },
  );

  app.get("/missing", () => {
    throw new NotFoundError("Order", "42");
  });

  app.get("/boom", () => {
    throw new TypeError("null deref");
  });

  app.use(notFoundHandler());
  app.use(errorHandler(logger));
  return app;
}

describe("common http", () => {
  it("live probe never depends on checks", async () => {
    const res = await request(buildApp()).get("/health/live");
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("ok");
  });

  it("ready probe reports each check and returns 503 on failure", async () => {
    const res = await request(buildApp()).get("/health/ready");
    expect(res.status).toBe(503);
    expect(res.body.checks.good.status).toBe("ok");
    expect(res.body.checks.bad.status).toBe("fail");
    expect(res.body.checks.bad.error).toBe("db down");
  });

  it("echoes x-request-id and exposes validated body", async () => {
    const res = await request(buildApp())
      .post("/echo")
      .set("x-request-id", "req-123")
      .send({ name: "pizza" });
    expect(res.status).toBe(200);
    expect(res.headers["x-request-id"]).toBe("req-123");
    expect(res.body.got).toEqual({ name: "pizza" });
    expect(res.body.requestId).toBe("req-123");
  });

  it("rejects invalid and unknown fields with a stable error shape", async () => {
    const res = await request(buildApp()).post("/echo").send({ name: "", role: "admin" });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("VALIDATION_ERROR");
    expect(res.body.error.details.length).toBeGreaterThanOrEqual(2);
    expect(typeof res.body.error.requestId).toBe("string");
  });

  it("maps operational errors to their status and code", async () => {
    const res = await request(buildApp()).get("/missing");
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe("ORDER_NOT_FOUND");
    expect(res.body.error.message).toBe("Order 42 not found");
  });

  it("hides internals for unexpected errors", async () => {
    const res = await request(buildApp()).get("/boom");
    expect(res.status).toBe(500);
    expect(res.body.error.code).toBe("INTERNAL_ERROR");
    expect(res.body.error.message).not.toContain("null deref");
  });

  it("maps body-parser errors to their own status", async () => {
    const tooLarge = await request(buildApp()).post("/echo").send({ name: "x".repeat(2000) });
    expect(tooLarge.status).toBe(413);
    expect(tooLarge.body.error.code).toBe("PAYLOAD_TOO_LARGE");

    const malformed = await request(buildApp())
      .post("/echo")
      .set("content-type", "application/json")
      .send("{ not json");
    expect(malformed.status).toBe(400);
    expect(malformed.body.error.code).toBe("MALFORMED_BODY");
  });

  it("returns 404 for unknown routes", async () => {
    const res = await request(buildApp()).get("/nope");
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe("ROUTE_NOT_FOUND");
  });
});
