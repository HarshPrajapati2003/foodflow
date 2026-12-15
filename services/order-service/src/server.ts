import type { Server } from "node:http";
import { InternalClient } from "@foodflow/common";
import { createLogger, type Logger } from "@foodflow/logger";
import { createApp } from "./app.js";
import { type Env, loadConfig } from "./config.js";
import { createDb, pingDb } from "./db.js";
import { HttpAddressClient, HttpCartClient, HttpItemClient, HttpRestaurantClient } from "./dependencies/clients.js";
import { IdempotencyRepository } from "./idempotency/idempotency-repository.js";

/** One InternalClient per upstream: each gets its own breaker and retry budget. */
function internal(env: Env, logger: Logger, dependency: string, baseUrl: string): InternalClient {
  return new InternalClient({
    dependency,
    baseUrl,
    timeoutMs: env.INTERNAL_CALL_TIMEOUT_MS,
    maxAttempts: env.INTERNAL_CALL_MAX_ATTEMPTS,
    breaker: { failureThreshold: env.INTERNAL_BREAKER_FAILURE_THRESHOLD, cooldownMs: env.INTERNAL_BREAKER_COOLDOWN_MS },
    logger,
  });
}

/** Bootstrap: config → logger → db → app → listen → signal → drain → disconnect → exit. */
function main(): void {
  const env = loadConfig();
  const logger = createLogger({ serviceName: env.SERVICE_NAME, level: env.LOG_LEVEL, env: env.NODE_ENV });
  const state = { shuttingDown: false };

  const db = createDb(env.DATABASE_URL);

  const app = createApp({
    logger,
    db,
    clients: {
      cart: new HttpCartClient(internal(env, logger, "cart-service", env.CART_SERVICE_URL)),
      addresses: new HttpAddressClient(internal(env, logger, "user-service", env.USER_SERVICE_URL)),
      restaurants: new HttpRestaurantClient(internal(env, logger, "restaurant-service", env.RESTAURANT_SERVICE_URL)),
      items: new HttpItemClient(internal(env, logger, "menu-service", env.MENU_SERVICE_URL)),
    },
    deliveryFeeMinor: env.DELIVERY_FEE_MINOR,
    idempotency: { ttlMs: env.IDEMPOTENCY_TTL_HOURS * 3_600_000, leaseMs: env.IDEMPOTENCY_LEASE_MS },
    version: process.env["APP_VERSION"] ?? "dev",
    readinessChecks: {
      lifecycle: () => {
        if (state.shuttingDown) throw new Error("shutting down");
      },
      database: () => pingDb(db),
      // The four upstreams are NOT readiness checks: an open circuit to menu-service
      // must not take order reads and cancels offline with it (see concepts, 4.5).
    },
  });

  const server: Server = app.listen(env.PORT, () => {
    logger.info({ port: env.PORT, nodeVersion: process.version, deliveryFeeMinor: env.DELIVERY_FEE_MINOR }, "listening");
  });
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;

  // Expired idempotency keys are ignored on read; this just keeps the table small.
  // An interval is enough for one instance; with N instances it runs N times,
  // harmlessly (DELETE ... WHERE expires_at < now() is idempotent). Phase 11
  // moves housekeeping like this into a scheduled job.
  const housekeeping = new IdempotencyRepository(db, { ttlMs: 0, leaseMs: 0 });
  const sweep = setInterval(() => {
    housekeeping
      .sweepExpired()
      .then((deleted) => {
        if (deleted > 0) logger.info({ deleted }, "expired idempotency keys swept");
      })
      .catch((err: unknown) => logger.warn({ err }, "idempotency sweep failed"));
  }, 10 * 60_000);
  sweep.unref();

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
      db.$disconnect()
        .then(() => {
          logger.info("connections drained, pool closed, exiting");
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
