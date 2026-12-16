import type { Server } from "node:http";
import { InternalClient } from "@foodflow/common";
import { createLogger } from "@foodflow/logger";
import { createApp } from "./app.js";
import { loadConfig } from "./config.js";
import { createDb, pingDb } from "./db.js";
import { HttpOrderClient } from "./dependencies/order-client.js";
import { IdempotencyRepository } from "./idempotency/idempotency-repository.js";
import { MockPsp } from "./psp/mock-psp.js";

/** Bootstrap: config → logger → db → app → listen → signal → drain → disconnect → exit. */
function main(): void {
  const env = loadConfig();
  const logger = createLogger({ serviceName: env.SERVICE_NAME, level: env.LOG_LEVEL, env: env.NODE_ENV });
  const state = { shuttingDown: false };

  const db = createDb(env.DATABASE_URL);
  const orders = new HttpOrderClient(
    new InternalClient({
      dependency: "order-service",
      baseUrl: env.ORDER_SERVICE_URL,
      timeoutMs: env.INTERNAL_CALL_TIMEOUT_MS,
      maxAttempts: env.INTERNAL_CALL_MAX_ATTEMPTS,
      breaker: { failureThreshold: env.INTERNAL_BREAKER_FAILURE_THRESHOLD, cooldownMs: env.INTERNAL_BREAKER_COOLDOWN_MS },
      logger,
    }),
  );
  // The only provider so far. A real one is another class behind the same interface, chosen here by PSP_PROVIDER.
  const psp = env.PSP_PROVIDER === "mock" ? new MockPsp(logger) : ((): never => { throw new Error(`unknown PSP_PROVIDER ${env.PSP_PROVIDER as string}`); })();

  const app = createApp({
    logger,
    db,
    orders,
    psp,
    idempotency: { ttlMs: env.IDEMPOTENCY_TTL_HOURS * 3_600_000, leaseMs: env.IDEMPOTENCY_LEASE_MS },
    version: process.env["APP_VERSION"] ?? "dev",
    readinessChecks: {
      lifecycle: () => {
        if (state.shuttingDown) throw new Error("shutting down");
      },
      database: () => pingDb(db),
      // order-service is NOT a readiness check: an open circuit to it must not take payment reads offline (4.5).
    },
  });

  const server: Server = app.listen(env.PORT, () => {
    logger.info({ port: env.PORT, nodeVersion: process.version, psp: psp.name }, "listening");
  });
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;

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
