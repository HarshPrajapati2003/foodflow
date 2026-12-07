import type { Server } from "node:http";
import { createLogger } from "@foodflow/logger";
import { createApp } from "./app.js";
import { loadConfig } from "./config.js";

/**
 * Process bootstrap. The only file that knows about ports, signals, and exit codes.
 *
 * Order:  config → logger → app → listen → wait for a signal → drain → exit
 */
function main(): void {
  // 1. Config first. If this throws, we have no logger yet, so print and exit non-zero.
  const env = loadConfig();

  // 2. Logger second. Everything after this logs through it.
  const logger = createLogger({ serviceName: env.SERVICE_NAME, level: env.LOG_LEVEL, env: env.NODE_ENV });

  // 3. Shutdown state shared with the readiness probe (see shutdown()).
  const state = { shuttingDown: false };

  const app = createApp({
    logger,
    version: process.env["APP_VERSION"] ?? "dev",
    readinessChecks: {
      // Flip readiness to 503 while draining so the load balancer stops routing to us.
      lifecycle: () => {
        if (state.shuttingDown) throw new Error("shutting down");
      },
    },
  });

  // 4. Listen.
  const server: Server = app.listen(env.PORT, () => {
    logger.info({ port: env.PORT, nodeVersion: process.version }, "listening");
  });

  // Keep-alive tuning. Nginx (and AWS ALB) hold idle upstream connections for
  // ~60s by default. If Node closes them first (its default is 5s), the proxy
  // may reuse a half-closed socket and the client sees a spurious 502.
  // Rule: Node keepAliveTimeout > proxy idle timeout, headersTimeout > keepAliveTimeout.
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;

  // 5. Graceful shutdown.
  //
  // What SIGTERM means: "please stop". Docker/Kubernetes send it, then wait a
  // grace period (default 10s), then SIGKILL. In that window we must:
  //   a) stop accepting NEW connections            → server.close()
  //   b) let IN-FLIGHT requests finish              → close() waits for them
  //   c) tell the load balancer we are going away   → readiness returns 503
  //   d) release resources (db pools, kafka) later  → added in later milestones
  //   e) exit 0, or exit 1 if the grace period ran out
  //
  // Node internals: server.close() stops the listening socket and resolves
  // once every open connection ends. Idle keep-alive connections are closed
  // by Node 19+ automatically (closeIdleConnections). Active ones are left to
  // finish. The timer below is the safety net for a request that never ends.
  const shutdown = (signal: NodeJS.Signals): void => {
    if (state.shuttingDown) return;
    state.shuttingDown = true;
    logger.info({ signal }, "shutdown requested, draining connections");

    const forceExit = setTimeout(() => {
      logger.error({ timeoutMs: env.SHUTDOWN_TIMEOUT_MS }, "drain timeout exceeded, forcing exit");
      process.exit(1);
    }, env.SHUTDOWN_TIMEOUT_MS);
    forceExit.unref(); // don't let this timer alone keep the event loop alive

    server.close((err) => {
      if (err) {
        logger.error({ err }, "error while closing server");
        process.exit(1);
      }
      logger.info("all connections drained, exiting");
      process.exit(0);
    });
  };

  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown); // Ctrl+C in a terminal

  // 6. Crash on programmer errors. An uncaught exception means the process is in
  //    an unknown state; the safest thing is to log loudly and let the
  //    orchestrator restart us. Do NOT try to "keep running".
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
  // Reached only if config loading failed (no logger yet).
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
}
