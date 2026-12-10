import { createLocalJWKSet, exportPKCS8, generateKeyPair, jwtVerify } from "jose";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createLogger } from "@foodflow/logger";
import { createApp } from "./app.js";
import { REFRESH_COOKIE } from "./auth/auth-router.js";
import { createDb } from "./db.js";
import { TokenService } from "./tokens/token-service.js";

// HTTP-level integration test: real Express app, real validation, real
// PostgreSQL (auth_test_db), in-memory signing key. No port is opened.
const logger = createLogger({ serviceName: "auth-service-test", pretty: false, level: "silent" });
const db = createDb(process.env["DATABASE_URL"] ?? "");
let app: ReturnType<typeof createApp>;

const goodBody = { email: "Ada@Example.com", password: "correct horse battery" };

beforeAll(async () => {
  const { privateKey } = await generateKeyPair("RS256", { modulusLength: 2048, extractable: true });
  const tokens = await TokenService.create({
    privateKeyPem: await exportPKCS8(privateKey),
    issuer: "foodflow-auth-test",
    audience: "foodflow-api-test",
    accessTokenTtlSeconds: 900,
  });
  app = createApp({ logger, db, tokens, refreshTokenTtlSeconds: 3600, secureCookies: false });
});

beforeEach(async () => {
  await db.user.deleteMany(); // cascades to refresh_tokens
});

afterAll(async () => {
  await db.$disconnect();
});

/** Pull the raw Set-Cookie header for our refresh cookie out of a response. */
function refreshCookieOf(res: request.Response): string {
  const header = res.headers["set-cookie"] as unknown;
  const list = Array.isArray(header) ? (header as string[]) : typeof header === "string" ? [header] : [];
  const cookie = list.find((c) => c.startsWith(`${REFRESH_COOKIE}=`));
  if (!cookie) throw new Error("refresh cookie not set");
  return cookie;
}

/** "name=value; Path=/auth; HttpOnly" -> "name=value", what a browser would send back. */
const cookiePair = (setCookie: string): string => setCookie.split(";")[0] ?? "";

describe("POST /auth/register", () => {
  it("creates a user, normalises the email, hides the hash, defaults the role", async () => {
    const res = await request(app).post("/auth/register").send(goodBody);

    expect(res.status).toBe(201);
    expect(res.body.data.user.email).toBe("ada@example.com");
    expect(res.body.data.user.role).toBe("CUSTOMER");
    expect(res.body.data.user).not.toHaveProperty("passwordHash");
  });

  it("rejects an invalid body with 400 and lists every issue", async () => {
    const res = await request(app).post("/auth/register").send({ email: "nope", password: "short" });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("VALIDATION_ERROR");
    const paths = res.body.error.details.map((d: { path: string }) => d.path);
    expect(paths).toEqual(expect.arrayContaining(["email", "password"]));
  });

  it("refuses self-registration as ADMIN", async () => {
    const res = await request(app)
      .post("/auth/register")
      .send({ ...goodBody, role: "ADMIN" });

    expect(res.status).toBe(400);
  });

  it("returns 409 EMAIL_TAKEN for a duplicate, even with different casing", async () => {
    await request(app).post("/auth/register").send(goodBody);
    const res = await request(app)
      .post("/auth/register")
      .send({ ...goodBody, email: "ADA@example.com" });

    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("EMAIL_TAKEN");
  });
});

describe("POST /auth/login", () => {
  beforeEach(async () => {
    await request(app).post("/auth/register").send(goodBody);
  });

  it("returns the user and an access token that verifies against /.well-known/jwks.json", async () => {
    const res = await request(app).post("/auth/login").send(goodBody);

    expect(res.status).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.body.data.user.email).toBe("ada@example.com");
    expect(res.body.data.tokenType).toBe("Bearer");
    expect(res.body.data.expiresIn).toBe(900);
    expect(res.body.data).not.toHaveProperty("refreshToken"); // cookie only, never in the body

    // Exactly what the gateway will do: fetch JWKS over HTTP, verify locally.
    const jwksRes = await request(app).get("/.well-known/jwks.json");
    expect(jwksRes.status).toBe(200);
    const { payload } = await jwtVerify(res.body.data.accessToken, createLocalJWKSet(jwksRes.body), {
      issuer: "foodflow-auth-test",
      audience: "foodflow-api-test",
    });
    expect(payload.sub).toBe(res.body.data.user.id);
    expect(payload["role"]).toBe("CUSTOMER");
  });

  it("sets the refresh token as an HttpOnly, SameSite=Strict cookie scoped to /auth", async () => {
    const res = await request(app).post("/auth/login").send(goodBody);
    const cookie = refreshCookieOf(res);

    expect(cookie).toMatch(/HttpOnly/i);
    expect(cookie).toMatch(/SameSite=Strict/i);
    expect(cookie).toMatch(/Path=\/auth/i);
    expect(cookie).not.toMatch(/Secure/i); // secureCookies: false in this test (plain http)
  });

  it("answers identically for a wrong password and an unknown email (no enumeration)", async () => {
    const wrongPassword = await request(app)
      .post("/auth/login")
      .send({ ...goodBody, password: "wrong password" });
    const unknownEmail = await request(app)
      .post("/auth/login")
      .send({ email: "nobody@example.com", password: "whatever1" });

    expect(wrongPassword.status).toBe(401);
    expect(unknownEmail.status).toBe(401);
    // Same code AND same message: the response must not reveal which one happened.
    const strip = (body: { error: { code: string; message: string } }) => ({
      code: body.error.code,
      message: body.error.message,
    });
    expect(strip(wrongPassword.body)).toEqual(strip(unknownEmail.body));
  });
});

