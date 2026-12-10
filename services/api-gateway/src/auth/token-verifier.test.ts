import { calculateJwkThumbprint, createLocalJWKSet, errors, exportJWK, generateKeyPair, SignJWT } from "jose";
import { beforeAll, describe, expect, it } from "vitest";
import { isAppError } from "@foodflow/common";
import { TokenVerifier } from "./token-verifier.js";

// Mirrors auth-service's TokenService but with a throwaway in-memory key.
async function keyPair() {
  const { privateKey, publicKey } = await generateKeyPair("RS256", { modulusLength: 2048, extractable: true });
  const jwk = await exportJWK(publicKey);
  const kid = await calculateJwkThumbprint(jwk);
  return { privateKey, jwks: { keys: [{ ...jwk, kid, use: "sig", alg: "RS256" }] }, kid };
}

type Keys = Awaited<ReturnType<typeof keyPair>>;
let keys: Keys;
let forged: Keys;
let verifier: TokenVerifier;

const ISSUER = "foodflow-auth-test";
const AUDIENCE = "foodflow-api-test";

function sign(
  k: Keys,
  overrides: { issuer?: string; audience?: string; exp?: string; claims?: Record<string, unknown>; alg?: string } = {},
) {
  return new SignJWT(overrides.claims ?? { role: "CUSTOMER" })
    .setProtectedHeader({ alg: overrides.alg ?? "RS256", kid: k.kid, typ: "JWT" })
    .setIssuer(overrides.issuer ?? ISSUER)
    .setAudience(overrides.audience ?? AUDIENCE)
    .setSubject("user-1")
    .setIssuedAt()
    .setExpirationTime(overrides.exp ?? "15m")
    .sign(k.privateKey);
}

async function codeOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return "NO_ERROR";
  } catch (err) {
    return isAppError(err) ? `${err.statusCode} ${err.code}` : `?? ${String(err)}`;
  }
}

beforeAll(async () => {
  keys = await keyPair();
  forged = await keyPair();
  verifier = new TokenVerifier({ getKey: createLocalJWKSet(keys.jwks), issuer: ISSUER, audience: AUDIENCE });
});

describe("TokenVerifier", () => {
  it("accepts a token signed by a published key and returns the identity", async () => {
    await expect(verifier.verify(await sign(keys))).resolves.toEqual({ id: "user-1", role: "CUSTOMER" });
  });

  it("maps an expired token to 401 TOKEN_EXPIRED", async () => {
    // Issued "now" but expiring 10 minutes AGO; beyond the 5 s tolerance.
    expect(await codeOf(verifier.verify(await sign(keys, { exp: "-10m" })))).toBe("401 TOKEN_EXPIRED");
  });

  it("rejects a token signed with an unpublished key (forgery)", async () => {
    expect(await codeOf(verifier.verify(await sign(forged)))).toBe("401 INVALID_TOKEN");
  });

  it("rejects wrong issuer, wrong audience, and garbage", async () => {
    expect(await codeOf(verifier.verify(await sign(keys, { issuer: "evil" })))).toBe("401 INVALID_TOKEN");
    expect(await codeOf(verifier.verify(await sign(keys, { audience: "other-api" })))).toBe("401 INVALID_TOKEN");
    expect(await codeOf(verifier.verify("not.a.jwt"))).toBe("401 INVALID_TOKEN");
  });

  it("rejects a validly signed token that lacks the claims we rely on", async () => {
    expect(await codeOf(verifier.verify(await sign(keys, { claims: {} })))).toBe("401 INVALID_TOKEN");
  });

  it("answers 503, not 401, when the key source cannot be reached", async () => {
    const offline = new TokenVerifier({
      getKey: () => {
        throw new errors.JWKSTimeout();
      },
      issuer: ISSUER,
      audience: AUDIENCE,
    });
    expect(await codeOf(offline.verify(await sign(keys)))).toBe("503 SERVICE_UNAVAILABLE");
  });
});
