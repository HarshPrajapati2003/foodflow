import type { Agent } from "node:http";
import express, { type Express } from "express";
import type { Logger } from "@foodflow/logger";
import {
  errorHandler,
  healthRouter,
  notFoundHandler,
  requestContext,
  requestLogger,
  type HealthCheck,
} from "@foodflow/common";
import { authenticate } from "./auth/authenticate.js";
import type { TokenVerifier } from "./auth/token-verifier.js";
import { proxy } from "./proxy.js";
import type { RateLimiter, RateLimitPolicy } from "./rate-limit/limiter.js";
import { rateLimit } from "./rate-limit/middleware.js";
import { matchRoute, type Route } from "./routes.js";
import "./express-augment.js";

export interface AppDeps {
  logger: Logger;
  verifier: TokenVerifier;
  routes: Route[];
  agent: Agent;
  upstreamTimeoutMs: number;
  /** Builds a limiter for a policy. Production: Redis-backed; tests: in-memory. */
  createLimiter: (policy: RateLimitPolicy) => RateLimiter;
  defaultRateLimit: RateLimitPolicy;
  rateLimitFailOpen?: boolean;
  readinessChecks?: Record<string, HealthCheck>;
  version?: string;
}

/**
 * Request path through the gateway:
 *   request id → access log → health probes → route match → authenticate
 *   → strip/stamp identity headers → stream to upstream → stream back
 *
 * Deliberately absent: express.json(), cookie parsing, any business logic.
 * The gateway reads headers and the path; it never interprets bodies.
 */
export function createApp(deps: AppDeps): Express {
  const app = express();

  app.set("trust proxy", 1); // nginx is the one hop in front of us
  app.disable("x-powered-by");

  app.use(requestContext(deps.logger));
  app.use(requestLogger());

  app.use(
    healthRouter({
      checks: deps.readinessChecks ?? {},
      ...(deps.version !== undefined ? { version: deps.version } : {}),
    }),
  );

  // Route table lookup, then the auth policy that route declares.
  app.use((req, res, next) => {
    const route = matchRoute(deps.routes, req.method, req.path);
    if (!route) {
      next();
      return;
    }
    res.locals.route = route;
    req.log = req.log.child({ upstream: route.target, authMode: route.auth });
    authenticate(deps.verifier, { mode: route.auth, ...(route.roles ? { roles: route.roles } : {}) })(req, res, next);
  });

  // One limiter instance per policy object (scripts are loaded once per instance).
  const defaultLimiter = deps.createLimiter(deps.defaultRateLimit);
  const routeLimiters = new Map<RateLimitPolicy, RateLimiter>();
  const limiterFor = (route: Route): RateLimiter => {
    if (!route.rateLimit) return defaultLimiter;
    let limiter = routeLimiters.get(route.rateLimit);
    if (!limiter) {
      limiter = deps.createLimiter(route.rateLimit);
      routeLimiters.set(route.rateLimit, limiter);
    }
    return limiter;
  };
  app.use(rateLimit({ limiterFor, failOpen: deps.rateLimitFailOpen ?? true }));

  app.use(proxy({ agent: deps.agent, timeoutMs: deps.upstreamTimeoutMs }));

  app.use(notFoundHandler());
  app.use(errorHandler(deps.logger));

  return app;
}
