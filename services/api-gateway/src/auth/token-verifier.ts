import {
  createRemoteJWKSet,
  errors,
  type JWTVerifyGetKey,
  jwtVerify,
} from "jose";
import {
  AppError,
  type AuthenticatedUser,
  isRole,
  ServiceUnavailableError,
} from "@foodflow/common";

export interface TokenVerifierOptions {
  /** Where signing keys come from: remote JWKS in production, a local set in tests. */
  getKey: JWTVerifyGetKey;
  issuer: string;
  audience: string;
  /** Tolerated clock skew between auth-service and this process. */
  clockToleranceSeconds?: number;
}

export interface RemoteJwksOptions {
  jwksUrl: string;
  issuer: string;
  audience: string;
}

/**
 * Verifies access tokens with the PUBLIC key only.
 *
 * What a correct verifier checks, in order:
 *   1. header.alg is one we allow  -> `algorithms: ["RS256"]`. Never let the
 *      token choose: "alg: none" and HS256-with-the-public-key-as-secret are
 *      classic confusion attacks that this single option kills.
 *   2. header.kid names a key in the JWKS, and the signature matches it.
 *   3. exp / nbf against now (with small tolerance).
 *   4. iss and aud are exactly ours. A valid token minted by another
 *      issuer, or for another audience, is still not for us.
 *   5. the claims we NEED exist and have the right type (sub, role).
 *
 * Error contract matters here. "Your token is bad" (401) and "I cannot check
 * right now" (503) are different situations: the client should re-login for
 * the first and retry later for the second.
 */
export class TokenVerifier {
  private readonly clockTolerance: number;

  constructor(private readonly opts: TokenVerifierOptions) {
    this.clockTolerance = opts.clockToleranceSeconds ?? 5;
  }

  /**
   * Production wiring. jose's remote JWKS:
   *   - fetches lazily on first verify and caches the keys in memory
   *   - on an unknown kid (key rotation) refetches at most once per cooldown
   *   - refreshes after cacheMaxAge, so a rotated-out key eventually dies here
   * Net effect: one HTTP call per key rotation, not one per request.
   */
  static remote(opts: RemoteJwksOptions): TokenVerifier {
    const getKey = createRemoteJWKSet(new URL(opts.jwksUrl), {
      cooldownDuration: 30_000,
      cacheMaxAge: 10 * 60_000,
      timeoutDuration: 5_000,
    });
    return new TokenVerifier({
      getKey,
      issuer: opts.issuer,
      audience: opts.audience,
    });
  }

  async verify(token: string): Promise<AuthenticatedUser> {
    let payload;
    try {
      ({ payload } = await jwtVerify(token, this.opts.getKey, {
        algorithms: ["RS256"],
        issuer: this.opts.issuer,
        audience: this.opts.audience,
        clockTolerance: this.clockTolerance,
      }));
    } catch (err) {
      throw mapJoseError(err);
    }

    if (typeof payload.sub !== "string" || payload.sub.length === 0) {
      throw invalidToken("Token has no subject");
    }
    // A genuine signature with a role we do not know is still unusable: the
    // services would have to guess what "SUPERUSER" means. Refuse at the edge.
    if (!isRole(payload["role"])) {
      throw invalidToken("Token has no usable role");
    }
    return { id: payload.sub, role: payload["role"] };
  }
}

function invalidToken(message: string): AppError {
  return new AppError(401, "INVALID_TOKEN", message);
}

function mapJoseError(err: unknown): AppError {
  // Could not even reach the key source: not the client's fault.
  if (err instanceof errors.JWKSTimeout || isFetchFailure(err)) {
    return new ServiceUnavailableError(
      "auth-service",
      "Unable to verify credentials right now",
    );
  }
  if (err instanceof errors.JWTExpired) {
    return new AppError(401, "TOKEN_EXPIRED", "Access token has expired");
  }
  // Bad signature, unknown kid, wrong iss/aud, nbf in the future, malformed...
  // One generic answer: the details would only help an attacker tune their forgery.
  if (err instanceof errors.JOSEError) {
    return invalidToken("Invalid access token");
  }
  return new AppError(
    500,
    "INTERNAL_ERROR",
    "Token verification failed",
    undefined,
    false,
  );
}

/** Node's fetch wraps network errors as TypeError("fetch failed"). */
function isFetchFailure(err: unknown): boolean {
  return err instanceof TypeError && /fetch failed/i.test(err.message);
}
