import type { RequestHandler } from "express";
import { AppError } from "@foodflow/common";

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * CSRF posture, third line of defence.
 *
 * Lines one and two already exist: the access token travels in a header that
 * a cross-site page cannot set, and the refresh cookie is SameSite=Strict, so
 * the browser withholds it on cross-site requests. This middleware makes the
 * policy explicit at the one place every write passes through: a browser
 * always sends `Origin` on cross-origin unsafe requests, so a write whose
 * Origin is neither our own origin nor an allowed SPA origin is refused
 * before it reaches any upstream, no matter what cookies rode along.
 *
 * Requests WITHOUT an Origin header pass: curl, mobile apps and server-to-
 * server callers carry no ambient cookies, so CSRF cannot apply to them.
 * "Origin: null" (sandboxed iframes, file://) is a real origin and is refused.
 */
export function rejectCrossSiteWrites(opts: {
  allowedOrigins: readonly string[];
}): RequestHandler {
  const allowed = new Set(opts.allowedOrigins);
  return (req, _res, next) => {
    const origin = req.headers.origin;
    if (SAFE_METHODS.has(req.method) || origin === undefined) {
      next();
      return;
    }
    // Behind nginx req.protocol honours X-Forwarded-Proto (trust proxy = 1).
    const self = `${req.protocol}://${req.headers.host ?? ""}`;
    if (origin === self || allowed.has(origin)) {
      next();
      return;
    }
    req.log.warn({ origin, method: req.method }, "cross-site write refused");
    next(new AppError(403, "CROSS_SITE_REQUEST", "Cross-site requests are not accepted"));
  };
}
