import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { createLogger } from "@foodflow/logger";
import { AppError, errorHandler, notFoundHandler, requestContext, requireUser, userContext, validate } from "../index.js";
import { idempotent, leaseOf } from "./idempotency.js";
import { InMemoryIdempotencyStore } from "./memory-store.js";

/**
 * The protocol, tested without a database: an in-memory store and a handler
 * that counts how often it really ran. Every service that mounts idempotent()
 * gets exactly this behaviour; the Postgres stores are tested in their
 * services against the real unique index.
 */
const logger = createLogger({ serviceName: "test", pretty: false, level: "silent" });
let clock = 1_000_000;
const now = () => new Date(clock);
let store: InMemoryIdempotencyStore;
let runs: number;

function buildApp() {
  const app = express();
  app.use(requestContext(logger));
  app.use(userContext());
  app.use(express.json());
  app.post(
    "/things",
    requireUser(),
    validate({ body: z.object({ name: z.string().min(1), outcome: z.enum(["ok", "reject", "crash", "self"]).default("ok") }).strict() }),
    idempotent(store),
    (req, res) => {
      runs += 1;
      const body = req.validated?.body as { name: string; outcome: string };
      if (body.outcome === "reject") throw new AppError(422, "NO_SUCH_NAME", "nope");
      if (body.outcome === "crash") throw new Error("db exploded");
      if (body.outcome === "self") leaseOf(res).completed = true; // "I completed the key in my own transaction"
      res.status(201).json({ data: { thing: { id: runs, name: body.name } } });
    },
  );
  app.use(notFoundHandler());
  app.use(errorHandler(logger));
  return app;
}

const user = { "x-user-id": "0193e9c0-0000-7000-8000-00000000000a", "x-user-role": "CUSTOMER" };
const post = (key: string | undefined, body: unknown = { name: "a" }, who = user) => {
  const req = request(buildApp()).post("/things").set(who).send(body);
  return key === undefined ? req : req.set("Idempotency-Key", key);
};
const settle = () => new Promise((r) => setTimeout(r, 20)); // finish handlers run after the response is flushed

beforeEach(() => {
  store = new InMemoryIdempotencyStore({ ttlMs: 60_000, leaseMs: 5_000, now });
  runs = 0;
});

describe("idempotent()", () => {
  it("demands a well-formed key and reserves nothing without one", async () => {
    expect((await post(undefined)).body.error.code).toBe("IDEMPOTENCY_KEY_REQUIRED");
    expect((await post("short")).body.error.code).toBe("IDEMPOTENCY_KEY_INVALID");
    expect((await post("has spaces in it")).status).toBe(400);
    expect(runs).toBe(0);
    expect(store.size).toBe(0);
  });

  it("runs the handler once and replays its answer, headers and all, to every retry with the same key", async () => {
    const first = await post("key-00000001");
    expect(first.status).toBe(201);
    expect(first.headers["idempotency-replayed"]).toBeUndefined();
    await settle();
    const retry = await post("key-00000001");
    expect(retry.status).toBe(201);
    expect(retry.body).toEqual(first.body);
    expect(retry.headers["idempotency-replayed"]).toBe("true");
    expect(retry.headers["cache-control"]).toBe("no-store");
    expect(runs).toBe(1);
  });

  it("the same key with a different body is a client bug (422), and keys are scoped per user", async () => {
    await post("key-00000002");
    await settle();
    const reused = await post("key-00000002", { name: "b" });
    expect(reused.status).toBe(422);
    expect(reused.body.error.code).toBe("IDEMPOTENCY_KEY_REUSED");
    const other = await post("key-00000002", { name: "a" }, { ...user, "x-user-id": "0193e9c0-0000-7000-8000-00000000000b" });
    expect(other.status).toBe(201);
    expect(runs).toBe(2);
  });

  it("a 4xx from the handler is stored and replayed; a 5xx releases the key so the retry really runs", async () => {
    const rejected = await post("key-00000003", { name: "a", outcome: "reject" });
    expect(rejected.status).toBe(422);
    await settle();
    const replayed = await post("key-00000003", { name: "a", outcome: "reject" });
    expect(replayed.headers["idempotency-replayed"]).toBe("true");
    expect(replayed.body.error.code).toBe("NO_SUCH_NAME");

    const crashed = await post("key-00000004", { name: "a", outcome: "crash" });
    expect(crashed.status).toBe(500);
    await settle();
    const real = await post("key-00000004", { name: "a", outcome: "crash" });
    expect(real.status).toBe(500);
    expect(real.headers["idempotency-replayed"]).toBeUndefined();
    expect(runs).toBe(3);
  });

  it("an in-flight duplicate is 409 with Retry-After until the lease expires, then a retry takes over", async () => {
    // Reserve by hand (as if a first attempt were still running) and never complete it.
    const reservation = await store.reserve({ customerId: user["x-user-id"], key: "key-00000005", fingerprint: "x" });
    expect(reservation.kind).toBe("reserved");
    clock += 1_000;
    const busy = await request(buildApp()).post("/things").set(user).set("Idempotency-Key", "key-00000005").send({ name: "a" });
    // Different fingerprint than "x": mismatch wins over in-progress, as it must (same key, different request).
    expect(busy.status).toBe(422);

    const again = await store.reserve({ customerId: user["x-user-id"], key: "key-00000005", fingerprint: "x" });
    expect(again.kind).toBe("in-progress");
    clock += 5_000;
    const taken = await store.reserve({ customerId: user["x-user-id"], key: "key-00000005", fingerprint: "x" });
    expect(taken.kind).toBe("reserved");
    // The old lease token can no longer complete the key.
    expect(await store.complete((reservation as { id: string }).id, (reservation as { leaseToken: string }).leaseToken, 200, {})).toBe(false);
  });

  it("a handler that completed the key itself is left alone by the middleware", async () => {
    const res = await post("key-00000006", { name: "a", outcome: "self" });
    expect(res.status).toBe(201);
    await settle();
    // The in-memory store never saw complete(): the key is still IN_PROGRESS, so a retry inside the lease is "busy".
    const retry = await post("key-00000006", { name: "a", outcome: "self" });
    expect(retry.status).toBe(409);
    expect(retry.body.error.code).toBe("IDEMPOTENCY_REQUEST_IN_PROGRESS");
    expect(retry.headers["retry-after"]).toBe("1");
  });
});
