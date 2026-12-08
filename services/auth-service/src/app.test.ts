import { createLocalJWKSet, exportPKCS8, generateKeyPair, jwtVerify } from "jose";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createLogger } from "@foodflow/logger";
import { createApp } from "./app.js";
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
  app = createApp({ logger, db, tokens });
});

beforeEach(async () => {
  await db.user.deleteMany();
});

afterAll(async () => {
  await db.$disconnect();
});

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
