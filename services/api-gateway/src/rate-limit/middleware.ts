import type { RequestHandler } from "express";
import { TooManyRequestsError } from "@foodflow/common";
import type { Route } from "../routes.js";
import type { RateLimiter } from "./limiter.js";
import "../express-augment.js";

export interface RateLimitOptions {
  /** Which limiter applies to this route (a route-specific policy, or the default). */
  limiterFor: (route: Route) => RateLimiter;
  /**
   * When the limiter itself fails (Redis down, timeout): true = let the
   * request through and log loudly; false = 503. See concepts.md for the trade-off.
   */
  failOpen: boolean;
}

/**
 * Runs AFTER authenticate(): a logged-in caller is limited by user id, so a
 * shared office NAT does not throttle 200 people as one; an anonymous caller
 * is limited by IP, the only handle we have.
 *
 * Headers follow the IETF RateLimit header fields draft (the three-header
 * form, still what most clients parse): Limit, Remaining, Reset (seconds).
 * A 429 additionally carries Retry-After, which browsers and SDKs honour.
 */
export function rateLimit(opts: RateLimitOptions): RequestHandler {
  return async (req, res, next) => {
    const route = res.locals.route;
    if (!route) {
      next();
      return;
    }

    const subject = req.user ? `u:${req.user.id}` : `ip:${req.ip ?? "unknown"}`;
    const scope = route.rateLimit ? route.prefix : "global";
    const key = `rl:${scope}:${subject}`;

    let decision;
    try {
      decision = await opts.limiterFor(route).consume(key);
    } catch (err) {
      req.log.error({ err, key }, opts.failOpen ? "rate limiter unavailable, allowing request" : "rate limiter unavailable");
      if (opts.failOpen) {
        next();
      } else {
        next(new TooManyRequestsError(5));
      }
      return;
    }

    res.setHeader("RateLimit-Limit", decision.limit);
    res.setHeader("RateLimit-Remaining", decision.remaining);
    res.setHeader("RateLimit-Reset", Math.ceil(decision.resetMs / 1000));

    if (!decision.allowed) {
      const retryAfterSeconds = Math.max(1, Math.ceil(decision.retryAfterMs / 1000));
      res.setHeader("Retry-After", retryAfterSeconds);
      req.log.warn({ key, retryAfterSeconds }, "rate limited");
      next(new TooManyRequestsError(retryAfterSeconds));
      return;
    }
    next();
  };
}
