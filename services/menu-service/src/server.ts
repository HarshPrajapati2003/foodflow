import type { Server } from "node:http";
import { InternalClient } from "@foodflow/common";
import { createLogger } from "@foodflow/logger";
import { createApp } from "./app.js";
import { loadConfig } from "./config.js";
import { createDb, pingDb } from "./db.js";
import { RedisCache } from "./menu/cache.js";
import { createRedis, pingRedis } from "./redis.js";
import { HttpRestaurantLookup } from "./restaurants/restaurant-lookup.js";

/** Bootstrap: config → logger → db + redis → app → listen → signal → drain → disconnect → exit. */
function main(): void {
  const env = loadConfig();
  const logger = createLogger({ serviceName: env.SERVICE_NAME, level: env.LOG_LEVEL, env: env.NODE_ENV });
  const state = { shuttingDown: false };

  const db = createDb(env.DATABASE_URL);
  const redis = createRedis(env.REDIS_URL);
  redis.on("error", (err) => logger.error({ err }, "redis error"));
  redis.on("ready", () => logger.info("redis ready"));

  const app = createApp({
    logger,
    db,
    cache: new RedisCache(redis, logger),
    restaurants: new HttpRestaurantLookup(
      new InternalClient({
        dependency: "restaurant-service",
        baseUrl: env.RESTAURANT_SERVICE_URL,
        timeoutMs: env.INTERNAL_CALL_TIMEOUT_MS,
        maxAttempts: env.INTERNAL_CALL_MAX_ATTEMPTS,
        breaker: { failureThreshold: env.INTERNAL_BREAKER_FAILURE_THRESHOLD, cooldownMs: env.INTERNAL_BREAKER_COOLDOWN_MS },
        logger,
      }),
    ),
    cacheOptions: { menuTtlSeconds: env.MENU_CACHE_TTL_SECONDS, restaurantTtlSeconds: 30 },
    version: process.env["APP_VERSION"] ?? "dev",
    readinessChecks: {
      lifecycle: () => {
        if (state.shuttingDown) throw new Error("shutting down");
      },
      database: () => pingDb(db),
      // Redis is reported but NOT required: reads degrade to the database.
      // Still listed so an operator sees "redis: down" in /health/ready.
      redis: () => pingRedis(redis),
    },
  });

  const server: Server = app.listen(env.PORT, () => {
    logger.info({ port: env.PORT, nodeVersion: process.version, restaurantServiceUrl: env.RESTAURANT_SERVICE_URL }, "listening");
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
      void redis.quit();
      db.$disconnect()
        .then(() => {
          logger.info("connections drained, pools closed, exiting");
          process.exit(0);
        })
        .catch((disconnectErr: unknown) => {
          logger.error({ err: disconnectErr }, "error closing db pool");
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
