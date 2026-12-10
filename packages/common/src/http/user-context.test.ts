import express from "express";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { createLogger } from "@foodflow/logger";
import { errorHandler, requestContext, requireRole, requireUser, userContext } from "../index.js";

const logger = createLogger({ serviceName: "test", pretty: false, level: "silent" });

function buildApp() {
  const app = express();
  app.use(requestContext(logger));
  app.use(userContext());
  app.get("/whoami", (req, res) => {
    res.json({ user: req.user ?? null });
  });
  app.get("/private", requireUser(), (req, res) => {
    res.json({ id: req.user?.id });
  });
  app.use(errorHandler(logger));
  return app;
}

describe("userContext / requireUser", () => {
  it("exposes the gateway identity headers as req.user", async () => {
    const res = await request(buildApp())
      .get("/whoami")
      .set("x-user-id", "u-1")
      .set("x-user-role", "CUSTOMER");
    expect(res.body).toEqual({ user: { id: "u-1", role: "CUSTOMER" } });
  });

  it("leaves req.user undefined when either header is missing", async () => {
    const res = await request(buildApp()).get("/whoami").set("x-user-id", "u-1");
    expect(res.body).toEqual({ user: null });
  });

  it("requireUser answers 401 in the standard error shape for anonymous callers", async () => {
    const res = await request(buildApp()).get("/private");
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe("UNAUTHORIZED");
    expect(res.body.error.requestId).toBeTypeOf("string");
  });
});

describe("requireRole", () => {
  function roleApp() {
    const app = express();
    app.use(requestContext(logger));
    app.use(userContext());
    app.post("/owners-only", requireRole("RESTAURANT_OWNER", "ADMIN"), (_req, res) => {
      res.status(201).json({ ok: true });
    });
    app.use(errorHandler(logger));
    return app;
  }

  it("lets an allowed role through", async () => {
    const res = await request(roleApp()).post("/owners-only").set("x-user-id", "u").set("x-user-role", "ADMIN");
    expect(res.status).toBe(201);
  });

  it("answers 403 FORBIDDEN for a known user with the wrong role", async () => {
    const res = await request(roleApp()).post("/owners-only").set("x-user-id", "u").set("x-user-role", "CUSTOMER");
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe("FORBIDDEN");
  });

  it("answers 401, not 403, when there is no identity at all", async () => {
    const res = await request(roleApp()).post("/owners-only");
    expect(res.status).toBe(401);
  });

  it("treats an unknown role header as anonymous", async () => {
    const res = await request(roleApp()).post("/owners-only").set("x-user-id", "u").set("x-user-role", "GOD");
    expect(res.status).toBe(401);
  });
});
