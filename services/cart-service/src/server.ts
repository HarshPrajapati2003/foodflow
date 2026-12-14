import type { Server } from "node:http";
import { InternalClient } from "@foodflow/common";
import { createLogger } from "@foodflow/logger";
import { createApp } from "./app.js";
import { loadConfig } from "./config.js";
import { HttpItemLookup } from "./menu/item-lookup.js";
import { createRedis, pingRedis } from "./redis.js";

/** Bootstrap: config → logger → redis → app → listen → signal → drain → quit → exit. */
function main(): void {
  const env = loadConfig();
  const logger = createLogger({ serviceName: env.SERVICE_NAME, level: env.LOG_LEVEL, env: env.NODE_ENV });
  const state = { shuttingDown: false };

  const redis = createRedis(env.REDIS_URL);
  redis.on("error", (err) => logger.error({ err }, "redis error"));
  redis.on("ready", () => logger.info("redis ready"));

  const app = createApp({
    logger,
    redis,
    items: new HttpItemLookup(
      new InternalClient({
        dependency: "menu-service",
        baseUrl: env.MENU_SERVICE_URL,
        timeoutMs: env.INTERNAL_CALL_TIMEOUT_MS,
        maxAttempts: env.INTERNAL_CALL_MAX_ATTEMPTS,
        breaker: { failureThreshold: env.INTERNAL_BREAKER_FAILURE_THRESHOLD, cooldownMs: env.INTERNAL_BREAKER_COOLDOWN_MS },
        logger,
      }),
    ),
    limits: { ttlSeconds: env.CART_TTL_SECONDS, maxLines: env.CART_MAX_LINES, maxQuantity: env.CART_MAX_QUANTITY },
    version: process.env["APP_VERSION"] ?? "dev",
    readinessChecks: {
      lifecycle: () => {
        if (state.shuttingDown) throw new Error("shutting down");
      },
      // Redis IS the store: not ready without it (unlike menu-service, where it is only a cache).
      redis: () => pingRedis(redis),
    },
  });

  const server: Server = app.listen(env.PORT, () => {
    logger.info({ port: env.PORT, nodeVersion: process.version, cartTtlSeconds: env.CART_TTL_SECONDS }, "listening");
  });
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;

  const shutdown = (signal: NodeJS.Signals): void => {
    if (state.shuttingDown) return;
    state.shuttingDown = true;
    logger.info({ signal }, "shutdown requested, draining connections");

    const forceExit = setTimeout(() => {
      logger.error({ timeoutMs: env.SHUTDOWN_TIMEOUT_MS }, "drain timeout exceeded, forcing exit");
      process.exit(1);
    }, env.SHUTDOWN_TIMEOUT_MS);
    forceExit.unref();

    server.close((err) => {
      if (err) {
        logger.error({ err }, "error while closing server");
        process.exit(1);
      }
      redis
        .quit()
        .then(() => {
          logger.info("connections drained, redis closed, exiting");
          process.exit(0);
        })
        .catch((quitErr: unknown) => {
          logger.error({ err: quitErr }, "error closing redis");
          process.exit(1);
        });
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
