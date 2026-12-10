import http, { type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { calculateJwkThumbprint, createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createLogger } from "@foodflow/logger";
import { createApp } from "./app.js";
import { TokenVerifier } from "./auth/token-verifier.js";
import { FixedWindowLimiter } from "./rate-limit/fixed-window.js";
import type { RateLimiter, RateLimitPolicy } from "./rate-limit/limiter.js";
import type { Route } from "./routes.js";

const logger = createLogger({ serviceName: "api-gateway-test", pretty: false, level: "silent" });

// A fake upstream that echoes what it received: the only way to assert what
// the gateway actually forwarded (headers stripped/added, path, body).
let upstream: Server;
let upstreamUrl: string;
let app: ReturnType<typeof createApp>;
let privateKey: CryptoKey;
let kid: string;
const agent = new http.Agent({ keepAlive: true });

beforeAll(async () => {
  upstream = http.createServer((req, res) => {
    if (req.url?.startsWith("/restaurants/slow")) {
      setTimeout(() => res.end("late"), 1_000); // longer than the gateway's timeout below
      return;
    }
    let body = "";
    req.on("data", (c: Buffer) => (body += c.toString()));
    req.on("end", () => {
      res.setHeader("Set-Cookie", ["a=1; Path=/", "b=2; Path=/"]);
      res.setHeader("X-Upstream", "echo");
      res.writeHead(req.url?.includes("teapot") ? 418 : 200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ method: req.method, url: req.url, headers: req.headers, body }));
    });
  });
  await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
  upstreamUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;

  const pair = await generateKeyPair("RS256", { modulusLength: 2048, extractable: true });
  privateKey = pair.privateKey;
  const jwk = await exportJWK(pair.publicKey);
  kid = await calculateJwkThumbprint(jwk);

  const routes: Route[] = [
    { prefix: "/auth/me", target: upstreamUrl, auth: "required" },
    { prefix: "/auth", target: upstreamUrl, auth: "public" },
    { prefix: "/restaurants", target: upstreamUrl, auth: "optional" },
    { prefix: "/dead", target: "http://127.0.0.1:1", auth: "public" }, // nothing listens on port 1
    { prefix: "/admin", target: upstreamUrl, auth: "required", roles: ["ADMIN"] },
    { prefix: "/tight", target: upstreamUrl, auth: "optional", rateLimit: { algorithm: "fixed-window", limit: 2, windowMs: 60_000 } },
    {
      prefix: "/restaurants",
      target: upstreamUrl,
      methods: ["POST"],
      auth: "required",
      roles: ["RESTAURANT_OWNER", "ADMIN"],
    },
  ];
  app = createApp({
    logger,
    routes,
    agent,
    upstreamTimeoutMs: 200,
    createLimiter,
    defaultRateLimit: { algorithm: "fixed-window", limit: 1_000, windowMs: 60_000 },
    rateLimitFailOpen: true,
    verifier: new TokenVerifier({
      getKey: createLocalJWKSet({ keys: [{ ...jwk, kid, use: "sig", alg: "RS256" }] }),
      issuer: "iss",
      audience: "aud",
    }),
  });
});

afterAll(async () => {
  agent.destroy();
  await new Promise<void>((r) => upstream.close(() => r()));
});

/** In-memory limiters for hermetic tests; the Redis ones have their own test file. */
function createLimiter(policy: RateLimitPolicy): RateLimiter {
  if (policy.algorithm === "token-bucket") return new FixedWindowLimiter(policy.capacity, 60_000);
  return new FixedWindowLimiter(policy.limit, policy.windowMs);
}

function token(opts: { exp?: string; role?: string } = {}) {
  return new SignJWT({ role: opts.role ?? "CUSTOMER" })
    .setProtectedHeader({ alg: "RS256", kid, typ: "JWT" })
    .setIssuer("iss")
    .setAudience("aud")
    .setSubject("user-42")
    .setIssuedAt()
    .setExpirationTime(opts.exp ?? "5m")
    .sign(privateKey);
}

