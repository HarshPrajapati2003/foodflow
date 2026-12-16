import type { RequestHandler } from "express";

export interface CorsOptions {
  /** Exact origins (scheme://host[:port]) allowed to call the API from a browser. Empty = CORS off. */
  allowedOrigins: readonly string[];
  /** How long a browser may cache a preflight answer. */
  maxAgeSeconds?: number;
}

/** Request headers a browser may send us beyond the CORS-safelisted ones. */
const ALLOWED_REQUEST_HEADERS = "Authorization, Content-Type, X-Request-ID, Idempotency-Key, If-Match";
/** Response headers JavaScript may read; everything else is hidden from cross-origin scripts. */
const EXPOSED_RESPONSE_HEADERS =
  "X-Request-ID, RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, Retry-After, Idempotency-Replayed, ETag";
const ALLOWED_METHODS = "GET, POST, PUT, PATCH, DELETE";

/**
 * CORS in ~40 lines. The browser enforces it, we only describe the policy.
 *
 * Two rules that matter for a credentialed API:
 *   1. Never "*". Allow-Credentials: true is illegal with a wildcard, and we
 *      need credentials: the refresh cookie must ride along on /auth/refresh.
 *      So the allowed origin is echoed back, one exact string, from a list.
 *   2. Vary: Origin on every answer. A cache that ignored it could hand
 *      origin A's Allow-Origin header to origin B.
 *
 * A preflight (OPTIONS + Access-Control-Request-Method) is answered HERE and
 * never proxied: it carries no credentials, so it must not hit auth, and it
 * is pure policy, which the gateway owns. An unknown origin gets 204 with no
 * CORS headers: the browser then blocks the real request itself.
 */
export function cors(opts: CorsOptions): RequestHandler {
  const allowed = new Set(opts.allowedOrigins);
  const maxAge = String(opts.maxAgeSeconds ?? 600);

  return (req, res, next) => {
    if (allowed.size === 0) {
      next();
      return;
    }
    res.vary("Origin");

    const origin = req.headers.origin;
    const isPreflight =
      req.method === "OPTIONS" && req.headers["access-control-request-method"] !== undefined;

    if (origin !== undefined && allowed.has(origin)) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Access-Control-Allow-Credentials", "true");
      res.setHeader("Access-Control-Expose-Headers", EXPOSED_RESPONSE_HEADERS);
      if (isPreflight) {
        res.setHeader("Access-Control-Allow-Methods", ALLOWED_METHODS);
        res.setHeader("Access-Control-Allow-Headers", ALLOWED_REQUEST_HEADERS);
        res.setHeader("Access-Control-Max-Age", maxAge);
      }
    } else if (isPreflight) {
      req.log.warn({ origin }, "preflight from origin outside the allowlist");
    }

    if (isPreflight) {
      res.status(204).end();
      return;
    }
    next();
  };
}
