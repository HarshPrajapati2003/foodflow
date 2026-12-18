import type { Server } from "node:http";
import { TOPIC_PARTITIONS, TOPICS } from "@foodflow/event-contracts";
import { createKafka, EventConsumer, EventProducer } from "@foodflow/kafka";
import { createLogger } from "@foodflow/logger";
import { buildService, createApp } from "./app.js";
import { loadConfig } from "./config.js";
import { createDb, pingDb } from "./db.js";
import { orderEventHandler } from "./events/order-consumer.js";
import { IdempotencyRepository } from "./idempotency/idempotency-repository.js";
import { OrderChargeRepository } from "./orders/order-charge-repository.js";
import { MockPsp } from "./psp/mock-psp.js";

/** Bootstrap: config → logger → db → kafka → app → listen → consume → signal → stop consuming → drain → disconnect → exit. */
async function main(): Promise<void> {
  const env = loadConfig();
  const logger = createLogger({ serviceName: env.SERVICE_NAME, level: env.LOG_LEVEL, env: env.NODE_ENV });
  const state = { shuttingDown: false };

  const db = createDb(env.DATABASE_URL);
  // The only provider so far. A real one is another class behind the same interface, chosen here by PSP_PROVIDER.
  const psp = env.PSP_PROVIDER === "mock" ? new MockPsp(logger) : ((): never => { throw new Error(`unknown PSP_PROVIDER ${env.PSP_PROVIDER as string}`); })();

  // One Kafka handle, one producer, one consumer group (6.3). The producer is
  // connected before we listen: a request that cannot publish answers 503,
  // but a service that cannot even reach the broker at boot should say so now.
  const kafka = createKafka({ clientId: env.SERVICE_NAME, brokers: env.KAFKA_BROKERS, logger });
  const events = new EventProducer(kafka, { logger });
  await events.connect();

  const service = buildService({ db, psp, events, logger });
  const app = createApp({
    logger,
    db,
    psp,
    events,
    service,
    idempotency: { ttlMs: env.IDEMPOTENCY_TTL_HOURS * 3_600_000, leaseMs: env.IDEMPOTENCY_LEASE_MS },
    version: process.env["APP_VERSION"] ?? "dev",
    readinessChecks: {
      lifecycle: () => {
        if (state.shuttingDown) throw new Error("shutting down");
      },
      database: () => pingDb(db),
      // Kafka is NOT a readiness check: payment reads and refunds-by-state must stay up while the broker restarts (4.5).
    },
  });

  const server: Server = app.listen(env.PORT, () => {
    logger.info({ port: env.PORT, nodeVersion: process.version, psp: psp.name, brokers: env.KAFKA_BROKERS }, "listening");
  });
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;

  // The order-event consumer: group "<service>.orders", one bookmark per
  // partition of foodflow.orders. Started after listen so a slow group join
  // never delays /health/live; the handler is idempotent by state, so the
  // at-least-once delivery underneath it is safe.
  const consumer = new EventConsumer(kafka, { groupId: `${env.SERVICE_NAME}.orders`, topics: [TOPICS.orders], logger, concurrency: TOPIC_PARTITIONS });
  await consumer.start(orderEventHandler({ charges: new OrderChargeRepository(db), service, logger }));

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

  // The outcome sweep (6.3): settled payments whose payment.succeeded /
  // payment.failed never left (broker down after the charge, crash before the
  // mark) are published now. Same one-instance caveat as every sweep; 6.5's
  // outbox replaces it with the general mechanism.
  const outcomes = setInterval(() => {
    service
      .publishUnpublishedOutcomes(new Date(Date.now() - env.OUTCOME_SWEEP_INTERVAL_MS / 3))
      .then((published) => {
        if (published > 0) logger.info({ published }, "outcome sweep published late outcomes");
      })
      .catch((err: unknown) => logger.warn({ err }, "outcome sweep failed"));
  }, env.OUTCOME_SWEEP_INTERVAL_MS);
  outcomes.unref();

  const shutdown = (signal: NodeJS.Signals): void => {
    if (state.shuttingDown) return;
    state.shuttingDown = true;
    logger.info({ signal }, "shutdown requested, draining connections");

    const forceExit = setTimeout(() => {
      logger.error({ timeoutMs: env.SHUTDOWN_TIMEOUT_MS }, "drain timeout exceeded, forcing exit");
      process.exit(1);
    }, env.SHUTDOWN_TIMEOUT_MS);
    forceExit.unref();

    // Order matters: stop taking events (the group rebalances to the other
    // instances), finish in-flight requests, then let go of the producer and
    // the pool. Stopping the consumer first means no handler is mid-flight
    // when the pool closes.
    consumer
      .stop()
      .catch((err: unknown) => logger.warn({ err }, "error stopping consumer"))
      .then(
        () =>
          new Promise<void>((resolve, reject) => {
            server.close((err) => (err ? reject(err) : resolve()));
          }),
      )
      .then(() => events.disconnect())
      .then(() => db.$disconnect())
      .then(() => {
        logger.info("connections drained, producer and pool closed, exiting");
        process.exit(0);
      })
      .catch((err: unknown) => {
        logger.error({ err }, "error during shutdown");
        process.exit(1);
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
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
