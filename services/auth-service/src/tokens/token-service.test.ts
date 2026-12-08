import { createLocalJWKSet, decodeProtectedHeader, errors, exportPKCS8, generateKeyPair, jwtVerify } from "jose";
import { beforeAll, describe, expect, it } from "vitest";
import { TokenService } from "./token-service.js";

// Keys are generated in memory: tests never touch the real key file.
let tokens: TokenService;
let otherKeyPem: string;

beforeAll(async () => {
  const { privateKey } = await generateKeyPair("RS256", { modulusLength: 2048, extractable: true });
  tokens = await TokenService.create({
    privateKeyPem: await exportPKCS8(privateKey),
    issuer: "test-issuer",
    audience: "test-audience",
    accessTokenTtlSeconds: 900,
  });
  const other = await generateKeyPair("RS256", { modulusLength: 2048, extractable: true });
  otherKeyPem = await exportPKCS8(other.privateKey);
});

describe("TokenService", () => {
  it("issues an RS256 token that verifies against its own JWKS with the expected claims", async () => {
    const issued = await tokens.issueAccessToken({ id: "user-1", role: "CUSTOMER" });

    // Verify the way the API Gateway will: public keys from JWKS, nothing else.
    const jwks = createLocalJWKSet(tokens.jwks());
    const { payload, protectedHeader } = await jwtVerify(issued.accessToken, jwks, {
      issuer: "test-issuer",
      audience: "test-audience",
    });

    expect(protectedHeader.alg).toBe("RS256");
    expect(protectedHeader.kid).toBe(tokens.jwks().keys[0]?.kid);
    expect(payload.sub).toBe("user-1");
    expect(payload["role"]).toBe("CUSTOMER");
    expect(payload.jti).toMatch(/^[0-9a-f-]{36}$/);
    expect(payload.exp! - payload.iat!).toBe(900);
    expect(issued.tokenType).toBe("Bearer");
  });

  it("publishes only public key material", () => {
    const [key] = tokens.jwks().keys;
    expect(key).toMatchObject({ kty: "RSA", use: "sig", alg: "RS256" });
    expect(key).not.toHaveProperty("d"); // private exponent
    expect(key).not.toHaveProperty("p");
    expect(key).not.toHaveProperty("q");
  });

  it("rejects a token signed by a different key, even with identical claims", async () => {
    const impostor = await TokenService.create({
      privateKeyPem: otherKeyPem,
      issuer: "test-issuer",
      audience: "test-audience",
      accessTokenTtlSeconds: 900,
    });
    const forged = await impostor.issueAccessToken({ id: "user-1", role: "ADMIN" });

    await expect(jwtVerify(forged.accessToken, createLocalJWKSet(tokens.jwks()))).rejects.toBeInstanceOf(
      errors.JWKSNoMatchingKey,
    );
  });

  it("rejects a token for a different audience", async () => {
    const issued = await tokens.issueAccessToken({ id: "user-1", role: "CUSTOMER" });

    await expect(
      jwtVerify(issued.accessToken, createLocalJWKSet(tokens.jwks()), { audience: "another-api" }),
    ).rejects.toBeInstanceOf(errors.JWTClaimValidationFailed);
  });

  it("the token header names the key id so verifiers can pick the right key during rotation", async () => {
    const issued = await tokens.issueAccessToken({ id: "user-1", role: "CUSTOMER" });
    expect(decodeProtectedHeader(issued.accessToken).kid).toBeTruthy();
  });
});
