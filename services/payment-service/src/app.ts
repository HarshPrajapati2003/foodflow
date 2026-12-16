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
import type { OrderClient } from "./dependencies/order-client.js";
import { IdempotencyRepository } from "./idempotency/idempotency-repository.js";
import { internalRouter } from "./payments/internal-router.js";
import { PaymentRepository } from "./payments/payment-repository.js";
import { paymentRouter } from "./payments/payment-router.js";
import { PaymentService } from "./payments/payment-service.js";
import type { PaymentProvider } from "./psp/provider.js";

export interface AppDeps {
  logger: Logger;
  db: Db;
  orders: OrderClient;
  psp: PaymentProvider;
  idempotency: IdempotencyOptions;
  readinessChecks?: Record<string, HealthCheck>;
  version?: string;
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

  const service = new PaymentService(new PaymentRepository(deps.db), deps.orders, deps.psp, deps.logger);
  app.use("/payments", paymentRouter(service, new IdempotencyRepository(deps.db, deps.idempotency)));
  // Private-network only (no gateway route for "/internal"): order-service asks for refunds here (5.6).
  app.use("/internal", internalRouter(service));

  app.use(notFoundHandler());
  app.use(errorHandler(deps.logger));

  return app;
}
