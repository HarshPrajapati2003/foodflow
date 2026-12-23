import express, { type Express } from "express";
import type { Logger } from "@foodflow/logger";
import {
  errorHandler,
  healthRouter,
  notFoundHandler,
  requestContext,
  requestLogger,
  userContext,
  type HealthCheck,
  type IdempotencyOptions,
} from "@foodflow/common";
import type { Db } from "./db.js";
import { IdempotencyRepository } from "./idempotency/idempotency-repository.js";
import { OrderChargeRepository } from "./orders/order-charge-repository.js";
import { PaymentRepository } from "./payments/payment-repository.js";
import { paymentRouter } from "./payments/payment-router.js";
import { PaymentService } from "./payments/payment-service.js";
import type { PaymentProvider } from "./psp/provider.js";

export interface AppDeps {
  logger: Logger;
  db: Db;
  psp: PaymentProvider;
  // No event publisher (6.5): payment facts are written to the outbox inside
  // the repository's transactions; the relay in server.ts publishes them.
  idempotency: IdempotencyOptions;
  /** Supplied by server.ts so the consumer shares the instance; tests let createApp build one. */
  service?: PaymentService;
  readinessChecks?: Record<string, HealthCheck>;
  version?: string;
}

export function buildService(deps: Pick<AppDeps, "db" | "psp" | "logger">): PaymentService {
  return new PaymentService({
    payments: new PaymentRepository(deps.db),
    charges: new OrderChargeRepository(deps.db),
    psp: deps.psp,
    logger: deps.logger,
  });
}

/** Build without listening (tests drive it with Supertest; server.ts owns the port). */
export function createApp(deps: AppDeps): Express {
  const app = express();

  app.set("trust proxy", 1);
  app.disable("x-powered-by");

  app.use(requestContext(deps.logger));
  app.use(requestLogger());
  app.use(userContext());

  app.use(
    healthRouter({
      checks: deps.readinessChecks ?? {},
      ...(deps.version !== undefined ? { version: deps.version } : {}),
    }),
  );

  app.use(express.json({ limit: "4kb" })); // an order id and a method token

  const service = deps.service ?? buildService(deps);
  app.use("/payments", paymentRouter(service, new IdempotencyRepository(deps.db, deps.idempotency)));
  // No /internal router any more (6.3): refunds are asked for by order events, outcomes answered by payment events.

  app.use(notFoundHandler());
  app.use(errorHandler(deps.logger));

  return app;
}