describe("POST /auth/refresh and /auth/logout", () => {
  let loginCookie: string;

  beforeEach(async () => {
    await request(app).post("/auth/register").send(goodBody);
    loginCookie = cookiePair(refreshCookieOf(await request(app).post("/auth/login").send(goodBody)));
  });

  it("rotates: returns a new access token and a DIFFERENT refresh cookie", async () => {
    const res = await request(app).post("/auth/refresh").set("Cookie", loginCookie);

    expect(res.status).toBe(200);
    expect(res.body.data.accessToken).toBeTypeOf("string");
    expect(cookiePair(refreshCookieOf(res))).not.toBe(loginCookie);
  });

  it("rejects a missing cookie with 401", async () => {
    const res = await request(app).post("/auth/refresh");
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe("UNAUTHORIZED");
  });

  it("reuse of an already-rotated token revokes the whole family", async () => {
    const first = await request(app).post("/auth/refresh").set("Cookie", loginCookie);
    const secondCookie = cookiePair(refreshCookieOf(first));

    // Replay the OLD cookie: attacker (or a buggy client) presenting a consumed token.
    const replay = await request(app).post("/auth/refresh").set("Cookie", loginCookie);
    expect(replay.status).toBe(401);

    // The legitimate successor is now dead too: the user must log in again.
    const successor = await request(app).post("/auth/refresh").set("Cookie", secondCookie);
    expect(successor.status).toBe(401);

    const live = await db.refreshToken.count({ where: { revokedAt: null } });
    expect(live).toBe(0);
  });

  it("logout clears the cookie, revokes the session, and is idempotent", async () => {
    const out = await request(app).post("/auth/logout").set("Cookie", loginCookie);
    expect(out.status).toBe(204);
    expect(refreshCookieOf(out)).toMatch(/Expires=Thu, 01 Jan 1970/);

    const afterLogout = await request(app).post("/auth/refresh").set("Cookie", loginCookie);
    expect(afterLogout.status).toBe(401);

    const again = await request(app).post("/auth/logout").set("Cookie", loginCookie);
    expect(again.status).toBe(204);
  });
});

describe("GET /auth/me", () => {
  it("returns the caller identified by the gateway headers", async () => {
    const reg = await request(app).post("/auth/register").send(goodBody);
    const res = await request(app)
      .get("/auth/me")
      .set("x-user-id", reg.body.data.user.id)
      .set("x-user-role", "CUSTOMER");

    expect(res.status).toBe(200);
    expect(res.body.data.user.email).toBe("ada@example.com");
    expect(res.body.data.user).not.toHaveProperty("passwordHash");
    expect(res.headers["cache-control"]).toBe("no-store");
  });

  it("is 401 without the identity headers", async () => {
    const res = await request(app).get("/auth/me");
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe("UNAUTHORIZED");
  });

  it("is 401 when the identified account no longer exists", async () => {
    const res = await request(app)
      .get("/auth/me")
      .set("x-user-id", "019b0000-0000-7000-8000-000000000000")
      .set("x-user-role", "CUSTOMER");
    expect(res.status).toBe(401);
  });
});

describe("GET /auth/admin/users", () => {
  it("is 403 for a non-admin even though the identity is genuine", async () => {
    const res = await request(app).get("/auth/admin/users").set("x-user-id", "x").set("x-user-role", "RESTAURANT_OWNER");
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe("FORBIDDEN");
  });

  it("lists users without hashes for an admin", async () => {
    await request(app).post("/auth/register").send(goodBody);
    const res = await request(app).get("/auth/admin/users").set("x-user-id", "x").set("x-user-role", "ADMIN");
    expect(res.status).toBe(200);
    expect(res.body.data.users).toHaveLength(1);
    expect(res.body.data.users[0]).not.toHaveProperty("passwordHash");
  });
});
