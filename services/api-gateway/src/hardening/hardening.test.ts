import http, { type Server } from "node:http";
import net from "node:net";
import type { AddressInfo } from "node:net";
import { createLocalJWKSet } from "jose";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createLogger } from "@foodflow/logger";
import { createApp } from "../app.js";
import { TokenVerifier } from "../auth/token-verifier.js";
import { FixedWindowLimiter } from "../rate-limit/fixed-window.js";
import type { Route } from "../routes.js";

const logger = createLogger({ serviceName: "api-gateway-test", pretty: false, level: "silent" });
const SPA = "http://localhost:5173";
const MAX_BODY = 64; // tiny, so a test can overflow it with a few bytes

let upstream: Server;
let gateway: Server; // the app, actually listening, for raw-socket requests
let gatewayPort: number;
let app: ReturnType<typeof createApp>;
const agent = new http.Agent({ keepAlive: true });

beforeAll(async () => {
  upstream = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c: Buffer) => (body += c.toString()));
    req.on("end", () => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ method: req.method, url: req.url, body }));
    });
  });
  await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
  const upstreamUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;

  const routes: Route[] = [
    { prefix: "/auth", target: upstreamUrl, auth: "public" },
    { prefix: "/restaurants", target: upstreamUrl, auth: "public" },
  ];
  app = createApp({
    logger,
    routes,
    agent,
    upstreamTimeoutMs: 500,
    createLimiter: () => new FixedWindowLimiter(1_000, 60_000),
    defaultRateLimit: { algorithm: "fixed-window", limit: 1_000, windowMs: 60_000 },
    corsAllowedOrigins: [SPA],
    maxBodyBytes: MAX_BODY,
    verifier: new TokenVerifier({ getKey: createLocalJWKSet({ keys: [] }), issuer: "iss", audience: "aud" }),
  });
  gateway = http.createServer(app);
  await new Promise<void>((r) => gateway.listen(0, "127.0.0.1", r));
  gatewayPort = (gateway.address() as AddressInfo).port;
});

afterAll(async () => {
  agent.destroy();
  await new Promise<void>((r) => gateway.close(() => r()));
  await new Promise<void>((r) => upstream.close(() => r()));
});

/**
 * Send bytes straight down a TCP socket. Supertest (and every browser) parses
 * the URL first and normalises "/a/../b" to "/b" before it leaves the client.
 * Attackers do not use a browser, so the gateway must be tested without one.
 */
function raw(requestText: string): Promise<{ status: number; headers: string; body: string }> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(gatewayPort, "127.0.0.1", () => socket.write(requestText));
    let data = "";
    socket.on("data", (chunk: Buffer) => {
      data += chunk.toString();
      if (/\r\n\r\n/.test(data) && /\r\n0\r\n\r\n$|Content-Length: (\d+)/i.test(data)) {
        socket.end();
      }
    });
    socket.on("error", reject);
    socket.on("close", () => {
      const [head, ...rest] = data.split("\r\n\r\n");
      const status = Number(/^HTTP\/1\.1 (\d{3})/.exec(head ?? "")?.[1]);
      resolve({ status, headers: head ?? "", body: rest.join("\r\n\r\n") });
    });
    setTimeout(() => socket.destroy(new Error("raw request timed out")), 2_000).unref();
  });
}

describe("security headers", () => {
  it("are present on proxied responses", async () => {
    const res = await request(app).get("/restaurants");
    expect(res.status).toBe(200);
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    expect(res.headers["x-frame-options"]).toBe("DENY");
    expect(res.headers["content-security-policy"]).toContain("default-src 'none'");
    expect(res.headers["strict-transport-security"]).toMatch(/max-age=\d+/);
    expect(res.headers["referrer-policy"]).toBe("no-referrer");
    expect(res.headers["x-powered-by"]).toBeUndefined();
  });

  it("are present on responses the gateway generates itself", async () => {
    const res = await request(app).get("/nowhere");
    expect(res.status).toBe(404);
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    expect(res.headers["content-security-policy"]).toContain("frame-ancestors 'none'");
  });
});

