import express from "express";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { createLogger } from "@foodflow/logger";
import { errorHandler, requestContext, requireUser, userContext } from "../index.js";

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
