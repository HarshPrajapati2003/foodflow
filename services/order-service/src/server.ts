import type { Server } from "node:http";
import { InternalClient } from "@foodflow/common";
import { TOPIC_PARTITIONS, TOPICS } from "@foodflow/event-contracts";
import { createKafka, EventConsumer, EventProducer, OutboxRelay } from "@foodflow/kafka";
import { createLogger, type Logger } from "@foodflow/logger";
import { createApp } from "./app.js";
import { type Env, loadConfig } from "./config.js";
import { createDb, pingDb } from "./db.js";
import { HttpAddressClient, HttpCartClient, HttpItemClient, HttpRestaurantClient } from "./dependencies/clients.js";
import { INBOX_KEEP_MS, PrismaInbox } from "./events/inbox.js";
import { PrismaOutboxStore } from "./events/outbox.js";
import { paymentEventHandler } from "./events/payment-consumer.js";
import { IdempotencyRepository } from "./idempotency/idempotency-repository.js";
import { OrderRepository } from "./orders/order-repository.js";
import { OrderService } from "./orders/order-service.js";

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

/** Bootstrap: config → logger → db → kafka → app → listen → consume → signal → stop consuming → drain → disconnect → exit. */
async function main(): Promise<void> {
  const env = loadConfig();
  const logger = createLogger({ serviceName: env.SERVICE_NAME, level: env.LOG_LEVEL, env: env.NODE_ENV });
  const state = { shuttingDown: false };

  const db = createDb(env.DATABASE_URL);

  // One Kafka handle, one producer (used only by the outbox relay since 6.5),
  // one consumer group (6.3). Requests never publish: they write facts into
  // the outbox inside their transactions, and the relay below publishes them.
  const kafka = createKafka({ clientId: env.SERVICE_NAME, brokers: env.KAFKA_BROKERS, logger });
  const events = new EventProducer(kafka, { logger });
  await events.connect();

  const clients = {
    cart: new HttpCartClient(internal(env, logger, "cart-service", env.CART_SERVICE_URL)),
    addresses: new HttpAddressClient(internal(env, logger, "user-service", env.USER_SERVICE_URL)),
    restaurants: new HttpRestaurantClient(internal(env, logger, "restaurant-service", env.RESTAURANT_SERVICE_URL)),
    items: new HttpItemClient(internal(env, logger, "menu-service", env.MENU_SERVICE_URL)),
  };
  const service = new OrderService(new OrderRepository(db), clients, { deliveryFeeMinor: env.DELIVERY_FEE_MINOR }, logger);

  const app = createApp({
    logger,
    db,
    clients,
    service,
    deliveryFeeMinor: env.DELIVERY_FEE_MINOR,
    idempotency: { ttlMs: env.IDEMPOTENCY_TTL_HOURS * 3_600_000, leaseMs: env.IDEMPOTENCY_LEASE_MS },
    version: process.env["APP_VERSION"] ?? "dev",
    readinessChecks: {
      lifecycle: () => {
        if (state.shuttingDown) throw new Error("shutting down");
      },
      database: () => pingDb(db),
      // The four upstreams and the broker are NOT readiness checks: an open circuit
      // to menu-service must not take order reads and cancels offline with it (4.5).
    },
  });

  const server: Server = app.listen(env.PORT, () => {
    logger.info({ port: env.PORT, nodeVersion: process.version, deliveryFeeMinor: env.DELIVERY_FEE_MINOR }, "listening");
  });
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;

  // The payment-event consumer: group "<service>.payments", one bookmark per
  // partition of foodflow.payments. Started after listen so a slow group join
  // never delays /health/live. Delivery is at least once; the inbox (6.6)
  // records each event id in the handler's own transaction, so a redelivery
  // is skipped and the by-state idempotency only has to cover logical repeats.
  const inbox = new PrismaInbox(db);
  const consumer = new EventConsumer(kafka, { groupId: `${env.SERVICE_NAME}.payments`, topics: [TOPICS.payments], logger, concurrency: TOPIC_PARTITIONS });
  await consumer.start(paymentEventHandler({ service, inbox, logger }));

  // The outbox relay (6.5): polls the outbox table and publishes what the
  // transactions wrote, oldest first, under a per-database lock so only one
  // tick runs at a time (instances take turns; a collision skips). This is
  // the guarantee the sweeps used to approximate: a committed fact always
  // leaves, including after a crash or a broker outage, with no request
  // ever waiting on the broker.
  const relay = new OutboxRelay({ store: new PrismaOutboxStore(db), publisher: events, logger, pollIntervalMs: env.OUTBOX_POLL_INTERVAL_MS });
  relay.start();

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

  // The acceptance timeout (5.5): the saga's way of not waiting forever for
  // a restaurant. Same caveats as the sweep above: fine for one instance,
  // harmless but repeated with N (every row is a compare-and-set), and a job
  // in Phase 11. Logged at warn per order: each one is a refund (5.6).
  const acceptance = setInterval(() => {
    service
      .rejectUnaccepted(new Date(Date.now() - env.ACCEPT_TIMEOUT_SECONDS * 1_000))
      .then((rejected) => {
        if (rejected > 0) logger.warn({ rejected, timeoutSeconds: env.ACCEPT_TIMEOUT_SECONDS }, "acceptance sweep rejected unaccepted orders");
      })
      .catch((err: unknown) => logger.warn({ err }, "acceptance sweep failed"));
  }, env.ACCEPT_SWEEP_INTERVAL_MS);
  acceptance.unref();

  // No refund sweep any more (6.5): the request for a refund is written to
  // the outbox in the same transaction as the intent, so it cannot be owed
  // and unpublished at the same time.

  // The inbox remembers handled event ids for as long as the broker can
  // replay them (7 days); older rows go hourly. Same N-instances caveat.
  const inboxPrune = setInterval(() => {
    inbox
      .prune(new Date(Date.now() - INBOX_KEEP_MS))
      .then((deleted) => {
        if (deleted > 0) logger.info({ deleted }, "processed_events pruned");
      })
      .catch((err: unknown) => logger.warn({ err }, "inbox prune failed"));
  }, 60 * 60_000);
  inboxPrune.unref();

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
    // instances), finish in-flight requests, let the relay finish its tick
    // (whatever it has not published stays in the table for the next
    // leader), then let go of the producer and the pool.
    consumer
      .stop()
      .catch((err: unknown) => logger.warn({ err }, "error stopping consumer"))
      .then(
        () =>
          new Promise<void>((resolve, reject) => {
            server.close((err) => (err ? reject(err) : resolve()));
          }),
      )
      .then(() => relay.stop())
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