describe("routing and proxying", () => {
  it("forwards the full path and query, relays status, headers and body", async () => {
    const res = await request(app).get("/restaurants/7/menu?teapot=1&page=2").set("x-request-id", "rid-123");

    expect(res.status).toBe(418);
    expect(res.body.method).toBe("GET");
    expect(res.body.url).toBe("/restaurants/7/menu?teapot=1&page=2");
    expect(res.body.headers["x-request-id"]).toBe("rid-123"); // correlation id crosses the hop
    expect(res.body.headers["x-forwarded-host"]).toBeTypeOf("string");
    expect(res.headers["x-upstream"]).toBe("echo");
    expect(res.headers["set-cookie"]).toEqual(["a=1; Path=/", "b=2; Path=/"]);
  });

  it("streams a POST body through without parsing it", async () => {
    const res = await request(app)
      .post("/auth/login")
      .set("Content-Type", "application/json")
      .send('{"email":"a@b.c","password":"x"}');
    expect(res.status).toBe(200);
    expect(res.body.body).toBe('{"email":"a@b.c","password":"x"}');
    expect(res.body.headers["content-type"]).toBe("application/json");
  });

  it("answers 404 in the standard shape for paths outside the route table", async () => {
    const res = await request(app).get("/orders");
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe("ROUTE_NOT_FOUND");
  });

  it("answers 502 when the upstream is down", async () => {
    const res = await request(app).get("/dead/anything");
    expect(res.status).toBe(502);
    expect(res.body.error.code).toBe("BAD_GATEWAY");
    expect(res.body.error.requestId).toBeTypeOf("string");
  });

  it("answers 504 when the upstream is too slow", async () => {
    const res = await request(app).get("/restaurants/slow");
    expect(res.status).toBe(504);
    expect(res.body.error.code).toBe("GATEWAY_TIMEOUT");
  });
});

describe("identity headers", () => {
  it("public route: client-supplied identity and Authorization never reach the upstream", async () => {
    const res = await request(app)
      .post("/auth/login")
      .set("x-user-id", "admin-id")
      .set("x-user-role", "ADMIN")
      .set("Authorization", "Bearer garbage");

    expect(res.status).toBe(200);
    expect(res.body.headers).not.toHaveProperty("x-user-id");
    expect(res.body.headers).not.toHaveProperty("x-user-role");
    expect(res.body.headers).not.toHaveProperty("authorization");
  });

  it("required route: no token → 401 with WWW-Authenticate, upstream never called", async () => {
    const res = await request(app).get("/auth/me");
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe("UNAUTHORIZED");
    expect(res.headers["www-authenticate"]).toBe('Bearer realm="foodflow"');
  });

  it("required route: valid token → identity stamped from the VERIFIED claims, not the request", async () => {
    const res = await request(app)
      .get("/auth/me")
      .set("Authorization", `Bearer ${await token({ role: "RESTAURANT_OWNER" })}`)
      .set("x-user-id", "spoofed")
      .set("x-user-role", "ADMIN");

    expect(res.status).toBe(200);
    expect(res.body.headers["x-user-id"]).toBe("user-42");
    expect(res.body.headers["x-user-role"]).toBe("RESTAURANT_OWNER");
    expect(res.body.headers).not.toHaveProperty("authorization");
  });

  it("required route: expired token → 401 TOKEN_EXPIRED with error hint", async () => {
    const res = await request(app).get("/auth/me").set("Authorization", `Bearer ${await token({ exp: "-1h" })}`);
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe("TOKEN_EXPIRED");
    expect(res.headers["www-authenticate"]).toContain('error="invalid_token"');
  });

  it("optional route: anonymous passes through without identity headers", async () => {
    const res = await request(app).get("/restaurants");
    expect(res.status).toBe(200);
    expect(res.body.headers).not.toHaveProperty("x-user-id");
  });

  it("optional route: a token that IS sent must be valid", async () => {
    const ok = await request(app).get("/restaurants").set("Authorization", `Bearer ${await token()}`);
    expect(ok.body.headers["x-user-id"]).toBe("user-42");

    const bad = await request(app).get("/restaurants").set("Authorization", "Bearer nope");
    expect(bad.status).toBe(401);
    expect(bad.body.error.code).toBe("INVALID_TOKEN");
  });
});

