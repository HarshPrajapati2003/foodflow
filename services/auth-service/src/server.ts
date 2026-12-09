import { readFileSync } from "node:fs";
import type { Server } from "node:http";
import { createLogger } from "@foodflow/logger";
import { createApp } from "./app.js";
import { loadConfig } from "./config.js";
import { createDb, pingDb } from "./db.js";
import { TokenService } from "./tokens/token-service.js";

/**
 * Bootstrap: config → logger → signing key → db → app → listen → signal → drain → disconnect → exit.
 * Everything that can fail at boot (bad config, unreadable key, non-RSA key)
 * fails HERE, before we listen. A service that is up but cannot sign tokens
 * would pass health checks and fail every login.
 */
async function main(): Promise<void> {
  const env = loadConfig();
  const logger = createLogger({ serviceName: env.SERVICE_NAME, level: env.LOG_LEVEL, env: env.NODE_ENV });
  const state = { shuttingDown: false };

  // Read the key once, at boot. The PEM itself is never logged.
  const tokens = await TokenService.create({
    privateKeyPem: readFileSync(env.JWT_PRIVATE_KEY_FILE, "utf8"),
    issuer: env.JWT_ISSUER,
    audience: env.JWT_AUDIENCE,
    accessTokenTtlSeconds: env.ACCESS_TOKEN_TTL_SECONDS,
  });
  logger.info({ kid: tokens.jwks().keys[0]?.kid, issuer: env.JWT_ISSUER }, "signing key loaded");

  // Creating the client does NOT open connections yet; the first query does.
  // That is why readiness, not startup, proves the database is reachable.
  const db = createDb(env.DATABASE_URL);

  const app = createApp({
    logger,
    db,
    tokens,
    refreshTokenTtlSeconds: env.REFRESH_TOKEN_TTL_SECONDS,
    // Secure cookies need HTTPS. Nginx terminates TLS in Phase 11; until then the
    // compose stack (production mode, plain http) sets COOKIE_SECURE=false explicitly.
    secureCookies: env.COOKIE_SECURE ?? env.NODE_ENV === "production",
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

main().catch((err: unknown) => {
  // Config, key file or key import failed: there may be no logger yet.
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
