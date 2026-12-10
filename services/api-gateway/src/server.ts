import http, { type Server } from "node:http";
import { createLogger } from "@foodflow/logger";
import { createApp } from "./app.js";
import { TokenVerifier } from "./auth/token-verifier.js";
import { loadConfig } from "./config.js";
import { FixedWindowLimiter } from "./rate-limit/fixed-window.js";
import type { RateLimiter, RateLimitPolicy } from "./rate-limit/limiter.js";
import { SlidingWindowLimiter } from "./rate-limit/sliding-window.js";
import { TokenBucketLimiter } from "./rate-limit/token-bucket.js";
import { createRedis, pingRedis } from "./redis.js";
import { buildRoutes } from "./routes.js";

function main(): void {
  const env = loadConfig();
  const logger = createLogger({
    serviceName: env.SERVICE_NAME,
    level: env.LOG_LEVEL,
    env: env.NODE_ENV,
  });
  const state = { shuttingDown: false };

  // One pool of keep-alive connections to all upstreams. `timeout` (idle
  // socket) must be BELOW the services' keepAliveTimeout (65 s): if the
  // service closed first, we could write into a half-closed socket and see
  // an ECONNRESET for a perfectly healthy upstream.
  const agent = new http.Agent({
    keepAlive: true,
    maxSockets: 256,
    maxFreeSockets: 32,
    timeout: 60_000,
  });

  const redis = createRedis(env.REDIS_URL);
  redis.on("error", (err) => logger.error({ err }, "redis error"));
  redis.on("ready", () => logger.info("redis ready"));

  const createLimiter = (policy: RateLimitPolicy): RateLimiter => {
    switch (policy.algorithm) {
      case "fixed-window":
        return new FixedWindowLimiter(policy.limit, policy.windowMs);
      case "sliding-window":
        return new SlidingWindowLimiter(redis, policy.limit, policy.windowMs);
      case "token-bucket":
        return new TokenBucketLimiter(
          redis,
          policy.capacity,
          policy.refillPerSecond,
        );
    }
  };

  const verifier = TokenVerifier.remote({
    jwksUrl: env.JWKS_URL,
    issuer: env.JWT_ISSUER,
    audience: env.JWT_AUDIENCE,
  });

  const app = createApp({
    logger,
    verifier,
    agent,
    routes: buildRoutes(env),
    upstreamTimeoutMs: env.UPSTREAM_TIMEOUT_MS,
    createLimiter,
    defaultRateLimit: {
      algorithm: "token-bucket",
      capacity: env.RATE_LIMIT_CAPACITY,
      refillPerSecond: env.RATE_LIMIT_REFILL_PER_SECOND,
    },
    rateLimitFailOpen: env.RATE_LIMIT_FAIL_OPEN,
    corsAllowedOrigins: env.CORS_ALLOWED_ORIGINS,
    maxBodyBytes: env.MAX_BODY_BYTES,
    version: process.env["APP_VERSION"] ?? "dev",
    readinessChecks: {
      lifecycle: () => {
        if (state.shuttingDown) throw new Error("shutting down");
      },
      // Can we reach the key source? Without it, no protected route can be
      // served to a NEW key id. (Already-cached keys keep working: jose holds
      // them in memory, so an auth-service blip does not fail verification.)
      redis: () => pingRedis(redis),
      jwks: async () => {
        const res = await fetch(env.JWKS_URL, {
          signal: AbortSignal.timeout(1_500),
        });
        if (!res.ok) throw new Error(`JWKS responded ${res.status}`);
        const body = (await res.json()) as { keys?: unknown[] };
        if (!Array.isArray(body.keys) || body.keys.length === 0)
          throw new Error("JWKS has no keys");
      },
    },
  });

  const server: Server = app.listen(env.PORT, () => {
    logger.info(
      {
        port: env.PORT,
        jwksUrl: env.JWKS_URL,
        corsAllowedOrigins: env.CORS_ALLOWED_ORIGINS,
        routes: buildRoutes(env).map(
          (r) => `${r.prefix} → ${r.target} [${r.auth}]`,
        ),
      },
      "listening",
    );
  });
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;

  const shutdown = (signal: NodeJS.Signals): void => {
    if (state.shuttingDown) return;
    state.shuttingDown = true;
    logger.info({ signal }, "shutdown requested, draining connections");

    const forceExit = setTimeout(() => {
      logger.error(
        { timeoutMs: env.SHUTDOWN_TIMEOUT_MS },
        "drain timeout exceeded, forcing exit",
      );
      process.exit(1);
    }, env.SHUTDOWN_TIMEOUT_MS);
    forceExit.unref();

    server.close((err) => {
      agent.destroy(); // close pooled upstream sockets
      void redis.quit();
      if (err) {
        logger.error({ err }, "error while closing server");
        process.exit(1);
      }
      logger.info("all connections drained, exiting");
      process.exit(0);
    });
  };

  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
  process.on("uncaughtException", (err) => {
    logger.fatal({ err }, "uncaught exception");
    process.exit(1);
  });
  process.on("unhandledRejection", (reason) => {
    logger.fatal({ err: reason }, "unhandled promise rejection");
    process.exit(1);
  });
}

try {
  main();
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
}
