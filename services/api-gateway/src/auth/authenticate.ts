import type { RequestHandler } from "express";
import { UnauthorizedError, USER_ID_HEADER, USER_ROLE_HEADER } from "@foodflow/common";
import { extractBearerToken } from "./bearer.js";
import type { TokenVerifier } from "./token-verifier.js";

/**
 * public   - never looks at the token. Login, register, refresh, JWKS.
 *            An SPA often attaches a stale Bearer header to EVERY request;
 *            if we verified it here, /auth/refresh would fail with
 *            TOKEN_EXPIRED, which is exactly the call meant to fix that.
 * optional - anonymous allowed; a token, if sent, must be valid. Browsing
 *            restaurants works logged out, but a logged-in user gets
 *            personalised results. A present-but-invalid token is an error,
 *            not "anonymous": silently downgrading hides bugs and attacks.
 * required - no valid token, no entry.
 */
export type AuthMode = "public" | "optional" | "required";

export function authenticate(verifier: TokenVerifier, mode: AuthMode): RequestHandler {
  return async (req, res, next) => {
    // 1. Nothing a client sends in these headers may survive. Done for EVERY
    //    mode, before anything else, so a public route can never leak a forged
    //    identity to an upstream.
    delete req.headers[USER_ID_HEADER];
    delete req.headers[USER_ROLE_HEADER];

    const authorization = req.headers.authorization;
    // 2. Services never receive tokens. Identity travels only as our headers.
    delete req.headers.authorization;

    if (mode === "public") {
      next();
      return;
    }

    try {
      const token = extractBearerToken(authorization);
      if (token === undefined) {
        if (mode === "required") {
          // RFC 6750 §3: tell the client which scheme we expect.
          res.setHeader("WWW-Authenticate", 'Bearer realm="foodflow"');
          throw new UnauthorizedError();
        }
        next();
        return;
      }

      const user = await verifier.verify(token);
      req.user = user;
      req.headers[USER_ID_HEADER] = user.id;
      req.headers[USER_ROLE_HEADER] = user.role;
      req.log = req.log.child({ userId: user.id });
      next();
    } catch (err) {
      // RFC 6750 §3.1: the error code is only for credentials that WERE sent
      // and failed. A request with no credentials gets the bare challenge.
      const credentialsSent = authorization !== undefined && authorization !== "";
      if (credentialsSent && err instanceof Error && "statusCode" in err && err.statusCode === 401) {
        res.setHeader("WWW-Authenticate", 'Bearer realm="foodflow", error="invalid_token"');
      }
      next(err);
    }
  };
}
