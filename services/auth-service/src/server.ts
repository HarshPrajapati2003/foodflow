import type { Server } from "node:http";
import { createLogger } from "@foodflow/logger";
import { createApp } from "./app.js";
import { loadConfig } from "./config.js";
import { createDb, pingDb } from "./db.js";

/**
 * Bootstrap: config → logger → db → app → listen → signal → drain → disconnect → exit.
 * Compared with restaurant-service, two things are new: the db readiness check
 * and releasing the connection pool during shutdown.
 */
function main(): void {
  const env = loadConfig();
  const logger = createLogger({ serviceName: env.SERVICE_NAME, level: env.LOG_LEVEL, env: env.NODE_ENV });
  const state = { shuttingDown: false };

  // Creating the client does NOT open connections yet; the first query does.
  // That is why readiness, not startup, proves the database is reachable.
  const db = createDb(env.DATABASE_URL);

  const app = createApp({
    logger,
    db,
    version: process.env["APP_VERSION"] ?? "dev",
    readinessChecks: {
      lifecycle: () => {
        if (state.shuttingDown) throw new Error("shutting down");
      },
      database: () => pingDb(db),
    },
  });

  const server: Server = app.listen(env.PORT, () => {
    logger.info({ port: env.PORT, nodeVersion: process.version }, "listening");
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
      // Only after in-flight requests finished: they may still need the pool.
      db.$disconnect()
        .then(() => {
          logger.info("connections drained, db pool closed, exiting");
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