describe("CORS", () => {
  it("echoes an allowed origin with credentials and exposes the rate-limit headers", async () => {
    const res = await request(app).get("/restaurants").set("Origin", SPA);
    expect(res.status).toBe(200);
    expect(res.headers["access-control-allow-origin"]).toBe(SPA);
    expect(res.headers["access-control-allow-credentials"]).toBe("true");
    expect(res.headers["access-control-expose-headers"]).toContain("RateLimit-Remaining");
    expect(res.headers["vary"]).toContain("Origin");
  });

  it("sends no CORS headers for an origin outside the allowlist", async () => {
    const res = await request(app).get("/restaurants").set("Origin", "https://evil.example");
    expect(res.status).toBe(200); // the request itself is fine; the BROWSER will refuse to show it
    expect(res.headers["access-control-allow-origin"]).toBeUndefined();
    expect(res.headers["vary"]).toContain("Origin");
  });

  it("answers an allowed preflight at the gateway without touching the upstream", async () => {
    const res = await request(app)
      .options("/auth/refresh")
      .set("Origin", SPA)
      .set("Access-Control-Request-Method", "POST")
      .set("Access-Control-Request-Headers", "authorization, content-type");
    expect(res.status).toBe(204);
    expect(res.headers["access-control-allow-origin"]).toBe(SPA);
    expect(res.headers["access-control-allow-methods"]).toContain("POST");
    expect(res.headers["access-control-allow-headers"]).toContain("Authorization");
    expect(res.headers["access-control-max-age"]).toBe("600");
    expect(res.text).toBe("");
  });

  it("answers a disallowed preflight with 204 and no permission", async () => {
    const res = await request(app)
      .options("/auth/refresh")
      .set("Origin", "https://evil.example")
      .set("Access-Control-Request-Method", "POST");
    expect(res.status).toBe(204);
    expect(res.headers["access-control-allow-origin"]).toBeUndefined();
    expect(res.headers["access-control-allow-methods"]).toBeUndefined();
  });
});

describe("cross-site writes", () => {
  it("refuses a write whose Origin is neither ours nor an allowed SPA", async () => {
    const res = await request(app).post("/auth/logout").set("Origin", "https://evil.example");
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe("CROSS_SITE_REQUEST");
  });

  it("allows writes from an allowed origin, from our own origin, and with no Origin at all", async () => {
    const fromSpa = await request(app).post("/auth/logout").set("Origin", SPA);
    const fromSelf = await request(app).post("/auth/logout").set("Host", "api.test").set("Origin", "http://api.test");
    const fromCurl = await request(app).post("/auth/logout");
    expect([fromSpa.status, fromSelf.status, fromCurl.status]).toEqual([200, 200, 200]);
  });

  it("ignores Origin on safe methods: reads cannot be CSRF", async () => {
    const res = await request(app).get("/restaurants").set("Origin", "https://evil.example");
    expect(res.status).toBe(200);
  });
});

describe("request guard", () => {
  it("refuses methods the gateway never routes, with an Allow header", async () => {
    const res = await raw("TRACE /restaurants HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n");
    expect(res.status).toBe(405);
    expect(res.headers).toMatch(/Allow: GET, HEAD, POST/);
    expect(res.body).toContain("METHOD_NOT_ALLOWED");
  });

  it("refuses dot-segments, raw or percent-encoded, and backslashes", async () => {
    for (const path of ["/restaurants/../auth/admin/users", "/restaurants/%2e%2e/auth", "/restaurants\\admin", "/restaurants/%zz"]) {
      const res = await raw(`GET ${path} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`);
      expect(res.status, path).toBe(400);
      expect(res.body, path).toContain("INVALID_PATH");
    }
  });

  it("refuses an absurdly long URL", async () => {
    const res = await request(app).get(`/restaurants?q=${"a".repeat(3_000)}`);
    expect(res.status).toBe(414);
    expect(res.body.error.code).toBe("URI_TOO_LONG");
  });

  it("refuses a declared Content-Length above the cap before reading any body", async () => {
    const res = await raw(
      "POST /auth/login HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: 2000000\r\nConnection: close\r\n\r\n",
    );
    expect(res.status).toBe(413);
    expect(res.body).toContain("PAYLOAD_TOO_LARGE");
  });

  it("refuses a chunked body that grows past the cap mid-stream", async () => {
    const chunk = "x".repeat(50);
    const hex = chunk.length.toString(16);
    const res = await raw(
      "POST /auth/login HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n" +
        `${hex}\r\n${chunk}\r\n${hex}\r\n${chunk}\r\n0\r\n\r\n`, // 100 bytes > MAX_BODY
    );
    expect(res.status).toBe(413);
    expect(res.body).toContain("PAYLOAD_TOO_LARGE");
  });

  it("refuses non-JSON bodies but accepts JSON with a charset and bodiless writes", async () => {
    const form = await request(app).post("/auth/login").set("Content-Type", "application/x-www-form-urlencoded").send("a=1");
    expect(form.status).toBe(415);
    expect(form.body.error.code).toBe("UNSUPPORTED_MEDIA_TYPE");

    const json = await request(app).post("/auth/login").set("Content-Type", "application/json; charset=utf-8").send('{"a":1}');
    expect(json.status).toBe(200);
    expect(json.body.body).toBe('{"a":1}');

    const bodiless = await request(app).post("/auth/logout");
    expect(bodiless.status).toBe(200);
  });
});