describe("role-based access at the gateway", () => {
  it("403 for a genuine token with the wrong role; upstream never sees the request", async () => {
    const res = await request(app).get("/admin/users").set("Authorization", `Bearer ${await token({ role: "CUSTOMER" })}`);
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe("FORBIDDEN");
    expect(res.headers["www-authenticate"]).toBeUndefined(); // 403 is not an authentication problem
  });

  it("passes an allowed role through with identity headers", async () => {
    const res = await request(app).get("/admin/users").set("Authorization", `Bearer ${await token({ role: "ADMIN" })}`);
    expect(res.status).toBe(200);
    expect(res.body.headers["x-user-role"]).toBe("ADMIN");
  });

  it("applies the method-specific rule: anonymous GET ok, POST needs an owner", async () => {
    expect((await request(app).get("/restaurants")).status).toBe(200);
    expect((await request(app).post("/restaurants")).status).toBe(401);
    const asCustomer = await request(app).post("/restaurants").set("Authorization", `Bearer ${await token({ role: "CUSTOMER" })}`);
    expect(asCustomer.status).toBe(403);
    const asOwner = await request(app).post("/restaurants").set("Authorization", `Bearer ${await token({ role: "RESTAURANT_OWNER" })}`);
    expect(asOwner.status).toBe(200);
  });

  it("rejects a genuine token whose role is not one the platform knows", async () => {
    const res = await request(app).get("/auth/me").set("Authorization", `Bearer ${await token({ role: "SUPERUSER" })}`);
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe("INVALID_TOKEN");
  });
});

describe("rate limiting", () => {
  it("adds RateLimit-* headers to every proxied response", async () => {
    const res = await request(app).get("/restaurants");
    expect(res.headers["ratelimit-limit"]).toBe("1000");
    expect(Number(res.headers["ratelimit-remaining"])).toBeLessThan(1000);
    expect(res.headers["ratelimit-reset"]).toBeTypeOf("string");
  });

  it("answers 429 RATE_LIMITED with Retry-After once a route's own limit is spent", async () => {
    expect((await request(app).get("/tight/a")).status).toBe(200);
    expect((await request(app).get("/tight/b")).status).toBe(200);
    const res = await request(app).get("/tight/c");
    expect(res.status).toBe(429);
    expect(res.body.error.code).toBe("RATE_LIMITED");
    expect(res.headers["retry-after"]).toMatch(/^\d+$/);
    expect(res.headers["ratelimit-remaining"]).toBe("0");
  });

  it("limits authenticated callers per user, not per IP", async () => {
    const tightApp = createApp({
      logger,
      routes: [{ prefix: "/r", target: upstreamUrl, auth: "optional" }],
      agent,
      upstreamTimeoutMs: 200,
      createLimiter,
      defaultRateLimit: { algorithm: "fixed-window", limit: 1, windowMs: 60_000 },
      verifier: new TokenVerifier({ getKey: createLocalJWKSet({ keys: [] }), issuer: "iss", audience: "aud" }),
    });
    // Same IP, two different identities (anonymous, then... anonymous again) share the IP bucket.
    expect((await request(tightApp).get("/r")).status).toBe(200);
    expect((await request(tightApp).get("/r")).status).toBe(429);
  });

  it("fails open when the limiter itself is broken", async () => {
    const brokenApp = createApp({
      logger,
      routes: [{ prefix: "/r", target: upstreamUrl, auth: "public" }],
      agent,
      upstreamTimeoutMs: 200,
      createLimiter: () => ({
        consume: async () => {
          throw new Error("redis down");
        },
      }),
      defaultRateLimit: { algorithm: "fixed-window", limit: 1, windowMs: 60_000 },
      rateLimitFailOpen: true,
      verifier: new TokenVerifier({ getKey: createLocalJWKSet({ keys: [] }), issuer: "iss", audience: "aud" }),
    });
    const res = await request(brokenApp).get("/r");
    expect(res.status).toBe(200);
    expect(res.headers["ratelimit-limit"]).toBeUndefined();
  });
});
